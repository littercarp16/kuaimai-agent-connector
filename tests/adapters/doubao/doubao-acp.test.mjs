import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { createDoubaoServiceManager, findDoubaoCli, checkDoubaoAuth, compareSemver, MIN_DOUBAO_CLI_VERSION } from '../../../src/runtime/doubao-service.mjs';
import { createDoubaoAdapter, doubaoSessionKey, cleanDoubaoUserText } from '../../../src/adapters/doubao/doubao.mjs';
import { createProductAdapters } from '../../../src/adapters/product-adapters.mjs';
import { createConnector } from '../../../src/http/server.mjs';
import { validateRequest } from '../../../src/extension/policy.mjs';
import { parseConnectURL } from '../../../src/desktop/connect-grants.mjs';

const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function createFakeAcpProcess(handlers) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    if (proc.killed) return;
    proc.killed = true;
    proc.emit('exit', 0, 'SIGTERM');
  };

  const send = obj => proc.stdout.write(JSON.stringify(obj) + '\n');
  let serverReqId = 100;
  const serverPending = new Map();

  const requestClient = (method, params) => {
    const id = serverReqId++;
    return new Promise(resolve => {
      serverPending.set(id, resolve);
      send({ jsonrpc: '2.0', id, method, params });
    });
  };

  const rl = createInterface({ input: proc.stdin });
  rl.on('line', async line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
      const resolver = serverPending.get(msg.id);
      if (resolver) {
        serverPending.delete(msg.id);
        resolver(msg.result ?? msg.error);
      }
      return;
    }
    const fn = handlers[msg.method];
    if (!fn) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method' } });
      return;
    }
    try {
      const result = await fn(msg.params, { notify: (m, p) => send({ jsonrpc: '2.0', method: m, params: p }), requestClient });
      send({ jsonrpc: '2.0', id: msg.id, result });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: err.rpcCode || -32000, message: err.message, ...(err.rpcData ? { data: err.rpcData } : {}) },
      });
    }
  });

  return proc;
}

describe('Doubao CLI runtime service manager', () => {
  const detection = ({ files = {}, help = 'Usage: doubao acp', ...options } = {}) => findDoubaoCli({
    home: '/fake-home',
    platform: 'darwin',
    env: { PATH: '/fake-global' },
    statImpl: async file => Object.hasOwn(files, file) ? { isFile: () => true } : null,
    run: async (file, args) => {
      if (args[0] === '--version') return { stdout: files[file] };
      const output = typeof help === 'function' ? help(file) : help;
      if (output instanceof Error) throw output;
      return { stdout: '', stderr: output };
    },
    ...options,
  });

  it('reports missing and incompatible versions with the minimum required version', async () => {
    await assert.rejects(detection(), { code: 'DOUBAO_CLI_NOT_FOUND', minVersion: MIN_DOUBAO_CLI_VERSION });
    await assert.rejects(detection({ files: { '/fake-global/doubao': 'doubao 2.10.0' } }), {
      code: 'DOUBAO_CLI_INCOMPATIBLE', currentVersion: '2.10.0',
      minVersion: MIN_DOUBAO_CLI_VERSION, cliPath: '/fake-global/doubao',
    });
    assert.equal(compareSemver('2.9.0', '2.38.0'), -1);
    assert.equal(compareSemver('2.38.0-beta+build', '2.38.0'), 0);
    assert.equal(compareSemver('3.0.0', '2.38.0'), 1);
  });

  it('rejects sufficiently new CLIs that do not support ACP', async () => {
    for (const help of ['unknown command: acp', '未知命令', Error('acp failed')]) {
      await assert.rejects(detection({ files: { '/fake-global/doubao': '2.38.4' }, help }), {
        code: 'DOUBAO_CLI_INCOMPATIBLE', currentVersion: '2.38.4',
      });
    }
  });

  it('skips incompatible overrides and user binaries to find a compatible PATH candidate', async () => {
    const files = {
      '/old/doubao': '2.10.0',
      '/fake-home/.local/bin/doubao': '2.38.4',
      '/fake-global/doubao': '2.39.0',
    };
    assert.deepEqual(await detection({
      files,
      env: { KM_AGENT_DOUBAO_BIN: '/old/doubao', PATH: '/fake-global' },
      help: file => file === '/fake-home/.local/bin/doubao' ? 'unknown command: acp' : 'Usage: doubao acp',
    }), { path: '/fake-global/doubao', version: '2.39.0' });
  });

  it('splits Windows PATH on semicolons and probes the discovered command shim', async () => {
    const path = join('/second', 'doubao.cmd');
    const calls = [];
    const cli = await findDoubaoCli({
      env: { PATH: '/first;/second' },
      home: '/fake-home',
      platform: 'win32',
      statImpl: async file => file === path ? { isFile: () => true } : null,
      run: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return { stdout: 'doubao 2.38.4' };
      },
    });
    assert.deepEqual(cli, { path, version: '2.38.4' });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args.slice(-2), [path, '--version']);
    assert.deepEqual(calls[1].args.slice(-3), [path, 'acp', '--help']);
    assert.ok(calls.every(call => /cmd\.exe$/i.test(call.bin) && call.opts.shell === false));
  });

  it('reports failed on passive inspection and explicit ensure with connection-request guidance', async t => {
    for (const version of [null, '2.10.0']) {
      const manager = createDoubaoServiceManager({
        findCli: () => detection({ files: version ? { '/fake-global/doubao': version } : {} }),
        checkAuth: async () => assert.fail('must not check auth for an unavailable CLI'),
        spawnImpl: () => assert.fail('must not spawn a process to prepare an unavailable CLI'),
      });
      t.after(() => manager.close());
      const expected = version
        ? '检测到本机豆包 CLI 版本过低或不兼容（当前 v2.10.0，需要 v2.38.0+ 且支持 ACP v1），请将最新连接请求复制给豆包工作升级后重试。'
        : '未检测到本机豆包 CLI（@bytedance/doubao-cli），请将最新连接请求复制给豆包工作执行后重试。';
      const passive = await manager.inspect();
      assert.equal(passive.phase, 'failed');
      assert.equal(passive.message, expected);
      const checking = manager.ensure();
      assert.equal(checking.phase, 'checking');
      assert.equal(checking.message, '正在检测本机豆包 CLI 与登录状态…');
      const refreshed = await manager.inspect();
      assert.equal(refreshed.phase, 'failed');
      assert.equal(refreshed.authenticated, false);
      assert.equal(refreshed.message, expected);
    }
  });

  it('rediscovers an upgraded, removed, and reinstalled CLI on explicit refresh without restarting the bridge', async t => {
    const files = { '/fake-global/doubao': '2.38.4' };
    let finds = 0;
    const authPaths = [];
    const manager = createDoubaoServiceManager({
      findCli: () => { finds += 1; return detection({ files }); },
      checkAuth: async path => { authPaths.push(path); return { authenticated: true }; },
    });
    t.after(() => manager.close());
    assert.equal((await manager.inspect()).version, '2.38.4');
    assert.equal((await manager.readPreparation()).phase, 'ready');
    assert.equal(finds, 1);
    const epoch = manager.authEpoch();

    files['/fake-global/doubao'] = '2.39.0';
    assert.equal(manager.ensure().phase, 'checking');
    assert.equal((await manager.inspect()).version, '2.39.0');
    assert.equal(manager.authEpoch(), epoch + 1);
    assert.equal(finds, 2);

    delete files['/fake-global/doubao'];
    const removed = await manager.inspect({ force: true });
    assert.equal(removed.phase, 'failed');
    assert.equal(removed.version, null);
    assert.match(removed.message, /未检测到本机豆包 CLI/);
    assert.equal(finds, 3);
    assert.equal(authPaths.length, 2);

    files['/fake-home/.local/bin/doubao'] = '2.40.0';
    assert.equal(manager.ensure().phase, 'checking');
    const reinstalled = await manager.inspect();
    assert.equal(reinstalled.phase, 'ready');
    assert.equal(reinstalled.version, '2.40.0');
    assert.equal((await manager.getCliPath()).path, '/fake-home/.local/bin/doubao');
    assert.equal(authPaths.at(-1), '/fake-home/.local/bin/doubao');
    assert.equal(finds, 4);
  });

  it('forces fresh CLI discovery even when a passive auth check is already running', async t => {
    const files = { '/fake-global/doubao': '2.38.4' };
    let finds = 0;
    let releaseAuth;
    let authCalls = 0;
    const manager = createDoubaoServiceManager({
      findCli: () => { finds += 1; return detection({ files }); },
      checkAuth: async () => {
        if (++authCalls === 2) return new Promise(resolve => { releaseAuth = resolve; });
        return { authenticated: true };
      },
    });
    t.after(() => manager.close());
    await manager.inspect();
    manager.invalidateAuth();
    const passive = manager.inspect();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof releaseAuth, 'function');
    files['/fake-global/doubao'] = '2.39.0';
    const refreshed = manager.inspect({ force: true });
    const concurrent = manager.inspect({ force: true });
    releaseAuth({ authenticated: true });
    await passive;
    assert.equal((await refreshed).version, '2.39.0');
    assert.equal((await concurrent).version, '2.39.0');
    assert.equal(finds, 2);
  });

  it('discovers doubao CLI on Windows via cmd.exe without shell=true', async () => {
    const calls = [];
    const cli = await findDoubaoCli({
      env: { KM_AGENT_DOUBAO_BIN: 'C:\\npm\\doubao.cmd', PATH: '' },
      home: 'C:\\Users\\demo',
      platform: 'win32',
      statImpl: async p => (p === 'C:\\npm\\doubao.cmd' ? { isFile: () => true } : null),
      run: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return { stdout: 'doubao 2.38.4\n', stderr: '' };
      },
    });
    assert.equal(cli.path, 'C:\\npm\\doubao.cmd');
    assert.equal(cli.version, '2.38.4');
    assert.equal(calls[0].opts.shell, false);
    assert.match(calls[0].bin, /cmd\.exe$/i);
  });

  it('detects authenticated vs login_required from doubao auth status', async () => {
    const ok = await checkDoubaoAuth('/usr/local/bin/doubao', {
      run: async () => ({ stdout: '登录成功，账号已通过验证\n用户 ID：123', stderr: '' }),
    });
    assert.equal(ok.authenticated, true);

    const needLogin = await checkDoubaoAuth('/usr/local/bin/doubao', {
      run: async () => ({ stdout: 'login_required: 当前未登录，请运行 `doubao login` 登录', stderr: '' }),
    });
    assert.equal(needLogin.authenticated, false);
  });

  it('supports in-page QR login via doubao login --qr=png and transitions to ready immediately', async () => {
    let authed = false;
    let checkCalls = 0;
    let fakeLoginProc = null;
    const manager = createDoubaoServiceManager({
      findCli: async () => ({ path: '/fake/doubao', version: '2.38.4' }),
      checkAuth: async () => {
        checkCalls += 1;
        return { authenticated: authed, message: authed ? '豆包工作 CLI 已登录并就绪（ACP v1）' : '豆包 CLI 尚未登录，请扫码完成授权。' };
      },
      readFileImpl: async () => VALID_PNG,
      spawnImpl: () => {
        fakeLoginProc = new EventEmitter();
        fakeLoginProc.stdout = new PassThrough();
        fakeLoginProc.stderr = new PassThrough();
        fakeLoginProc.kill = () => fakeLoginProc.emit('exit', 143);
        return fakeLoginProc;
      },
    });

    const initial = await manager.readPreparation();
    assert.equal(initial.phase, 'login_required');
    assert.equal(initial.authenticated, false);
    assert.equal(checkCalls, 1);

    manager.startLogin();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(fakeLoginProc);
    fakeLoginProc.stdout.write('二维码图片已保存：/tmp/doubao-qr-test.png\n');
    await new Promise(r => setTimeout(r, 20));
    const during = manager.status();
    assert.equal(during.phase, 'authenticating');
    assert.match(during.qrDataUrl || '', /^data:image\/png;base64,/);

    fakeLoginProc.stdout.write('已扫码，请在手机端确认\n');
    await new Promise(r => setTimeout(r, 20));
    assert.match(manager.status().message, /已扫码/);

    authed = true;
    fakeLoginProc.stdout.write('登录成功，账号已通过验证\n');
    await new Promise(r => setTimeout(r, 20));
    const done = manager.status();
    assert.equal(done.phase, 'ready');
    assert.equal(done.authenticated, true);
    assert.equal(done.qrDataUrl, null);
    fakeLoginProc.emit('exit', 0);
    await new Promise(r => setTimeout(r, 20));
    // Must not re-spawn slow `doubao auth status` right after login succeeded
    assert.equal(checkCalls, 1);
    await manager.close();
  });

  it('readPreparation returns checking status immediately while ensure() inspect is in flight', async () => {
    let releaseAuth;
    const manager = createDoubaoServiceManager({
      findCli: async () => ({ path: '/fake/doubao', version: '2.38.4' }),
      checkAuth: () => new Promise(resolve => {
        releaseAuth = () => resolve({ authenticated: true, message: '豆包工作 CLI 已登录并就绪（ACP v1）' });
      }),
    });
    const started = manager.ensure();
    assert.equal(started.phase, 'checking');
    await new Promise(r => setTimeout(r, 10));
    const polled = await manager.readPreparation();
    assert.equal(polled.phase, 'checking');
    releaseAuth();
    await new Promise(r => setTimeout(r, 20));
    const settled = await manager.readPreparation();
    assert.equal(settled.phase, 'ready');
    await manager.close();
  });
});

describe('Doubao ACP native adapter & HTTP connector integration', () => {
  it('allows high-frequency Doubao preparation polling while preserving per-origin and write rate limits', async t => {
    const origin = 'http://127.0.0.1:4173';
    let now = 1000000;
    const preparation = { phase: 'authenticating', authenticated: false, version: '2.38.4', qrDataUrl: null };
    const connector = createConnector({
      adapter: { health: async () => ({ ready: true }) },
      allowedOrigins: [origin],
      autoTrust: { origin },
      now: () => now,
      doubaoServiceManager: {
        readPreparation: async () => preparation,
        ensure: ({ assertAllowed }) => { assertAllowed(); return preparation; },
      },
    });
    t.after(() => connector.close());
    await new Promise(resolve => connector.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${connector.server.address().port}`;
    let token;
    const api = async (path, body) => {
      const res = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Origin: origin,
          'X-Km-Agent': '1',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, data: await res.json() };
    };
    const handshake = await api('/v1/handshake', {});
    assert.equal(handshake.status, 200);
    token = handshake.data.data.token;
    now += 60000; // Count polling and health checks in a fresh, fixed minute.

    for (let i = 1; i <= 220; i += 1) {
      const poll = await api('/v1/doubao/prepare');
      assert.equal(poll.status, 200, `poll ${i}`);
      assert.equal(poll.data.data.phase, 'authenticating');
    }
    assert.equal((await api('/v1/health')).status, 200);
    for (let i = 222; i <= 600; i += 1) {
      assert.equal((await api('/v1/doubao/prepare')).status, 200, `request ${i}`);
    }
    assert.equal((await api('/v1/doubao/prepare')).status, 429, 'request 601');
    assert.equal((await api('/v1/health')).status, 429);

    now += 60000;
    assert.equal((await api('/v1/health')).status, 200);
    const action = { instanceId: connector.instanceId, action: 'ensure' };
    for (let i = 1; i <= 20; i += 1) {
      assert.equal((await api('/v1/doubao/prepare', action)).status, 202);
    }
    assert.equal((await api('/v1/doubao/prepare', action)).status, 429);
    assert.equal((await api('/v1/doubao/prepare')).status, 200, 'POST rate limit does not block polling');
  });

  it('supports session list, create, reload, uploads, tool details, approvals, and cancel over HTTP', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'km-doubao-test-'));
    const uploadDir = join(tempDir, 'doubao-uploads');
    const receivedPrompts = [];
    const approvalReplies = [];
    let cancelledSessions = [];

    const acpHandlers = {
      initialize: async () => ({
        protocolVersion: 1,
        agentInfo: { name: 'doubao', version: '2.38.4' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      }),
      'session/list': async () => ({
        sessions: [
          { sessionId: 'raw-existing-1', cwd: tempDir, title: '历史任务', updatedAt: '2026-12-01T10:00:00.000Z' },
        ],
      }),
      'session/load': async (params, { notify }) => {
        notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: '旧问题' } },
        });
        notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: '旧回复' } },
        });
        return { models: { currentModelId: '9' } };
      },
      'session/new': async params => ({
        sessionId: 'raw-new-2',
        models: { currentModelId: '9' },
        _meta: { cwd: params.cwd },
      }),
      'session/prompt': async (params, { notify, requestClient }) => {
        const text = params.prompt?.[0]?.text || '';
        receivedPrompts.push(text);
        notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', messageId: 'a_live', content: { type: 'text', text: 'secret private thought' } },
        });
        notify('session/update', {
          sessionId: params.sessionId,
          update: { toolCallId: 'tc-1', title: 'Bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'pwd' }, sessionUpdate: 'tool_call' },
        });
        const permReply = await requestClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'Bash', kind: 'execute', rawInput: { command: 'pwd' }, locations: [] },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        });
        approvalReplies.push(permReply);
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            toolCallId: 'tc-1',
            title: 'Bash',
            kind: 'execute',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: tempDir } }],
            rawOutput: tempDir,
            sessionUpdate: 'tool_call_update',
          },
        });
        notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'a_live', content: { type: 'text', text: '已完成分析。' } },
        });
        return { stopReason: 'end_turn' };
      },
      'session/cancel': async params => {
        cancelledSessions.push(params.sessionId);
        return {};
      },
    };

    const manager = createDoubaoServiceManager({
      findCli: async () => ({ path: '/fake/doubao', version: '2.38.4' }),
      checkAuth: async () => ({ authenticated: true, message: '豆包工作 CLI 已就绪（ACP v1）' }),
    });

    const adapter = createProductAdapters(
      {
        adapter: 'generic',
        workspace: tempDir,
        codexEnabled: false,
        doubaoEnabled: true,
        doubaoWorkspace: tempDir,
        doubaoUploadDir: uploadDir,
        doubaoServiceManager: manager,
      },
      {
        doubao: opts => createDoubaoAdapter({
          ...opts,
          acpClientFactory: acpOpts => {
            let fakeProc = null;
            return (createFakeClientWrapper(acpOpts, () => {
              fakeProc = createFakeAcpProcess(acpHandlers);
              return fakeProc;
            }));
          },
        }),
      },
    );

    const origin = 'http://127.0.0.1:4173';
    const connector = createConnector({
      adapter,
      allowedOrigins: [origin],
      autoTrust: { origin },
      projectIndependentSessions: true,
      enableMultiAgentFollow: true,
      doubaoServiceManager: manager,
    });
    await new Promise(resolve => connector.server.listen(0, '127.0.0.1', resolve));
    const port = connector.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const api = async (path, body, token) => {
      const res = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Origin: origin,
          'X-Km-Agent': '1',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, data: await res.json() };
    };

    try {
      const health = await api('/v1/health');
      assert.equal(health.status, 200);
      assert.equal(health.data.data.capabilities.doubaoPreparation, true);

      const hs = await api('/v1/handshake', {});
      assert.equal(hs.status, 200);
      const token = hs.data.data.token;

      const sourcesRes = await api('/v1/sources', undefined, token);
      assert.equal(sourcesRes.status, 200);
      const doubaoSource = sourcesRes.data.data.sources.find(s => s.provider === 'doubao');
      assert.ok(doubaoSource);
      assert.equal(doubaoSource.status, 'available');
      assert.equal(doubaoSource.sessionCreation, true);
      assert.equal(doubaoSource.preparation.phase, 'ready');
      assert.equal(sourcesRes.data.data.sessions[0].id, doubaoSessionKey('raw-existing-1'));

      // Bind existing session and verify history replay via session/load
      const bindExisting = await api('/v1/bind', { sessionId: doubaoSessionKey('raw-existing-1'), allowControl: true }, token);
      assert.equal(bindExisting.status, 200);
      assert.equal(bindExisting.data.data.run.messages.length, 2);
      assert.equal(bindExisting.data.data.run.messages[0].text, '旧问题');
      assert.equal(bindExisting.data.data.run.messages[1].text, '旧回复');

      // Create new Doubao session
      const createRes = await api('/v1/session/new', {
        provider: 'doubao',
        instanceId: connector.instanceId,
        requestId: '11111111-1111-4111-8111-111111111111',
        allowControl: true,
      }, token);
      assert.equal(createRes.status, 200);
      const newSessionId = createRes.data.data.createdSessionId;
      assert.equal(newSessionId, doubaoSessionKey('raw-new-2'));

      // Send prompt with pageContext + PNG + XLSX attachment
      const fakeXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(24, 0x41)]);
      const runRes = await api('/v1/run', {
        requestId: '22222222-2222-4222-8222-222222222222',
        sessionId: newSessionId,
        text: '请分析这两份附件',
        pageContext: { appId: '100', pageId: '200', pageName: '看板', draftVersionNo: 1, webOrigin: origin },
        uploads: [
          { name: 'shot.png', mime: 'image/png', base64: VALID_PNG.toString('base64') },
          { name: 'orders.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: fakeXlsx.toString('base64') },
        ],
      }, token);
      assert.equal(runRes.status, 202);

      // Wait for permission request to surface in snapshot
      let snap;
      for (let i = 0; i < 40; i += 1) {
        snap = (await api('/v1/snapshot', undefined, token)).data.data;
        if (snap.run.approvals.length) break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(snap.run.approvals.length, 1);
      const approvalId = snap.run.approvals[0].id;
      assert.match(snap.run.approvals[0].title, /Bash/);

      // Ensure private thought text is NOT leaked
      assert.equal(JSON.stringify(snap.run).includes('secret private thought'), false);

      // Approve from web
      const approveRes = await api('/v1/approval/reply', {
        instanceId: connector.instanceId,
        sessionId: newSessionId,
        approvalId,
        decision: 'accept',
      }, token);
      assert.equal(approveRes.status, 200);

      // Wait for completion
      for (let i = 0; i < 40; i += 1) {
        snap = (await api('/v1/snapshot', undefined, token)).data.data;
        if (snap.run.status === 'completed') break;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(snap.run.status, 'completed');
      assert.equal(approvalReplies[0]?.outcome?.optionId, 'allow_once');
      assert.equal(snap.run.messages.at(-1).text, '已完成分析。');

      // Verify uploaded files were staged to private uploadDir and prompt strips cleanly
      assert.match(receivedPrompts[0], /【豆包工作页面协作上下文 v1】/);
      assert.match(receivedPrompts[0], /【本地上传附件】/);
      assert.match(receivedPrompts[0], /shot\.png/);
      assert.match(receivedPrompts[0], /orders\.xlsx/);
      assert.equal(cleanDoubaoUserText(receivedPrompts[0]), '请分析这两份附件');

      // Verify image preview endpoint works for uploaded image
      const userMsg = snap.run.messages.find(m => m.role === 'user');
      const pngMeta = userMsg.files.find(f => f.name === 'shot.png');
      assert.ok(pngMeta?.mediaId);
      const mediaRes = await api('/v1/media/image', { sessionId: newSessionId, imageId: pngMeta.mediaId }, token);
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.data.data.mime, 'image/png');

      // Verify tool detail fetch works
      const toolAct = snap.run.activities.find(a => a.kind === 'tool');
      assert.ok(toolAct);
      const toolId = toolAct.id.replace(/^tool:/, '');
      const detailRes = await api('/v1/tool/detail', { sessionId: newSessionId, toolId }, token);
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.data.data.toolId, toolId);

      // Verify stop triggers session/cancel
      const stopRes = await api('/v1/stop', { instanceId: connector.instanceId, sessionId: newSessionId }, token);
      assert.equal(stopRes.status, 200);
      assert.deepEqual(cancelledSessions, ['raw-new-2']);

      // Verify staged file exists on disk
      const stagedPathMatch = receivedPrompts[0].match(/orders\.xlsx（[^）]+）：([^\n]+)/);
      assert.ok(stagedPathMatch);
      assert.ok((await stat(stagedPathMatch[1])).isFile());
      assert.equal((await readFile(stagedPathMatch[1])).equals(fakeXlsx), true);
    } finally {
      await connector.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('allows doubao provider in connect URLs and /v1/doubao/prepare in extension policy', () => {
    const state = 'a'.repeat(43);
    const challenge = 'b'.repeat(43);
    const parsed = parseConnectURL(
      `km-agent://connect?origin=http%3A%2F%2Flocal.lt.com%3A8251&callback=http%3A%2F%2Flocal.lt.com%3A8251%2Fagent%2Fconnect-callback.html&state=${state}&challenge=${challenge}&browser=chrome&transport=direct&provider=doubao`,
      ['http://local.lt.com:8251'],
    );
    assert.equal(parsed.provider, 'doubao');

    const validated = validateRequest({
      id: 'req-1',
      origin: 'http://local.lt.com:8251',
      url: 'http://127.0.0.1:17653/v1/doubao/prepare',
      method: 'POST',
      headers: { authorization: 'Bearer ' + 'c'.repeat(43) },
      body: JSON.stringify({ instanceId: 'inst-1', action: 'ensure' }),
    });
    assert.equal(validated.url.pathname, '/v1/doubao/prepare');
  });

  it('covers review fixes: workspace search, tool title update, duplicate upload names, single-flight connect/load, authEpoch restart, and busy label', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'km-doubao-fixes-'));
    await writeFile(join(tempDir, 'notes.md'), '# hello', 'utf8');
    await writeFile(join(tempDir, '.env'), 'SECRET=1', 'utf8');
    let spawnCount = 0;
    let loadCount = 0;
    let epoch = 1;
    let holdPromptResolve = null;

    const acpHandlers = {
      initialize: async () => ({
        protocolVersion: 1,
        agentInfo: { name: 'doubao', version: '2.38.4' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      }),
      'session/list': async () => ({
        sessions: [{ sessionId: 'raw-fix-1', cwd: tempDir, title: 'FixTest', updatedAt: '2026-12-01T10:00:00.000Z' }],
      }),
      'session/load': async (_params, { notify }) => {
        loadCount += 1;
        await new Promise(r => setTimeout(r, 30));
        notify('session/update', {
          sessionId: 'raw-fix-1',
          update: { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'hi' } },
        });
        return { models: { currentModelId: '9' } };
      },
      'session/prompt': async (params, { notify }) => {
        notify('session/update', {
          sessionId: params.sessionId,
          update: { toolCallId: 'tc-title', title: '继续处理任务中', kind: 'read', status: 'in_progress', sessionUpdate: 'tool_call' },
        });
        notify('session/update', {
          sessionId: params.sessionId,
          update: { toolCallId: 'tc-title', title: '显示当前工作目录', kind: 'read', status: 'completed', rawOutput: tempDir, sessionUpdate: 'tool_call_update' },
        });
        await new Promise(resolve => { holdPromptResolve = resolve; });
        return { stopReason: 'end_turn' };
      },
      'session/cancel': async () => {
        holdPromptResolve?.();
        return {};
      },
    };

    const fakeManager = {
      readPreparation: async () => ({ phase: 'ready', authenticated: true, version: '2.38.4', message: 'ok', qrDataUrl: null }),
      getCliPath: async () => {
        await new Promise(r => setTimeout(r, 25));
        return { path: '/fake/doubao', version: '2.38.4' };
      },
      authEpoch: () => epoch,
      close: async () => {},
    };

    const adapter = createDoubaoAdapter({
      directory: tempDir,
      uploadDir: join(tempDir, 'uploads'),
      serviceManager: fakeManager,
      acpClientFactory: acpOpts => createDoubaoAcpClient({
        ...acpOpts,
        spawnImpl: () => {
          spawnCount += 1;
          return createFakeAcpProcess(acpHandlers);
        },
      }),
    });

    const origin = 'http://127.0.0.1:4173';
    const connector = createConnector({
      adapter: createProductAdapters(
        { adapter: 'generic', workspace: tempDir, codexEnabled: false, doubaoEnabled: true, doubaoWorkspace: tempDir, doubaoServiceManager: fakeManager },
        { doubao: () => adapter },
      ),
      allowedOrigins: [origin],
      autoTrust: { origin },
      projectIndependentSessions: true,
      enableMultiAgentFollow: true,
      doubaoServiceManager: fakeManager,
    });
    await new Promise(resolve => connector.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${connector.server.address().port}`;
    const api = async (path, body, token) => {
      const res = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Origin: origin,
          'X-Km-Agent': '1',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, data: await res.json() };
    };

    try {
      // Single-flight concurrent listSessions spawns only 1 ACP child
      await Promise.all([adapter.listSessions(), adapter.listSessions()]);
      assert.equal(spawnCount, 1);

      const pubId = doubaoSessionKey('raw-fix-1');
      // Concurrent readShared triggers only 1 session/load
      const [s1, s2] = await Promise.all([adapter.readShared(pubId), adapter.readShared(pubId)]);
      assert.equal(loadCount, 1);
      assert.equal(s1.messages.length, 1);
      assert.equal(s2.messages.length, 1);

      // Workspace search returns notes.md and excludes .env
      const files = await adapter.searchWorkspaceFiles(pubId, '');
      assert.deepEqual(files, [{ path: 'notes.md' }]);

      // Bind via HTTP and test duplicate upload filenames + tool title update + busy label
      const hs = await api('/v1/handshake', {});
      const token = hs.data.data.token;
      await api('/v1/bind', { sessionId: pubId, allowControl: true }, token);

      const png2 = Buffer.from(VALID_PNG);
      const r1 = await api('/v1/run', {
        requestId: '33333333-3333-4333-8333-333333333333',
        sessionId: pubId,
        text: '对比两张图',
        uploads: [
          { name: 'image.png', mime: 'image/png', base64: VALID_PNG.toString('base64') },
          { name: 'image.png', mime: 'image/png', base64: png2.toString('base64') },
        ],
      }, token);
      assert.equal(r1.status, 202);

      // While running, a second send must say 豆包工作 (not 千问办公)
      const rBusy = await api('/v1/run', {
        requestId: '44444444-4444-4444-8444-444444444444',
        sessionId: pubId,
        text: '并发消息',
      }, token);
      assert.equal(rBusy.status, 409);
      assert.match(rBusy.data.error.message, /豆包工作本轮仍在运行/);

      // Check tool title updated from placeholder to real title
      let snap;
      for (let i = 0; i < 30; i += 1) {
        snap = (await api('/v1/snapshot', undefined, token)).data.data;
        if (snap.run.activities.some(a => a.label === '调用 显示当前工作目录')) break;
        await new Promise(r => setTimeout(r, 20));
      }
      assert.ok(snap.run.activities.some(a => a.label === '调用 显示当前工作目录'));
      const userWithTwoImages = snap.run.messages.find(m => m.text === '对比两张图');
      assert.equal(userWithTwoImages.files.length, 2);
      assert.notEqual(userWithTwoImages.files[0].mediaId, userWithTwoImages.files[1].mediaId);

      holdPromptResolve?.();
      await new Promise(r => setTimeout(r, 30));

      // Incrementing authEpoch respawns a fresh ACP process
      epoch = 2;
      await adapter.listSessions();
      assert.equal(spawnCount, 2);
    } finally {
      await connector.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

// Helper using real createDoubaoAcpClient with injected fake process
import { createDoubaoAcpClient } from '../../../src/adapters/doubao/acp-client.mjs';
function createFakeClientWrapper(acpOpts, makeProc) {
  return createDoubaoAcpClient({
    ...acpOpts,
    spawnImpl: () => makeProc(),
  });
}

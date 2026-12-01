import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenCodeAdapter, openCodeSessionKey, stripOpenCodeAttachmentHeader, stripOpenCodeFallbackPageContext } from '../../../src/adapters/opencode/opencode.mjs';
import { createOpenCodeClient } from '../../../src/adapters/opencode/opencode-client.mjs';
import { createOpenCodeServiceManager, discoverOpenCodeService, findOpenCodeCli } from '../../../src/runtime/opencode-service.mjs';
import { createProductAdapters } from '../../../src/adapters/product-adapters.mjs';
import { createConnector } from '../../../src/http/server.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const XLSX_MIN = Buffer.from('PK\x03\x04' + '0'.repeat(24), 'binary');

function createMockOpenCodeServer() {
  const password = 'test-opencode-password-123456';
  const expectedAuth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
  const sessions = new Map([
    ['ses_raw_1', {
      id: 'ses_raw_1',
      title: '初始会话',
      location: { directory: '/tmp/demo-project' },
      time: { created: 1700000000000, updated: 1700000001000 },
      outcome: 'succeeded',
      model: { providerID: 'opencode', id: 'claude-sonnet' },
    }],
  ]);
  const messages = new Map([
    ['ses_raw_1', [
      {
        id: 'msg_u1',
        type: 'user',
        text: '看这张图',
        files: [{ name: 'shot.png', mime: 'image/png', data: PNG_1X1.toString('base64'), source: { type: 'upload' } }],
      },
      {
        id: 'msg_a1',
        type: 'assistant',
        content: [
          { type: 'reasoning', text: 'hidden reasoning', time: { created: 100, completed: 200 } },
          { type: 'tool', id: 'tool_1', name: 'bash', state: { status: 'completed', input: { command: 'ls' }, content: 'ok' }, time: { created: 200, completed: 300 } },
          { type: 'text', text: '这是一张测试图片。' },
        ],
      },
    ]],
  ]);
  const permissions = new Map([
    ['ses_raw_1', [
      { id: 'perm_1', sessionID: 'ses_raw_1', action: 'bash', resources: ['rm -rf /tmp/foo'], message: '确认执行命令？' },
    ]],
  ]);
  const forms = new Map([
    ['ses_raw_1', [
      {
        id: 'form_1',
        sessionID: 'ses_raw_1',
        title: '选择方案',
        state: { status: 'pending' },
        fields: [{ key: 'plan', type: 'string', title: '方案', options: [{ value: 'a', label: '方案A' }], required: true }],
      },
    ]],
  ]);
  const prompts = [];
  const instructions = [];
  const repliedPerms = [];
  const repliedForms = [];
  const sseClients = new Set();

  const readJson = req => new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && url.pathname === '/api/info') {
      return json(200, { version: '2.4.3', pid: process.pid, urls: [] });
    }
    if (req.method === 'GET' && url.pathname === '/api/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ id: 'evt_conn', type: 'server.connected', data: { stream: 's1' } })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      return json(200, { data: [...sessions.values()] });
    }
    if (req.method === 'POST' && url.pathname === '/api/session') {
      const body = await readJson(req);
      const id = 'ses_raw_new_' + (sessions.size + 1);
      const created = {
        id,
        title: body.title || '',
        location: body.location || { directory: '/tmp/demo-project' },
        time: { created: Date.now(), updated: Date.now() },
      };
      sessions.set(id, created);
      messages.set(id, []);
      return json(200, { data: created });
    }
    if (req.method === 'GET' && url.pathname === '/api/session/active') {
      return json(200, { data: {} });
    }
    let m;
    if (req.method === 'GET' && (m = /^\/api\/session\/([^/]+)$/.exec(url.pathname))) {
      const s = sessions.get(decodeURIComponent(m[1]));
      return s ? json(200, { data: s }) : json(404, { _tag: 'SessionNotFoundError', message: 'Not found' });
    }
    if (req.method === 'GET' && (m = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname))) {
      const list = messages.get(decodeURIComponent(m[1])) || [];
      return json(200, { data: [...list].reverse() });
    }
    if (req.method === 'GET' && (m = /^\/api\/session\/([^/]+)\/inbox$/.exec(url.pathname))) {
      return json(200, { data: [] });
    }
    if (req.method === 'POST' && (m = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname))) {
      const body = await readJson(req);
      prompts.push({ sessionID: decodeURIComponent(m[1]), body });
      return json(200, { data: { id: body.id || 'msg_resp', type: 'user', payload: { text: body.text } } });
    }
    if (req.method === 'POST' && (m = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname))) {
      return json(200, { interrupted: true });
    }
    if (req.method === 'GET' && (m = /^\/api\/session\/([^/]+)\/permission$/.exec(url.pathname))) {
      return json(200, { data: permissions.get(decodeURIComponent(m[1])) || [] });
    }
    if (req.method === 'POST' && (m = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(url.pathname))) {
      const body = await readJson(req);
      const sid = decodeURIComponent(m[1]);
      const reqId = decodeURIComponent(m[2]);
      repliedPerms.push({ sid, reqId, decision: body.decision });
      permissions.set(sid, (permissions.get(sid) || []).filter(p => p.id !== reqId));
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && (m = /^\/api\/session\/([^/]+)\/form$/.exec(url.pathname))) {
      return json(200, { data: forms.get(decodeURIComponent(m[1])) || [] });
    }
    if (req.method === 'GET' && (m = /^\/api\/session\/([^/]+)\/form\/([^/]+)$/.exec(url.pathname))) {
      const sid = decodeURIComponent(m[1]);
      const fid = decodeURIComponent(m[2]);
      const found = (forms.get(sid) || []).find(f => f.id === fid);
      return found ? json(200, { data: found }) : json(404, { _tag: 'FormNotFoundError', message: 'Not found' });
    }
    if (req.method === 'POST' && (m = /^\/api\/session\/([^/]+)\/form\/([^/]+)\/reply$/.exec(url.pathname))) {
      const body = await readJson(req);
      const sid = decodeURIComponent(m[1]);
      const fid = decodeURIComponent(m[2]);
      repliedForms.push({ sid, fid, answer: body.answer });
      forms.set(sid, (forms.get(sid) || []).filter(f => f.id !== fid));
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'PUT' && (m = /^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/([^/]+)$/.exec(url.pathname))) {
      const body = await readJson(req);
      instructions.push({ sid: decodeURIComponent(m[1]), key: decodeURIComponent(m[2]), value: body.value });
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'DELETE' && (m = /^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/([^/]+)$/.exec(url.pathname))) {
      res.writeHead(204);
      res.end();
      return;
    }
    json(404, { message: 'Not Found' });
  });

  const emitSse = event => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) res.write(frame);
  };

  return { server, password, prompts, instructions, repliedPerms, repliedForms, emitSse };
}

test('OpenCode adapter discovers service, maps ses_oc_ sessions, approvals, forms, attachments, and SSE title sync', async () => {
  const mock = createMockOpenCodeServer();
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  const port = mock.server.address().port;
  const dir = await mkdtemp(join(tmpdir(), 'oc-test-'));
  const uploadDir = join(dir, 'uploads');
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'service.json'), JSON.stringify({
    id: 'svc-1',
    version: '2.4.3',
    url: `http://127.0.0.1:${port}`,
    pid: process.pid,
    password: mock.password,
  }));

  try {
    const discovered = await discoverOpenCodeService({ statePaths: [join(stateDir, 'service.json')] });
    assert.equal(discovered?.version, '2.4.3');

    const adapter = createOpenCodeAdapter({
      discover: () => discoverOpenCodeService({ statePaths: [join(stateDir, 'service.json')] }),
      directory: dir,
      uploadDir,
    });

    const health = await adapter.health();
    assert.equal(health.ready, true);
    assert.equal(health.version, '2.4.3');

    const sessions = await adapter.listSessions();
    assert.equal(sessions.length, 1);
    const publicId = openCodeSessionKey('ses_raw_1');
    assert.equal(sessions[0].id, publicId);
    assert.equal(sessions[0].projectName, 'demo-project');

    const bound = await adapter.bindSession(publicId);
    assert.equal(bound.title, '初始会话');

    const snapshot = await adapter.readShared(publicId);
    assert.equal(snapshot.messages.length, 2);
    assert.equal(snapshot.messages[0].files.length, 1);
    assert.ok(snapshot.messages[0].files[0].mediaId);
    assert.equal(snapshot.approvals.length, 1);
    assert.equal(snapshot.questions.length, 1);

    const media = await adapter.readGeneratedImage(publicId, snapshot.messages[0].files[0].mediaId);
    assert.equal(media.mime, 'image/png');
    assert.equal(media.base64, PNG_1X1.toString('base64'));

    await adapter.respondApproval(publicId, 'perm_1', 'accept');
    assert.equal(mock.repliedPerms[0].decision, 'once');

    await adapter.replyQuestion(publicId, 'form_1', [['a']]);
    assert.deepEqual(mock.repliedForms[0].answer, { plan: 'a' });

    await adapter.sendShared(publicId, '分析这个表格', {
      requestId: '11111111-1111-4111-8111-111111111111',
      pageContext: { appId: '925', pageId: '20', pageName: '测试页', draftVersionNo: 1, webOrigin: 'http://local.lt.com:8251' },
      uploads: [
        { name: 'data.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: XLSX_MIN.toString('base64') },
        { name: 'img.png', mime: 'image/png', base64: PNG_1X1.toString('base64') },
      ],
    });
    assert.equal(mock.instructions.length, 1);
    assert.equal(mock.instructions[0].key, 'km-page-context');
    assert.equal(mock.prompts.length, 1);
    assert.equal(mock.prompts[0].body.delivery, 'queue');
    assert.equal(mock.prompts[0].body.files.length, 1);
    assert.match(mock.prompts[0].body.files[0].uri, /^data:image\/png;base64,/);
    assert.match(mock.prompts[0].body.text, /【本地上传附件】/);
    assert.match(mock.prompts[0].body.text, /data\.xlsx（Excel 表格）：.+\/data\.xlsx/);
    assert.match(mock.prompts[0].body.text, /img\.png（图片）：.+\/img\.png/);
    assert.equal(stripOpenCodeAttachmentHeader(mock.prompts[0].body.text), '分析这个表格');
    assert.equal(mock.prompts[0].body.metadata.kmFiles.length, 2);

    await adapter.sendShared(publicId, '立刻插队补充一条要求', {
      requestId: '22222222-2222-4222-8222-222222222222',
      delivery: 'steer',
    });
    assert.equal(mock.prompts.length, 2);
    assert.equal(mock.prompts[1].body.delivery, 'steer');

    const events = [];
    const watcher = adapter.watch(publicId, evt => events.push(evt));
    await watcher.ready;
    mock.emitSse({ id: 'evt_rename', type: 'session.renamed', created: Date.now(), data: { sessionID: 'ses_raw_1', title: '订单汇总分析' } });
    mock.emitSse({ id: 'evt_perm', type: 'permission.asked', created: Date.now(), data: { id: 'perm_2', sessionID: 'ses_raw_1', action: 'write', resources: ['a.html'] } });
    await new Promise(resolve => setTimeout(resolve, 60));
    watcher.close();

    assert.ok(events.some(e => e.type === 'session.title.updated' && e.data.sessionID === publicId && e.data.title === '订单汇总分析'));
    assert.ok(events.some(e => e.type === 'session.approval.created' && e.data.approval.id === 'perm_2' && e.data.approval.kind === 'fileChange'));

    const created = await adapter.createSharedSession();
    assert.match(created.id, /^ses_oc_[a-f0-9]{32}$/);
    await adapter.close();
  } finally {
    await new Promise(resolve => mock.server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenCode service manager auto-runs opencode service start and exposes /v1/opencode/prepare', async () => {
  let started = false;
  let startCalls = 0;
  const serviceManager = createOpenCodeServiceManager({
    discover: async () => started ? { version: '2.4.3', client: createOpenCodeClient({ baseUrl: 'http://127.0.0.1:49374' }) } : null,
    findCli: async () => ({ path: '/Users/admin/.opencode/bin/opencode', version: '2.2.7' }),
    run: async (cmd, args) => {
      assert.equal(cmd, '/Users/admin/.opencode/bin/opencode');
      assert.deepEqual(args, ['service', 'start']);
      startCalls++;
      started = true;
      return { stdout: '', stderr: '' };
    },
    pollMs: 10,
    timeoutMs: 2000,
  });

  const adapter = createProductAdapters(
    { adapter: 'generic', codexEnabled: false, opencodeEnabled: true, opencodeServiceManager: serviceManager },
    {
      opencode: ({ serviceManager: mgr }) => createOpenCodeAdapter({
        discover: async () => started ? {
          version: '2.4.3',
          client: {
            listSessions: async () => [],
            createSession: async () => ({ id: 'ses_raw_auto', title: '', location: { directory: '/tmp' } }),
          },
        } : null,
        serviceManager: mgr,
      }),
    }
  );

  const connector = createConnector({
    adapter,
    allowedOrigins: ['http://127.0.0.1:4173'],
    pairCode: '123456',
    enableMultiAgentFollow: true,
    projectIndependentSessions: true,
    opencodeServiceManager: serviceManager,
  });
  await new Promise(resolve => connector.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${connector.server.address().port}`;
  const origin = 'http://127.0.0.1:4173';
  try {
    const healthRes = await fetch(base + '/v1/health', { headers: { Origin: origin, 'X-Km-Agent': '1' } }).then(r => r.json());
    assert.equal(healthRes.data.capabilities.openCodePreparation, true);

    const pairRes = await fetch(base + '/v1/pair', {
      method: 'POST',
      headers: { Origin: origin, 'X-Km-Agent': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '123456' }),
    }).then(r => r.json());
    const auth = { Origin: origin, 'X-Km-Agent': '1', Authorization: 'Bearer ' + pairRes.data.token, 'Content-Type': 'application/json' };

    const prepRes = await fetch(base + '/v1/opencode/prepare', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ instanceId: connector.instanceId }),
    });
    assert.equal(prepRes.status, 202);

    await new Promise(resolve => setTimeout(resolve, 60));
    const statusRes = await fetch(base + '/v1/opencode/prepare', { headers: auth }).then(r => r.json());
    assert.equal(statusRes.data.phase, 'ready');
    assert.equal(startCalls, 1);

    const sourcesRes = await fetch(base + '/v1/sources', { headers: auth }).then(r => r.json());
    const ocSource = sourcesRes.data.sources.find(s => s.provider === 'opencode');
    assert.equal(ocSource.status, 'available');
    assert.equal(ocSource.sessionCreation, true);
    assert.equal(ocSource.preparation.phase, 'ready');
  } finally {
    await connector.close();
  }
});

test('OpenCode adapter auto-recovers after service restart, rejects symlink uploadDir, and wraps Windows .cmd safely', async () => {
  let discoverCalls = 0;
  let listCallsOnOld = 0;
  const oldClient = {
    listSessions: async () => {
      listCallsOnOld++;
      const err = new Error('Unauthorized');
      err.status = 401;
      throw err;
    },
  };
  const freshClient = {
    listSessions: async () => [{ id: 'ses_after_restart', title: '重启后会话', location: { directory: '/Users/admin' }, time: { updated: 100 } }],
  };
  const dir = await mkdtemp(join(tmpdir(), 'oc-recover-'));
  const targetDir = join(dir, 'real-uploads');
  const linkDir = join(dir, 'symlink-uploads');
  await mkdir(targetDir, { recursive: true });
  await symlink(targetDir, linkDir);

  try {
    const adapter = createOpenCodeAdapter({
      discover: async () => {
        discoverCalls++;
        return { version: '2.4.3', client: discoverCalls === 1 ? oldClient : freshClient };
      },
      directory: dir,
      uploadDir: linkDir,
    });
    const list = await adapter.listSessions();
    assert.equal(listCallsOnOld, 1);
    assert.equal(discoverCalls, 2);
    assert.equal(list.length, 1);
    assert.equal(list[0].title, '重启后会话');

    assert.equal(
      stripOpenCodeFallbackPageContext('【OpenCode 页面协作上下文 v1】\nmeta\n【用户原文开始】\n真实需求\n【用户原文结束】'),
      '真实需求'
    );

    const fakeBinDir = join(dir, 'winbin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeCmd = join(fakeBinDir, 'opencode.cmd');
    await writeFile(fakeCmd, '@echo opencode v2.4.3\r\n');
    const invocations = [];
    const cli = await findOpenCodeCli({
      env: { KM_AGENT_OPENCODE_BIN: fakeCmd, PATH: '' },
      home: dir,
      platform: 'win32',
      run: async (cmd, args, opts) => {
        invocations.push({ cmd, args, opts });
        return { stdout: 'opencode v2.4.3', stderr: '' };
      },
    });
    assert.equal(cli.version, '2.4.3');
    assert.match(invocations[0].cmd, /cmd\.exe$/i);
    assert.deepEqual(invocations[0].args, ['/d', '/s', '/c', fakeCmd, '--version']);
    assert.equal(invocations[0].opts.windowsHide, true);
    assert.equal(invocations[0].opts.shell, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

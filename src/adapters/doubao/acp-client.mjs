import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { spawnCli } from '../../runtime/doubao-service.mjs';

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30000;

export function createDoubaoAcpClient({
  cliPath,
  cwd,
  platform = process.platform,
  spawnImpl = spawn,
  clientName = 'kuaimai-agent-connector',
  clientVersion = '0.13.0',
  onNotification = () => {},
  onPermissionRequest = null,
  onDisconnect = () => {},
} = {}) {
  let proc = null;
  let rl = null;
  let nextId = 1;
  let initPromise = null;
  let initResult = null;
  let closed = false;
  const pending = new Map();

  function writeMessage(payload) {
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
      throw Object.assign(Error('豆包 ACP 通道未连接'), { code: 'DOUBAO_ACP_DISCONNECTED' });
    }
    proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  function rejectAllPending(reason) {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
  }

  function teardownProcess(reason, notify = true) {
    const hadProc = Boolean(proc);
    if (rl) {
      try { rl.close(); } catch {}
      rl = null;
    }
    if (proc) {
      const old = proc;
      proc = null;
      try { old.kill('SIGTERM'); } catch {}
    }
    initPromise = null;
    initResult = null;
    rejectAllPending(reason);
    if (notify && hadProc && !closed) {
      onDisconnect(reason);
    }
  }

  function handleIncomingRequest(msg) {
    const reply = result => {
      try {
        writeMessage({ jsonrpc: '2.0', id: msg.id, result });
      } catch {}
    };
    const replyError = (code, message) => {
      try {
        writeMessage({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
      } catch {}
    };
    if (msg.method === 'session/request_permission') {
      if (typeof onPermissionRequest === 'function') {
        try {
          onPermissionRequest(msg.params || {}, {
            select: optionId => reply({ outcome: { outcome: 'selected', optionId } }),
            cancel: () => reply({ outcome: { outcome: 'cancelled' } }),
          });
        } catch {
          reply({ outcome: { outcome: 'cancelled' } });
        }
      } else {
        reply({ outcome: { outcome: 'cancelled' } });
      }
      return;
    }
    replyError(-32601, 'Method not supported by client');
  }

  function handleLine(line) {
    if (!line || !line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = Object.assign(
          Error(msg.error.message || '豆包 ACP 请求失败'),
          {
            code: msg.error.data?.reason || msg.error.code || 'DOUBAO_ACP_ERROR',
            rpcCode: msg.error.code,
            rpcData: msg.error.data,
          },
        );
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.id !== undefined && typeof msg.method === 'string') {
      handleIncomingRequest(msg);
      return;
    }
    if (typeof msg.method === 'string') {
      try {
        onNotification(msg.method, msg.params || {});
      } catch {}
    }
  }

  function rawRpc(method, params, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, signal } = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || Error('请求已取消'));
        return;
      }
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        pending.delete(id);
        cleanup();
        reject(signal.reason || Error('请求已取消'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          pending.delete(id);
          cleanup();
          reject(Object.assign(Error(`豆包 ACP ${method} 超时`), { code: 'DOUBAO_ACP_TIMEOUT' }));
        }, timeoutMs);
        timer.unref?.();
      }
      pending.set(id, {
        timer,
        resolve: value => { cleanup(); resolve(value); },
        reject: err => { cleanup(); reject(err); },
      });
      try {
        writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        pending.delete(id);
        cleanup();
        reject(err);
      }
    });
  }

  async function ensureConnected(resolvedCliPath = cliPath) {
    if (closed) throw Object.assign(Error('豆包 ACP 客户端已关闭'), { code: 'DOUBAO_ACP_CLOSED' });
    if (initResult && proc && !proc.killed) return initResult;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const bin = typeof resolvedCliPath === 'function' ? await resolvedCliPath() : resolvedCliPath;
      if (closed) throw Object.assign(Error('豆包 ACP 客户端已关闭'), { code: 'DOUBAO_ACP_CLOSED' });
      if (!bin) throw Object.assign(Error('未找到豆包 CLI 可执行文件'), { code: 'DOUBAO_CLI_NOT_FOUND' });
      const args = ['acp', 'serve', ...(cwd ? ['-C', cwd] : [])];
      const child = spawnCli(spawnImpl, bin, args, {
        platform,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      proc = child;
      // Drain stderr silently so the child never blocks on a full stderr pipe.
      child.stderr?.resume?.();
      rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', handleLine);
      child.once('error', error => {
        if (proc !== child) return;
        teardownProcess(Object.assign(Error(error?.message || '豆包 ACP 进程异常'), { code: 'DOUBAO_ACP_DISCONNECTED' }));
      });
      child.once('exit', (code, signalName) => {
        if (proc !== child) return;
        const msg = signalName ? `豆包 ACP 进程已退出（${signalName}）` : `豆包 ACP 进程已退出（${code ?? 'unknown'}）`;
        teardownProcess(Object.assign(Error(msg), { code: 'DOUBAO_ACP_DISCONNECTED' }));
      });
      try {
        const result = await rawRpc('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: clientName, version: clientVersion },
        }, { timeoutMs: 20000 });
        initResult = result;
        return result;
      } catch (error) {
        teardownProcess(error, false);
        throw error;
      }
    })();
    try {
      return await initPromise;
    } catch (error) {
      initPromise = null;
      throw error;
    }
  }

  async function rpc(method, params, options) {
    await ensureConnected();
    return rawRpc(method, params, options);
  }

  async function close() {
    if (closed) return;
    closed = true;
    teardownProcess(Object.assign(Error('豆包 ACP 客户端已关闭'), { code: 'DOUBAO_ACP_CLOSED' }), false);
  }

  return {
    ensureConnected,
    isConnected: () => Boolean(initResult && proc && !proc.killed),
    agentInfo: () => initResult?.agentInfo || null,
    sessionList: (params = {}, opts) => rpc('session/list', params, opts),
    sessionNew: (params, opts) => rpc('session/new', params, opts),
    sessionLoad: (params, opts) => rpc('session/load', params, opts),
    sessionPrompt: (params, opts) => rpc('session/prompt', params, { timeoutMs: 0, ...opts }),
    sessionCancel: (params, opts) => rpc('session/cancel', params, { timeoutMs: 10000, ...opts }),
    close,
  };
}

import { execFile } from 'node:child_process';
import { lstat, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { assertLoopbackUrl, basicAuthHeaders, createOpenCodeClient } from '../adapters/opencode/opencode-client.mjs';

const exec = promisify(execFile);

export function defaultOpenCodeStatePaths({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  const paths = [];
  if (env.KM_AGENT_OPENCODE_STATE_DIR) {
    paths.push(join(env.KM_AGENT_OPENCODE_STATE_DIR, 'service.json'));
  }
  if (env.XDG_STATE_HOME) {
    paths.push(join(env.XDG_STATE_HOME, 'opencode', 'service.json'));
  }
  paths.push(join(home, '.local', 'state', 'opencode', 'service.json'));
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) paths.push(join(env.LOCALAPPDATA, 'opencode', 'state', 'service.json'));
    if (env.LOCALAPPDATA) paths.push(join(env.LOCALAPPDATA, 'opencode', 'service.json'));
    if (env.APPDATA) paths.push(join(env.APPDATA, 'opencode', 'state', 'service.json'));
  }
  return [...new Set(paths)];
}

async function readServiceFile(filePath, { platform = process.platform, uid = process.getuid?.() } = {}) {
  let info;
  try { info = await lstat(filePath); } catch { return null; }
  if (!info.isFile() || info.isSymbolicLink()) return null;
  if (platform !== 'win32' && typeof uid === 'number' && info.uid !== uid) return null;
  let parsed;
  try { parsed = JSON.parse(await readFile(filePath, 'utf8')); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.url !== 'string') return null;
  const url = assertLoopbackUrl(parsed.url);
  const password = typeof parsed.password === 'string' ? parsed.password : '';
  return {
    id: typeof parsed.id === 'string' ? parsed.id : null,
    url,
    pid: Number.isSafeInteger(parsed.pid) ? parsed.pid : null,
    version: typeof parsed.version === 'string' ? parsed.version : null,
    headers: basicAuthHeaders(password),
  };
}

export async function discoverOpenCodeService({
  statePaths = defaultOpenCodeStatePaths(),
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  uid = process.getuid?.(),
  signal,
} = {}) {
  for (const filePath of statePaths) {
    let record;
    try { record = await readServiceFile(filePath, { platform, uid }); } catch { continue; }
    if (!record) continue;
    try {
      const client = createOpenCodeClient({ baseUrl: record.url, headers: record.headers, fetchImpl });
      const info = await client.info({ signal, timeoutMs: 1500 });
      const version = typeof info?.version === 'string' ? info.version : record.version;
      if (!version || !version.startsWith('2.')) continue;
      return {
        url: record.url,
        headers: record.headers,
        version,
        pid: Number.isSafeInteger(info?.pid) ? info.pid : record.pid,
        id: record.id,
        client,
      };
    } catch {
      continue;
    }
  }
  return null;
}

function parseCliMajor(output) {
  const match = /(?:^|[^\d.])v?(\d+)\.(\d+)\.(\d+)\b/i.exec(String(output || ''));
  return match ? { major: Number(match[1]), version: `${match[1]}.${match[2]}.${match[3]}` } : null;
}

function runCli(run, file, args, { platform = process.platform, timeout = 15000, maxBuffer = 1024 * 1024, signal } = {}) {
  const opts = { encoding: 'utf8', timeout, maxBuffer, shell: false, windowsHide: true, ...(signal ? { signal } : {}) };
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
    return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', file, ...args], opts);
  }
  return run(file, args, opts);
}

export async function findOpenCodeCli({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  run = exec,
} = {}) {
  const names = platform === 'win32' ? ['opencode.exe', 'opencode.cmd', 'opencode'] : ['opencode'];
  const candidates = [];
  if (env.KM_AGENT_OPENCODE_BIN) candidates.push(env.KM_AGENT_OPENCODE_BIN);
  for (const name of names) candidates.push(join(home, '.opencode', 'bin', name));
  for (const dir of String(env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(join(dir, name));
  }
  const unique = [...new Set(candidates)];
  let legacyVersion = null;
  for (const file of unique) {
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) continue;
    try {
      const { stdout, stderr } = await runCli(run, file, ['--version'], {
        platform,
        timeout: 4000,
        maxBuffer: 256 * 1024,
      });
      const parsed = parseCliMajor(`${stdout || ''}\n${stderr || ''}`);
      if (parsed && parsed.major >= 2) return { path: file, version: parsed.version };
      if (parsed && parsed.major < 2 && !legacyVersion) legacyVersion = parsed.version;
    } catch {
      continue;
    }
  }
  if (legacyVersion) {
    throw Error(`检测到旧版 OpenCode（${legacyVersion}），请升级到 OpenCode 2.x 后重试`);
  }
  throw Error('未找到 OpenCode CLI，请先安装 OpenCode 2.x');
}

export function createOpenCodeServiceManager({
  discover = () => discoverOpenCodeService(),
  findCli = () => findOpenCodeCli(),
  run = exec,
  pollMs = 250,
  timeoutMs = 12000,
} = {}) {
  let flight = null;
  let closed = false;
  let lifetime = new AbortController();
  let preparation = { phase: 'idle', message: '等待连接 OpenCode 后台服务。', version: null };

  const status = () => ({ ...preparation });
  const update = (phase, message, version = preparation.version) => {
    preparation = { phase, message, version };
  };

  async function readPreparation() {
    if (closed) return status();
    if (flight) return status();
    try {
      const running = await discover();
      if (running) {
        update('ready', 'OpenCode 后台服务已就绪，可选择或新建会话', running.version);
      } else if (preparation.phase === 'ready') {
        update('idle', 'OpenCode 后台服务未运行，可自动拉起。', null);
      }
    } catch {}
    return status();
  }

  function ensure({ assertAllowed = () => {} } = {}) {
    if (closed) throw Error('OpenCode 桥接已关闭');
    assertAllowed();
    if (flight) return status();
    update('starting', '正在检查并启动 OpenCode 后台服务…', preparation.version);
    flight = (async () => {
      try {
        const existing = await discover();
        if (existing) {
          if (!closed) update('ready', 'OpenCode 后台服务已就绪，可选择或新建会话', existing.version);
          return;
        }
        lifetime.signal.throwIfAborted();
        assertAllowed();
        const cli = await findCli();
        lifetime.signal.throwIfAborted();
        assertAllowed();
        update('starting', `正在启动 OpenCode（v${cli.version}）后台服务…`, cli.version);
        await runCli(run, cli.path, ['service', 'start'], {
          timeout: 15000,
          maxBuffer: 1024 * 1024,
          signal: lifetime.signal,
        });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          lifetime.signal.throwIfAborted();
          const started = await discover();
          if (started) {
            if (!closed) update('ready', 'OpenCode 后台服务已就绪，可选择或新建会话', started.version);
            return;
          }
          await delay(pollMs, undefined, { signal: lifetime.signal });
        }
        throw Error('OpenCode 后台服务启动超时，请在本机运行 opencode service status 检查状态');
      } catch (error) {
        if (!closed && error?.name !== 'AbortError') {
          update('failed', String(error?.message || 'OpenCode 后台服务启动失败').slice(0, 180), null);
        }
      } finally {
        flight = null;
      }
    })();
    return status();
  }

  async function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    try { await flight; } catch {}
    flight = null;
    lifetime = new AbortController();
    update('idle', '等待连接 OpenCode 后台服务。', null);
    closed = false;
  }

  return { ensure, status, readPreparation, close };
}

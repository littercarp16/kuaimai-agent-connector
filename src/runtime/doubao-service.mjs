import { execFile, spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const MIN_DOUBAO_CLI_VERSION = '2.38.0';
const MAX_QR_BYTES = 256 * 1024;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const missingCliMessage = '未检测到本机豆包 CLI（@bytedance/doubao-cli），请将最新连接请求复制给豆包工作执行后重试。';
const incompatibleCliMessage = (currentVersion, minVersion = MIN_DOUBAO_CLI_VERSION) =>
  `检测到本机豆包 CLI 版本过低或不兼容（当前 v${currentVersion}，需要 v${minVersion}+ 且支持 ACP v1），请将最新连接请求复制给豆包工作升级后重试。`;

function parseDoubaoVersion(output) {
  const match = /(?:doubao\s+)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)\b/i.exec(String(output || ''));
  return match ? match[1] : null;
}

export function compareSemver(a, b) {
  const parts = version => version.split(/[+-]/, 1)[0].split('.').map(Number);
  const left = parts(a), right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

export function spawnCli(spawnImpl, file, args, { platform = process.platform, ...options } = {}) {
  const opts = { shell: false, windowsHide: true, ...options };
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
    return spawnImpl(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', file, ...args], opts);
  }
  return spawnImpl(file, args, opts);
}

function runCli(run, file, args, { platform = process.platform, timeout = 12000, maxBuffer = 1024 * 1024, signal } = {}) {
  const opts = { encoding: 'utf8', timeout, maxBuffer, shell: false, windowsHide: true, ...(signal ? { signal } : {}) };
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
    return run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', file, ...args], opts);
  }
  return run(file, args, opts);
}

export async function findDoubaoCli({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  run = exec,
  statImpl = stat,
  minVersion = MIN_DOUBAO_CLI_VERSION,
} = {}) {
  const names = platform === 'win32' ? ['doubao.cmd', 'doubao.exe', 'doubao'] : ['doubao'];
  const candidates = [];
  if (env.KM_AGENT_DOUBAO_BIN) candidates.push(env.KM_AGENT_DOUBAO_BIN);
  for (const name of names) {
    candidates.push(join(home, '.local', 'bin', name));
    candidates.push(join(home, '.bun', 'bin', name));
    if (platform === 'win32') {
      if (env.APPDATA) candidates.push(join(env.APPDATA, 'npm', name));
      if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'Programs', 'doubao', name));
    } else {
      candidates.push(join('/usr/local/bin', name));
      candidates.push(join('/opt/homebrew/bin', name));
    }
  }
  for (const dir of String(env.PATH || '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(join(dir, name));
  }
  const unique = [...new Set(candidates)];
  let incompatibleCandidate = null;
  for (const file of unique) {
    const info = await statImpl(file).catch(() => null);
    if (!info?.isFile()) continue;
    try {
      const { stdout, stderr } = await runCli(run, file, ['--version'], {
        platform,
        timeout: 6000,
        maxBuffer: 256 * 1024,
      });
      const version = parseDoubaoVersion(`${stdout || ''}\n${stderr || ''}`);
      if (!version) continue;
      let compatible = compareSemver(version, minVersion) >= 0;
      if (compatible) {
        try {
          const help = await runCli(run, file, ['acp', '--help'], {
            platform,
            timeout: 6000,
            maxBuffer: 256 * 1024,
          });
          compatible = !/unknown command|unrecognized|not a .* command|未知命令|无效命令/i.test(`${help.stdout || ''}\n${help.stderr || ''}`);
        } catch {
          compatible = false;
        }
      }
      if (compatible) return { path: file, version };
      incompatibleCandidate ??= { path: file, version };
    } catch {
      continue;
    }
  }
  if (incompatibleCandidate) {
    const { path: cliPath, version: currentVersion } = incompatibleCandidate;
    throw Object.assign(
      Error(incompatibleCliMessage(currentVersion, minVersion)),
      { code: 'DOUBAO_CLI_INCOMPATIBLE', currentVersion, minVersion, cliPath },
    );
  }
  throw Object.assign(Error(missingCliMessage), { code: 'DOUBAO_CLI_NOT_FOUND', minVersion });
}

export async function checkDoubaoAuth(cliPath, {
  platform = process.platform,
  run = exec,
  signal,
} = {}) {
  try {
    const { stdout, stderr } = await runCli(run, cliPath, ['auth', 'status'], {
      platform,
      timeout: 10000,
      maxBuffer: 256 * 1024,
      signal,
    });
    const combined = `${stdout || ''}\n${stderr || ''}`;
    if (/login_required|未登录|请运行\s*`?doubao login`?/i.test(combined)) {
      return { authenticated: false, message: '豆包 CLI 尚未登录，请扫码完成授权。' };
    }
    if (/登录成功|已通过验证|已登录|authenticated/i.test(combined)) {
      return { authenticated: true, message: '豆包工作 CLI 已登录并就绪（ACP v1）' };
    }
    return { authenticated: true, message: '豆包工作 CLI 已就绪（ACP v1）' };
  } catch (error) {
    const combined = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`;
    if (/login_required|未登录|请运行\s*`?doubao login`?/i.test(combined)) {
      return { authenticated: false, message: '豆包 CLI 尚未登录，请扫码完成授权。' };
    }
    throw error;
  }
}

function extractPngPath(text) {
  const raw = String(text || '');
  const match = raw.match(/(?:\/[^\s'"<>|]+|[A-Za-z]:\\[^\s'"<>|]+)\.png\b/);
  return match ? match[0] : null;
}

async function readQrDataUrl(filePath, readFileImpl = readFile) {
  const bytes = await readFileImpl(filePath);
  if (!Buffer.isBuffer(bytes) || bytes.length < 24 || bytes.length > MAX_QR_BYTES) return null;
  if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) return null;
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

export function createDoubaoServiceManager({
  findCli = () => findDoubaoCli(),
  checkAuth = (cliPath, opts) => checkDoubaoAuth(cliPath, opts),
  spawnImpl = spawn,
  readFileImpl = readFile,
  platform = process.platform,
  now = Date.now,
  authCacheTtlMs = 30000,
  loginTimeoutMs = 180000,
} = {}) {
  let closed = false;
  let cliInfo = null;
  let authCheckedAt = 0;
  let authEpoch = 0;
  let checkFlight = null;
  let checkFlightForced = false;
  let cliGeneration = 0;
  let loginAttempt = null;
  let loginProc = null;
  let loginTimer = null;
  let lifetime = new AbortController();
  let preparation = {
    phase: 'idle',
    authenticated: false,
    version: null,
    message: '等待检测本机豆包 CLI（@bytedance/doubao-cli）。',
    qrDataUrl: null,
  };

  const status = () => ({ ...preparation });
  const update = patch => {
    preparation = { ...preparation, ...patch };
  };

  function invalidateAuth() {
    authCheckedAt = 0;
  }

  async function resolveCli() {
    if (cliInfo) return cliInfo;
    const generation = cliGeneration;
    const cli = await findCli();
    if (generation === cliGeneration) cliInfo = cli;
    return cli;
  }

  async function inspect({ force = false } = {}) {
    if (closed) return status();
    if (loginAttempt) return status();
    if (!force && preparation.phase === 'ready' && authCheckedAt && now() - authCheckedAt < authCacheTtlMs) {
      return status();
    }
    if (checkFlight) {
      if (!force || checkFlightForced) return checkFlight;
      // A passive check may be using a cached path; refresh after it finishes.
      await checkFlight;
      return inspect({ force: true });
    }
    const previousCli = cliInfo;
    if (force) {
      cliInfo = null;
      cliGeneration += 1;
      update({ phase: 'checking', message: '正在检测本机豆包 CLI 与登录状态…' });
    }
    checkFlightForced = force;
    checkFlight = (async () => {
      try {
        const cli = await resolveCli();
        if (closed || loginAttempt) return status();
        const auth = await checkAuth(cli.path, { signal: lifetime.signal });
        if (closed || loginAttempt) return status();
        if (auth.authenticated) {
          const wasAuthed = preparation.authenticated === true;
          authCheckedAt = now();
          if (!wasAuthed || (previousCli && (previousCli.path !== cli.path || previousCli.version !== cli.version))) authEpoch += 1;
          update({
            phase: 'ready',
            authenticated: true,
            version: cli.version,
            message: auth.message || '豆包工作 CLI 已就绪（ACP v1）',
            qrDataUrl: null,
          });
        } else {
          authCheckedAt = 0;
          update({
            phase: 'login_required',
            authenticated: false,
            version: cli.version,
            message: auth.message || '豆包 CLI 尚未登录，请扫码完成授权。',
            qrDataUrl: null,
          });
        }
      } catch (error) {
        if (closed || loginAttempt) return status();
        authCheckedAt = 0;
        let message = error?.message || '检测本机豆包 CLI 状态失败';
        if (error?.code === 'DOUBAO_CLI_NOT_FOUND') {
          cliInfo = null;
          message = missingCliMessage;
        } else if (error?.code === 'DOUBAO_CLI_INCOMPATIBLE') {
          cliInfo = null;
          message = incompatibleCliMessage(error.currentVersion, error.minVersion);
        }
        update({
          phase: 'failed',
          authenticated: false,
          version: error?.code === 'DOUBAO_CLI_INCOMPATIBLE' ? error.currentVersion || null : cliInfo?.version || null,
          message: String(message).slice(0, 220),
          qrDataUrl: null,
        });
      } finally {
        checkFlight = null;
        checkFlightForced = false;
      }
      return status();
    })();
    return checkFlight;
  }

  async function readPreparation() {
    if (closed || checkFlight || loginAttempt) return status();
    return inspect({ force: false });
  }

  function ensure({ assertAllowed = () => {} } = {}) {
    if (closed) throw Error('豆包工作桥接已关闭');
    assertAllowed();
    if (loginAttempt || checkFlightForced) return status();
    update({ phase: 'checking', message: '正在检测本机豆包 CLI 与登录状态…' });
    void inspect({ force: true });
    return status();
  }

  function clearLoginProcess() {
    loginAttempt = null;
    clearTimeout(loginTimer);
    loginTimer = null;
    if (loginProc) {
      const proc = loginProc;
      loginProc = null;
      try { proc.kill('SIGTERM'); } catch {}
    }
  }

  function startLogin({ assertAllowed = () => {} } = {}) {
    if (closed) throw Error('豆包工作桥接已关闭');
    assertAllowed();
    if (loginAttempt) return status();
    const attempt = loginAttempt = Symbol('login');
    authCheckedAt = 0;
    update({
      phase: 'authenticating',
      authenticated: false,
      qrDataUrl: null,
      message: '正在生成豆包登录二维码…',
    });
    void (async () => {
      try {
        const cli = await resolveCli();
        if (closed || loginAttempt !== attempt) return;
        assertAllowed();
        const proc = spawnCli(spawnImpl, cli.path, ['login', '--qr=png'], {
          platform,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        loginProc = proc;
        let qrLoaded = false;
        let loginSucceeded = false;
        let outputBuf = '';
        const markReadyNow = version => {
          loginSucceeded = true;
          authCheckedAt = now();
          authEpoch += 1;
          update({
            phase: 'ready',
            authenticated: true,
            version: version || cli.version,
            qrDataUrl: null,
            message: '豆包工作 CLI 已登录并就绪（ACP v1）',
          });
        };
        const onData = async chunk => {
          if (closed || loginProc !== proc) return;
          const piece = chunk.toString('utf8');
          outputBuf += piece;
          if (outputBuf.length > 32 * 1024) outputBuf = outputBuf.slice(-16 * 1024);
          if (!loginSucceeded && /登录成功|授权成功|已通过验证|已登录/i.test(piece)) {
            markReadyNow(cli.version);
            return;
          }
          if (!loginSucceeded && qrLoaded && /已扫码|扫描成功|请在手机|等待确认/i.test(piece)) {
            update({
              phase: 'authenticating',
              authenticated: false,
              version: cli.version,
              message: '已扫码，请在手机端点击确认登录…',
            });
            return;
          }
          if (qrLoaded || loginSucceeded) return;
          const pngPath = extractPngPath(outputBuf);
          if (!pngPath) return;
          try {
            const dataUrl = await readQrDataUrl(pngPath, readFileImpl);
            if (dataUrl && !closed && loginProc === proc && !loginSucceeded) {
              qrLoaded = true;
              update({
                phase: 'authenticating',
                authenticated: false,
                version: cli.version,
                qrDataUrl: dataUrl,
                message: '请使用豆包或飞书移动端扫码并确认登录…',
              });
            }
          } catch {}
        };
        proc.stdout?.on('data', chunk => { void onData(chunk); });
        proc.stderr?.on('data', chunk => { void onData(chunk); });
        loginTimer = setTimeout(() => {
          if (loginProc !== proc) return;
          clearLoginProcess();
          if (!closed && !loginSucceeded) {
            update({
              phase: 'login_required',
              authenticated: false,
              qrDataUrl: null,
              message: '扫码登录已超时，请重新点击生成二维码。',
            });
          }
        }, loginTimeoutMs);
        loginTimer.unref?.();
        proc.once('error', error => {
          if (loginProc !== proc) return;
          clearLoginProcess();
          if (!closed && !loginSucceeded) {
            update({
              phase: 'failed',
              authenticated: false,
              qrDataUrl: null,
              message: String(error?.message || '拉起豆包扫码登录失败').slice(0, 220),
            });
          }
        });
        proc.once('exit', code => {
          if (loginProc !== proc) return;
          clearTimeout(loginTimer);
          loginTimer = null;
          loginProc = null;
          loginAttempt = null;
          if (closed || loginSucceeded) return;
          if (code === 0) {
            if (/login_required|未登录|失败|取消|超时/i.test(outputBuf)) {
              void inspect({ force: true });
            } else {
              markReadyNow(cli.version);
            }
          } else {
            update({
              phase: 'login_required',
              authenticated: false,
              qrDataUrl: null,
              message: '扫码登录未完成，请重试或在终端运行 doubao login。',
            });
          }
        });
      } catch (error) {
        if (loginAttempt !== attempt) return;
        clearLoginProcess();
        if (!closed) {
          update({
            phase: 'failed',
            authenticated: false,
            qrDataUrl: null,
            message: String(error?.message || '无法启动豆包扫码登录').slice(0, 220),
          });
        }
      }
    })();
    return status();
  }

  function cancelLogin() {
    clearLoginProcess();
    if (!closed && preparation.phase === 'authenticating') {
      update({
        phase: 'login_required',
        authenticated: false,
        qrDataUrl: null,
        message: '已取消扫码登录。',
      });
    }
    return status();
  }

  async function getCliPath() {
    const cli = await resolveCli();
    return cli;
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearLoginProcess();
    lifetime.abort();
    await checkFlight?.catch(() => {});
  }

  return {
    status,
    inspect,
    readPreparation,
    ensure,
    startLogin,
    cancelLogin,
    invalidateAuth,
    authEpoch: () => authEpoch,
    getCliPath,
    close,
  };
}

import net from 'node:net';
import { openWebUrl, windowsPathAccess } from '../runtime/windows.mjs';
import { windowsControlClient, listenWindowsControl } from './windows-control.mjs';
import { mkdir, lstat, chmod, unlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, parse } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import packageInfo from '../../package.json' with { type: 'json' };
import { createDesktopHost } from '../desktop/host.mjs';
import { createCodexDesktopManager } from '../runtime/codex-desktop.mjs';
import { workBuddySessionOptions } from '../adapters/workbuddy/session-list.mjs';
import { createWorkBuddyServeManager } from '../runtime/workbuddy-serve.mjs';
import { parseConnectURL } from '../desktop/connect-grants.mjs';
import { DIRECT_REQUEST_TTL_MS } from '../desktop/direct-grants.mjs';
import { validWebOrigin } from '../runtime/web-origin.mjs';
import { claimService } from '../runtime/service-instance.mjs';
import { createFileLogger } from '../runtime/logger.mjs';
import { ORIGINS as EXTENSION_ORIGINS } from '../extension/policy.mjs';

export const VERSION = packageInfo.version;
export const dataRoot = () => join(homedir(), '.kuaimai-agent', 'code');
const sharedDirectory = () => {
  const directory = process.env.KM_AGENT_CODE_INSTANCE_DIR;
  if (!directory) return join(dataRoot(), 'instances', 'shared');
  if (!isAbsolute(directory)) throw Error('KM_AGENT_CODE_INSTANCE_DIR 需要独立实例的绝对目录');
  return directory;
};
const windows = process.platform === 'win32';
const CONTROL_PROTOCOL = 1;
const missingService = error => ['ENOENT', 'ECONNREFUSED'].includes(error.code);
const requireOrigin = origin => {
  if (!validWebOrigin(origin)) throw Error('无效的网页来源');
};
const legacyDirectory = origin => join(dataRoot(), 'instances', createHash('sha256').update(origin).digest('hex').slice(0, 16));
export async function privateDirectory(directory) {
  if (windows) {
    const absolute = resolve(directory);
    await windowsPathAccess(absolute, { create: true });
    return absolute;
  }
  const absolute = resolve(directory).replace(/^\/var\//, '/private/var/').replace(/^\/tmp\//, '/private/tmp/'); let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('运行路径不能包含链接或普通文件');
  }
  const info = await lstat(absolute);
  if (info.uid !== process.getuid()) throw Error('运行目录不属于当前用户');
  await chmod(absolute, 0o700); return absolute;
}
export function decodeRequest(encoded, now = Date.now()) {
  if (typeof encoded !== 'string' || !/^[\w-]{1,10000}$/.test(encoded)) throw Error('连接请求格式无效');
  const value = JSON.parse(Buffer.from(encoded, 'base64url'));
  if (!value || Object.keys(value).sort().join() !== 'created,url' || !Number.isFinite(value.created) || now - value.created >= DIRECT_REQUEST_TTL_MS || value.created > now + 30000) throw Error('连接请求已过期，请在网页重新复制');
  const origin = new URL(value.url).searchParams.get('origin');
  return { ...value, ...parseConnectURL(value.url, [origin]) };
}
export async function control(directory, request) {
  const socketPath = join(directory, 'control.sock');
  if (!windows) {
    const info = await lstat(socketPath);
    if (!info.isSocket() || info.uid !== process.getuid() || (info.mode & 0o077)) throw Error('本机控制通道权限无效');
  }
  const socket = windows ? await windowsControlClient(directory) : net.createConnection(socketPath);
  return new Promise((resolve, reject) => {
    let bytes = '';
    socket.setTimeout(windows ? 60000 : 15000, () => socket.destroy(Error('本机服务响应超时')));
    if (windows) socket.once('secureConnect', () => socket.write(JSON.stringify(request) + '\n'));
    else socket.once('connect', () => socket.end(JSON.stringify(request) + '\n'));
    socket.on('data', data => { bytes += data; if (bytes.length > 20000) socket.destroy(Error('响应过长')); });
    socket.on('error', reject);
    socket.on('end', () => { try { const value = JSON.parse(bytes); if (!value.ok) throw Object.assign(Error(value.error), { code: value.code }); resolve(value.data); } catch (error) { reject(error); } });
  });
}
export async function manageService(action, { origin, directory } = {}) {
  if (origin !== undefined || !directory) requireOrigin(origin);
  const request = { action, origin };
  if (directory) return control(directory, request);
  const shared = await control(sharedDirectory(), request).catch(error => {
    if (!missingService(error)) throw error;
    return null;
  });
  if (shared && (action === 'status' || shared.stopped)) return shared;
  return control(legacyDirectory(origin), { action });
}
export async function runService({ origin, directory = sharedDirectory(), port = 17653, qwenDesktopFactory }) {
  requireOrigin(origin);
  process.title = 'kuaimai-agent-connector';
  directory = await privateDirectory(directory);
  const logger = createFileLogger({ path: join(directory, 'service.log') });
  const socketPath = join(directory, windows ? 'control.json' : 'control.sock');
  const sessionOptions = workBuddySessionOptions();
  delete process.env.KM_AGENT_WORKBUDDY_PASSWORD;
  const workBuddyServeManager = sessionOptions ? null : createWorkBuddyServeManager({ directory });
  let displayedPairCode;
  const host = createDesktopHost({ directory, preferredPort: port, reconnect: true, direct: true, logger, qwenDesktopFactory, workBuddyServeManager, sessionOptions,
    onChange(status) {
      if (!process.stdout.isTTY || !status.pairCode || status.pairCode === displayedPairCode) return;
      displayedPairCode = status.pairCode;
      console.log('本地连接器配对码 ' + status.pairCode + '（10 分钟内有效，仅供已允许的网站使用）');
    },
    // Code mode never installs either the bridge or Codex login task.
    desktopFactory: () => createCodexDesktopManager(),
  });
  let server, closing = false, shutdownRequested = false, ownsControlSocket = false, browserSetup;
  const publicStatus = requestedOrigin => {
    const { endpoint, instanceId, state, origins } = host.status();
    return { version: VERSION, controlProtocol: CONTROL_PROTOCOL, endpoint, instanceId, state: shutdownRequested ? 'stopping' : state, origin: requestedOrigin ?? origins[0] ?? null, origins, pid: process.pid, loginStartup: false, qwenDesktopPreparation: true, openCodePreparation: true, doubaoPreparation: true, workBuddyDesktopPreparation: !!workBuddyServeManager, workBuddySessionSelection: true, workBuddyWebFetchApproval: true, workBuddyBashMode: workBuddyServeManager?.bashMode ?? 'external', logging: logger.status() };
  };
  const fatal = error => logger.error('process.uncaught_exception', { instanceId: host.status().instanceId, error });
  process.on('uncaughtExceptionMonitor', fatal);
  const signals = new Map(['SIGINT','SIGTERM'].map(signal => [signal, () => { logger.info('service.signal', { signal }); void stop().catch(() => { process.exitCode = 1; }); }]));
  async function stop() {
    if (closing) return; closing = true; shutdownRequested = true;
    try {
      server?.close();
      if (ownsControlSocket) await unlink(socketPath).catch(() => {});
      await host.stop();
    } finally {
      for (const [signal, handler] of signals) process.removeListener(signal, handler);
      process.removeListener('uncaughtExceptionMonitor', fatal); logger.close();
    }
  }
  function assertRunning() {
    if (shutdownRequested) throw Object.assign(Error('连接器正在退出'), { code: 'ESHUTDOWN' });
  }
  function registerBrowser() {
    return browserSetup ||= import('../extension/install.mjs').then(module => module.installExtensionHost()).finally(() => { browserSetup = null; });
  }
  try {
    if (!windows && Buffer.byteLength(socketPath) > 100) throw Error('后台运行目录路径过长');
    await host.start({ origins: [origin] });
    // The host lease was acquired first, so only its owner may replace a stale socket.
    if (!windows) try { const old = await lstat(socketPath); if (!old.isSocket() || old.uid !== process.getuid()) throw Error('已有控制路径无法替换'); await unlink(socketPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const onControl = socket => {
      let bytes = '';
      socket.setTimeout(windows ? 60000 : 10000, () => { logger.warn('control.timeout'); socket.destroy(); });
      socket.on('error', error => logger.warn('control.socket_error', { error }));
      let handled = false;
      socket.on('data', data => {
        bytes += data;
        if (bytes.length > 16000) { socket.destroy(); return; }
        if (windows && bytes.endsWith('\n')) void handle();
      });
      socket.once('end', handle);
      async function handle() {
        if (handled || socket.destroyed) return;
        handled = true;
        const started = performance.now(); let action = 'unknown';
        try {
          const request = JSON.parse(bytes); let data, stopService = false;
          if (['status','start','connect','stop'].includes(request.action)) action = request.action;
          if (request.origin !== undefined) requireOrigin(request.origin);
          if (action === 'status') {
            const status = publicStatus(request.origin);
            data = request.origin === undefined || status.origins.includes(request.origin) ? status : null;
          }
          else if (action === 'start') {
            assertRunning();
            host.allowOrigin(request.origin);
            data = publicStatus(request.origin);
          }
          else if (action === 'connect') {
            assertRunning();
            const parsed = decodeRequest(request.request);
            const browserExtension = request.registerExtension === true && parsed.transport === 'direct' && EXTENSION_ORIGINS.includes(parsed.origin) ? await registerBrowser() : null;
            assertRunning();
            const added = host.allowOrigin(parsed.origin);
            try {
              const pending = host.inspectLink(parsed.url, { requestExpiresAt: parsed.created + DIRECT_REQUEST_TTL_MS });
              data = { ...host.authorize(pending.id), ...publicStatus(parsed.origin) };
            } catch (error) {
              if (added) host.revokeOrigin(parsed.origin);
              throw error;
            }
            if (browserExtension) data.browserExtension = browserExtension;
            if (parsed.provider === 'qwen') data.preparation = host.prepareQwen();
            logger.info('web.authorized', { origin: parsed.origin, instanceId: data.instanceId });
          } else if (action === 'stop') {
            assertRunning();
            const stopped = request.origin === undefined || host.revokeOrigin(request.origin);
            stopService = stopped && (request.origin === undefined || !host.status().origins.length);
            if (stopService) shutdownRequested = true;
            data = { stopped, serviceStopped: stopService };
          }
          else throw Error('不支持的本机操作');
          logger.info('control.request', { action, durationMs: Math.round((performance.now() - started) * 100) / 100, outcome: 'completed' });
          socket.end(JSON.stringify({ ok: true, data }), () => {
            if (stopService) void stop().catch(() => { process.exitCode = 1; });
          });
        } catch (error) {
          logger.warn('control.request', { action, durationMs: Math.round((performance.now() - started) * 100) / 100, outcome: 'rejected', error });
          socket.end(JSON.stringify({ ok: false, error: String(error.message).slice(0, 240), ...(error.code === 'ESHUTDOWN' ? { code: error.code } : {}) }));
        }
      }
    };
    if (windows) server = await listenWindowsControl(directory, onControl);
    else {
      server = net.createServer({ allowHalfOpen: true }, onControl);
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
      ownsControlSocket = true;
      await chmod(socketPath, 0o600);
    }
    ownsControlSocket = true;
    for (const [signal, handler] of signals) process.once(signal, handler);
    return { status: publicStatus, stop };
  } catch (error) { logger.error('service.start_failed', { error }); await stop(); throw error; }
}
export async function ensureService({ origin, directory = sharedDirectory(), port = 17653, requireWorkBuddy = false }) {
  requireOrigin(origin);
  directory = await privateDirectory(directory);
  const check = async () => {
    try {
      const status = await control(directory, { action: 'status' });
      if (status?.controlProtocol !== CONTROL_PROTOCOL || !/^\d+\.\d+\.\d+$/.test(status.version || '')) throw Error('已有连接器的本机控制协议不兼容，请使用匹配的 npm 版本');
      const requestedMode = process.env.KM_AGENT_WORKBUDDY_BASH_MODE;
      if (status.state === 'running' && ['ask', 'trusted'].includes(requestedMode) && status.workBuddyBashMode !== requestedMode) {
        throw Error('已有桥接的 WorkBuddy Bash 模式与本机设置不同，请先关闭该桥接，再以所选模式启动');
      }
      if (requireWorkBuddy && status.state === 'running' && status.workBuddySessionSelection !== true) {
        throw Error('正在运行的连接器不支持 WorkBuddy。请待现有任务结束后升级连接器，再执行本次请求。');
      }
      if (requireWorkBuddy && status.state === 'running' && status.workBuddyWebFetchApproval !== true) {
        throw Error('正在运行的连接器尚不支持 WorkBuddy 网页读取审批。请待现有任务结束后停止旧连接器，再执行网页复制的新连接请求。');
      }
      if (requireWorkBuddy && status.state === 'running' && !status.workBuddyBashMode) {
        throw Error('正在运行的连接器尚不支持 WorkBuddy Bash 模式。请待现有任务结束后停止旧连接器，再重新连接。');
      }
      return status;
    } catch (error) { if (missingService(error)) return null; throw error; }
  };
  const reusable = status => status?.state === 'running' && (requireWorkBuddy ?
    status.workBuddySessionSelection === true : status.version.localeCompare(VERSION, undefined, { numeric: true }) >= 0);
  let release;
  for (let i = 0; i < 100; i++) {
    const existing = await check();
    if (reusable(existing)) return { ...existing, reused: true };
    if (existing?.state !== 'stopping') {
      try { release = await claimService(join(directory, 'startup'), 'shared'); break; }
      catch (error) { if (error.message !== '连接器已经运行或正在启动') throw error; }
    }
    await delay(100);
  }
  if (!release) throw Error('后台启动未获确认，请检查服务日志');
  try {
    const raced = await check(); if (reusable(raced)) return { ...raced, reused: true };
    if (raced) {
      // Upgrade through the shared, user-owned control socket.
      if (raced.state !== 'stopping') await control(directory, { action: 'stop' }).catch(error => { if (!missingService(error) && error.code !== 'ESHUTDOWN') throw error; });
      for (let i = 0; i < 100 && await check(); i++) await delay(100);
      if (await check()) throw Error('旧连接器尚未退出，请稍后重试');
    }
    const entry = fileURLToPath(new URL('../../headless.mjs', import.meta.url));
    const launchLog = createFileLogger({ path: join(directory, 'service.log') });
    launchLog.info('service.launching', { origin, preferredPort: port }); launchLog.close();
    // The child writes structured logs itself. Raw stderr can contain prompts
    // or credentials and must not bypass rotation or the log field allowlist.
    const child = spawn(process.execPath, [entry, 'serve', '--origin', origin, '--directory', directory, '--port', String(port)], { detached: true, windowsHide: true, stdio: 'ignore', cwd: await realpath(fileURLToPath(new URL('../../', import.meta.url))) });
    const failed = error => {
      const log = createFileLogger({ path: join(directory, 'service.log') });
      log.error('service.launch_failed', { error, exitCode: child.exitCode, signal: child.signalCode }); log.close();
    };
    try { await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); }); child.unref(); }
    catch (error) { failed(error); throw error; }
    for (let i = 0; i < (windows ? 450 : 100); i++) {
      await delay(100); const ready = await check(); if (ready) return { ...ready, reused: false };
      if (child.exitCode !== null || child.signalCode !== null) { failed(); throw Error('后台启动失败，请检查服务日志'); }
    }
    throw Error('后台启动未获确认，请检查服务日志；不会重复启动');
  } finally { await release(); }
}
export async function connectService(encoded, { directory = sharedDirectory(), port, registerExtension = false } = {}) {
  const { origin, provider } = decodeRequest(encoded);
  const options = { origin, directory, port, requireWorkBuddy: provider === 'workbuddy' };
  const status = await ensureService(options);
  const request = { action: 'connect', request: encoded, registerExtension };
  try {
    return { ...await control(directory, request), reused: status.reused };
  } catch (error) {
    if (!missingService(error) && error.code !== 'ESHUTDOWN') throw error;
    const ready = await ensureService(options);
    return { ...await control(directory, request), reused: ready.reused };
  }
}
export async function startService({ origin, directory = sharedDirectory(), port }) {
  const status = await ensureService({ origin, directory, port });
  return { ...await control(directory, { action: 'start', origin }), reused: status.reused };
}
export async function openCallback(result) {
  if (windows) return openWebUrl(result.callbackURL);
  const browsers = { chrome: 'com.google.Chrome', edge: 'com.microsoft.edgemac', firefox: 'org.mozilla.firefox', safari: 'com.apple.Safari' };
  await promisify(execFile)('/usr/bin/open', [...(browsers[result.browser] ? ['-b', browsers[result.browser]] : []), result.callbackURL], { timeout: 10000 });
}

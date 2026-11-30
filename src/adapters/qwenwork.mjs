import { createHash } from 'node:crypto';
import { open, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { redactText } from '../tools/display-safety.mjs';
import { createDetailStore, makeToolDetail } from '../tools/tool-details.mjs';
import { publicToolInfo, publicToolResult } from '../tools/tool-public.mjs';
import { qwenPagePrompt, qwenUserText, qwenPageScope, qwenContinuationPrompt, stripQwenAttachmentPrefix } from '../protocol/qwen-page-context.mjs';
import { qwenFileApprovals } from '../protocol/qwen-approvals.mjs';
import { normalizePageContext } from '../protocol/page-context.mjs';
import { buildQwenAttachments, cleanupStagedFiles, searchDirectoryFiles } from './qwenwork-files.mjs';

import { windowsPathAccess } from '../runtime/windows.mjs';

const protocol = 'qwenwork.desktop.v1';
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const requestPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const defaultControlDir = process.platform === 'win32'
  ? process.env.KM_AGENT_QWEN_CONTROL_DIR || join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'QwenWorkCN', 'cli-control')
  : join(homedir(), 'Library', 'Application Support', 'QwenWorkCN', 'cli-control');
const active = new Set(['starting', 'running', 'waiting_for_input']);
const terminalEvents = {
  completed: 'session.execution.succeeded',
  failed: 'session.execution.failed',
  cancelled: 'session.execution.interrupted',
  interrupted: 'session.execution.interrupted'
};
const historyStatus = message => ({ failed: 'failed', cancelled: 'interrupted', interrupted: 'interrupted' }[message?.status] || 'completed');
const text = value => typeof value === 'string' ? redactText(value.slice(0, 16000), false, { complete: true }) : '';
const isSessionId = value => typeof value === 'string' && sessionPattern.test(value);
const sessionKey = value => 'ses_qwen_' + createHash('sha256').update(value).digest('hex').slice(0, 32);
const toolKey = value => 'qw_' + createHash('sha256').update(String(value)).digest('hex').slice(0, 24);

function normalizeToolInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return {};
  if (typeof rawInput.file_path === 'string' && !rawInput.filePath) {
    return { ...rawInput, filePath: rawInput.file_path };
  }
  return rawInput;
}

const QWEN_BASH_TOOL_RE = /^(?:bash|shell|workspace_bash|mcp__.*workspace__?(?:background_)?bash)$/i;
function normalizeToolName(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) return '本地工具';
  if (QWEN_BASH_TOOL_RE.test(trimmed)) return 'bash';
  return trimmed.slice(0, 70);
}

function extractOutputContent(output) {
  if (typeof output === 'string' && output) return [{ type: 'text', text: output }];
  if (!output || typeof output !== 'object') return [];
  if (typeof output.text === 'string' && output.text) return [{ type: 'text', text: output.text }];
  if (typeof output.summary === 'string' && output.summary) return [{ type: 'text', text: output.summary }];
  if (typeof output.stdout === 'string' && output.stdout) return [{ type: 'text', text: output.stdout }];
  try {
    const serialized = JSON.stringify(output, null, 2);
    return serialized && serialized !== '{}' ? [{ type: 'text', text: serialized }] : [];
  } catch {
    return [];
  }
}

function sessionWorkspaceDir(session) {
  if (Array.isArray(session?.working_directories)) {
    const first = session.working_directories.find(dir => typeof dir === 'string' && dir.trim());
    if (first) return first;
  }
  if (typeof session?.workspace === 'string' && session.workspace.trim()) return session.workspace;
  return '';
}

async function readPrivateFile(path) {
  if (process.platform === 'win32') {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) throw Error('千问办公本机连接文件无效');
    await windowsPathAccess(path);
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077)) || info.size > 4096) {
      throw Error('千问办公本机连接文件权限无效');
    }
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

export async function connectQwenDesktop(directory = defaultControlDir) {
  const { protocol: version, port, instance_id: instance } = JSON.parse(await readPrivateFile(join(directory, 'endpoint.json')));
  if (version !== protocol || !Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-f0-9]{32}$/.test(instance)) {
    throw Error('千问办公本机接口不兼容');
  }
  const token = (await readPrivateFile(join(directory, instance, 'token'))).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('千问办公本机连接凭据无效');
  return {
    instance,
    async call(method, params = {}, { signal, timeout = 4000 } = {}) {
      const deadline = AbortSignal.timeout(timeout);
      const response = await fetch('http://127.0.0.1:' + port + '/v1/control', {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ schema_version: 'qwenwork.desktop-request.v1', method, params })
      });
      if (response.headers.get('X-Qwenwork-Instance') !== instance) {
        await response.body?.cancel();
        throw Error('千问办公本机实例已变化');
      }
      const result = await response.json();
      if (!response.ok || result.ok !== true) {
        throw Object.assign(Error('千问办公本机请求失败'), { code: result.error?.code });
      }
      return result.data;
    }
  };
}

function historyMessages(history) {
  return history.messages.flatMap(message => {
    if (!['assistant', 'user'].includes(message.role) || !sessionPattern.test(message.id || '')) return [];
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const nativeText = parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
    const body = text(message.role === 'user' ? qwenUserText(nativeText) : nativeText);
    const files = message.role === 'user'
      ? parts.flatMap(part => {
        if (part?.type === 'data-image' && part.data) {
          return [{ name: String(part.data.filename || '图片').slice(0, 180), mime: String(part.data.mediaType || 'image/png').slice(0, 70) }];
        }
        if (part?.type === 'data-file' && part.data) {
          return [{ name: String(part.data.filename || '附件').slice(0, 180), mime: String(part.data.mediaType || 'application/octet-stream').slice(0, 70) }];
        }
        return [];
      }).slice(0, 5)
      : [];
    return (body || files.length)
      ? [{ id: message.id, role: message.role, text: body, ...(files.length ? { files } : {}), status: message.metadata?.status }]
      : [];
  });
}

export function createQwenWorkAdapter({ sessionId: fixedSessionId, controlDir = defaultControlDir } = {}) {
  if (fixedSessionId !== undefined && !isSessionId(fixedSessionId)) throw Error('千问办公会话 ID 无效');
  const fixedKey = fixedSessionId && sessionKey(fixedSessionId);
  const descriptor = { id: 'qwen', status: 'native' };
  const watchers = new Set();
  const pageContexts = new Map();
  const detailStore = createDetailStore();
  const sessionActivities = new Map();
  const sessionTools = new Map();
  let canSubmit = false, canRespond = false, listed = new Map();
  function normalizeQwenTitle(raw) {
    const clean = text(raw).replace(/\s+/g, ' ').trim();
    if (!clean || clean.toLowerCase() === 'new chat' || /^【绫通(?:页面协作上下文|用户原文)/.test(clean)) return '';
    return clean.slice(0, 100);
  }
  function describe(session) {
    const updatedRaw = session.updated_at ?? session.updatedAt ?? session.created_at ?? session.createdAt;
    const updatedAt = typeof updatedRaw === 'number' && Number.isFinite(updatedRaw)
      ? Math.trunc(updatedRaw)
      : typeof updatedRaw === 'string' && updatedRaw
        ? (Date.parse(updatedRaw) || 0)
        : 0;
    const workspaceDir = sessionWorkspaceDir(session);
    const projectName = typeof session.project_name === 'string' && session.project_name.trim()
      ? text(session.project_name).slice(0, 80)
      : workspaceDir ? basename(workspaceDir).slice(0, 80) : '';
    return {
      id: sessionKey(session.session_id),
      provider: descriptor.id,
      title: normalizeQwenTitle(session.title) || '千问办公会话',
      ...(projectName ? { projectName } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  function activitiesFor(target) {
    let map = sessionActivities.get(target);
    if (!map) {
      map = new Map();
      sessionActivities.set(target, map);
    }
    return map;
  }
  function toolsFor(target) {
    let map = sessionTools.get(target);
    if (!map) {
      map = new Map();
      sessionTools.set(target, map);
    }
    return map;
  }
  function recordToolEvent(target, turnId, itemEvent, emit) {
    if (!itemEvent || typeof itemEvent !== 'object') return;
    const type = itemEvent.type;
    if (!['tool.started', 'tool.updated', 'tool.completed', 'tool.failed', 'tool.cancelled'].includes(type)) return;
    const call = itemEvent.call;
    const rawId = typeof call?.id === 'string' && call.id ? call.id : typeof itemEvent.callId === 'string' && itemEvent.callId ? itemEvent.callId : '';
    if (!rawId) return;
    const key = toolKey(rawId);
    const map = toolsFor(target);
    let state = map.get(rawId);
    const rawName = (typeof call?.name === 'string' && call.name.trim()) || state?.rawName || state?.name || '本地工具';
    if (rawName.toLowerCase() === 'thinking') {
      const ordinal = state?.thinkingOrdinal ?? map.size;
      if (!state) {
        state = { id: key, rawName, name: 'thinking', thinkingOrdinal: ordinal, status: 'running', messageId: turnId || '', startedAt: Date.now() };
        map.set(rawId, state);
      }
      const actMap = activitiesFor(target);
      const finished = ['tool.completed', 'tool.failed', 'tool.cancelled'].includes(type);
      actMap.set('thinking:' + (state.messageId || key) + ':' + ordinal, {
        id: 'thinking:' + (state.messageId || key) + ':' + ordinal,
        messageId: state.messageId,
        kind: 'thinking',
        label: '思考',
        status: finished ? 'completed' : 'running',
        historical: false,
        startedAt: state.startedAt,
      });
      if (emit) {
        if (!finished && !state.startedEmitted) {
          state.startedEmitted = true;
          emit('session.reasoning.started', { assistantMessageID: state.messageId || key, ordinal });
        } else if (finished && !state.terminalEmitted) {
          state.terminalEmitted = true;
          emit('session.reasoning.ended', { assistantMessageID: state.messageId || key, ordinal });
        }
      }
      return;
    }
    const name = normalizeToolName(rawName);
    const incomingInput = call?.input && typeof call.input === 'object' && !Array.isArray(call.input) && Object.keys(call.input).length
      ? call.input : undefined;
    const firstSeen = !state;
    if (!state) {
      state = {
        id: key,
        rawName,
        name,
        rawInput: incomingInput,
        content: [],
        status: 'running',
        calledEmitted: false,
        terminalEmitted: false,
        messageId: turnId || '',
        startedAt: Date.now(),
      };
      map.set(rawId, state);
      while (map.size > 120) map.delete(map.keys().next().value);
    } else {
      state.rawName = rawName;
      state.name = name;
      if (incomingInput) state.rawInput = incomingInput;
      if (turnId && !state.messageId) state.messageId = turnId;
    }

    let errorText = '';
    if (type === 'tool.completed') {
      state.status = 'completed';
      const content = extractOutputContent(itemEvent.output);
      if (content.length) state.content = content;
    } else if (type === 'tool.failed' || type === 'tool.cancelled') {
      state.status = 'failed';
      errorText = typeof itemEvent.error?.message === 'string' && itemEvent.error.message
        ? itemEvent.error.message
        : type === 'tool.cancelled' ? '已取消' : '工具执行失败';
    } else {
      state.status = 'running';
    }

    const normalizedInput = normalizeToolInput(state.rawInput);
    const hasInput = !!(state.rawInput && Object.keys(state.rawInput).length);
    const info = hasInput ? publicToolInfo(state.name, normalizedInput) : { summary: '', detail: '' };
    const resultInfo = state.status === 'completed'
      ? publicToolResult(state.name)
      : state.status === 'failed'
        ? publicToolResult(state.name, { error: errorText })
        : {};

    const detail = makeToolDetail({
      toolId: key,
      name: state.name,
      input: hasInput ? normalizedInput : undefined,
      content: state.content,
      error: state.status === 'failed' ? errorText : undefined,
      status: state.status,
      previous: detailStore.get(target, key),
    });
    detailStore.put(target, key, detail);

    const kind = state.name.toLowerCase() === 'skill' ? 'skill' : 'tool';
    const actMap = activitiesFor(target);
    actMap.set('tool:' + key, {
      id: 'tool:' + key,
      messageId: state.messageId,
      kind,
      toolName: state.name,
      label: '调用 ' + state.name,
      status: state.status,
      summary: info.summary || '',
      detail: resultInfo.detail || info.detail || '',
      errorSummary: resultInfo.errorSummary || '',
      hasDetails: true,
      historical: false,
      startedAt: state.startedAt,
    });
    while (actMap.size > 70) actMap.delete(actMap.keys().next().value);

    if (!emit) return;
    if (firstSeen) {
      emit('session.tool.input.started', { id: key, name: state.name, assistantMessageID: state.messageId });
    }
    if (hasInput && !state.calledEmitted) {
      state.calledEmitted = true;
      emit('session.tool.called', {
        id: key,
        assistantMessageID: state.messageId,
        publicTool: { ...info, hasDetails: true },
        ...(kind === 'skill' && typeof normalizedInput.name === 'string' ? { publicSkill: normalizedInput.name } : {}),
      });
    }
    if ((state.status === 'completed' || state.status === 'failed') && !state.terminalEmitted) {
      state.terminalEmitted = true;
      emit(state.status === 'completed' ? 'session.tool.success' : 'session.tool.failed', {
        id: key,
        publicResult: { ...resultInfo, hasDetails: true },
      });
    }
  }
  function lookupSession(target) {
    return fixedSessionId ? (target === fixedKey ? fixedSessionId : undefined)
      : listed.get(target) || [...watchers].find(watcher => watcher.id === target)?.sessionId;
  }
  async function requireSession(target, client) {
    let sessionId = lookupSession(target);
    if (!sessionId && !fixedSessionId && /^ses_qwen_[a-f0-9]{32}$/.test(target)) {
      await readSessionList(client);
      sessionId = lookupSession(target);
    }
    if (!sessionId) throw Error('该千问办公会话不在当前来源范围内');
    return sessionId;
  }
  async function readSessionList(client) {
    const { sessions } = await client.call('session.list', { limit: 100, offset: 0 });
    if (!Array.isArray(sessions)) throw Error('千问办公会话列表无效');
    const available = sessions.slice(0, 100).filter(session => isSessionId(session?.session_id));
    listed = new Map(available.map(session => [sessionKey(session.session_id), session.session_id]));
    return available.map(describe);
  }
  async function health() {
    try {
      const client = await connectQwenDesktop(controlDir);
      const status = await client.call('desktop.status');
      const ready = status.protocol === protocol && status.authenticated === true &&
        status.features?.session_history === true && status.features?.task_events === true;
      canSubmit = ready && status.features?.task_execution === true;
      canRespond = ready && status.features?.single_action_response === true;
      return { ready, version: status.app?.version, message: ready ? '千问办公桌面会话同步' : '千问办公尚未登录或接口不可用' };
    } catch {
      canSubmit = false; canRespond = false;
      return { ready: false, message: '请启动千问办公并开启桌面本机控制接口' };
    }
  }
  async function bindSession(target) {
    const client = await connectQwenDesktop(controlDir);
    const sessionId = await requireSession(target, client);
    const { session } = await client.call('session.get', { session_id: sessionId });
    if (session?.session_id !== sessionId) throw Error('千问办公会话未找到');
    return describe(session);
  }
  async function createSharedSession(_parent, { assertCurrent = () => {} } = {}) {
    if (fixedSessionId || !canSubmit) throw Error('当前千问办公来源不支持新建可输入会话');
    const client = await connectQwenDesktop(controlDir);
    assertCurrent();
    // Leave title unset on create so QwenWork's native preserve-existing titleGuard
    // enables automatic title generation on the first turn.
    const created = await client.call('session.create', { workspace_mode: 'general' });
    const id = created.session?.session_id ?? created.session_id;
    if (!isSessionId(id)) throw Error('千问办公未返回新会话标识');
    const session = describe({ session_id: id, title: created.session?.title || '', updated_at: Date.now() });
    listed.set(session.id, id);
    return session;
  }
  async function readState(client, sessionId) {
    const params = { session_id: sessionId };
    const [history, current] = await Promise.all([
      client.call('session.history', { ...params, limit: 40 }), client.call('session.get', params)
    ]);
    if (current.session?.session_id !== sessionId || !Array.isArray(history.messages)) throw Error('千问办公会话范围已变化');
    return { messages: historyMessages(history), task: current.task, session: current.session };
  }
  async function readShared(target) {
    const client = await connectQwenDesktop(controlDir);
    const sessionId = await requireSession(target, client);
    const { messages, task } = await readState(client, sessionId);
    const lastReply = messages.findLast(message => message.role === 'assistant');
    const status = active.has(task?.status) ? 'running' : lastReply ? historyStatus(lastReply) : 'idle';
    const activities = [...(sessionActivities.get(target)?.values() || [])];
    return { messages, activities, status, approvals: approvalsFor(client, target, sessionId, task).map(item => item.approval) };
  }
  async function readToolDetail(target, toolId) {
    return detailStore.get(target, toolId);
  }
  async function searchWorkspaceFiles(target, query = '') {
    const client = await connectQwenDesktop(controlDir);
    const sessionId = await requireSession(target, client);
    const state = await client.call('session.get', { session_id: sessionId });
    if (state.session?.session_id !== sessionId) throw Error('千问办公会话范围已变化');
    const workspace = sessionWorkspaceDir(state.session);
    if (!workspace) return [];
    return searchDirectoryFiles(workspace, query);
  }
  async function interruptShared(target) {
    const client = await connectQwenDesktop(controlDir);
    const sessionId = await requireSession(target, client);
    const watcher = [...watchers].find(item => item.id === target && item.instance === client.instance);
    let taskId = watcher?.currentTaskId;
    if (!taskId) {
      const state = await client.call('session.get', { session_id: sessionId });
      if (state.session?.session_id !== sessionId) throw Error('千问办公会话范围已变化');
      if (state.task && active.has(state.task.status)) taskId = state.task.task_id;
    }
    if (!taskId) return { interrupted: false };
    try {
      const result = await client.call('task.cancel', { task_id: taskId }, { timeout: 10000 });
      return { interrupted: result?.cancelled === true || ['cancelled', 'interrupted'].includes(result?.status) };
    } catch (error) {
      if (['TASK_NOT_RUNNING', 'TASK_NOT_FOUND'].includes(error.code)) return { interrupted: false };
      throw error;
    }
  }
  function approvalsFor(client, target, sessionId, task) {
    return canRespond ? qwenFileApprovals(client.instance, target, sessionId, task) : [];
  }
  async function listApprovals(target) {
    const client = await connectQwenDesktop(controlDir);
    const sessionId = await requireSession(target, client);
    const state = await client.call('session.get', { session_id: sessionId });
    if (state.session?.session_id !== sessionId) throw Error('千问办公会话范围已变化');
    return approvalsFor(client, target, sessionId, state.task).map(item => item.approval);
  }
  async function respondApproval(target, approvalId, decision, { signal, assertCurrent } = {}) {
    const notSubmitted = () => Object.assign(Error('千问审批已变化或无法核验，请在原客户端确认'), { code: 'APPROVAL_NOT_SUBMITTED' });
    let client, match;
    try {
      if (!canRespond || !['accept', 'decline'].includes(decision)) throw Error();
      assertCurrent?.(); if (signal?.aborted) throw Error();
      client = await connectQwenDesktop(controlDir);
      const watcher = [...watchers].find(item => item.id === target && item.instance === client.instance);
      if (!watcher) throw Error();
      const state = await client.call('session.get', { session_id: watcher.sessionId }, { signal });
      if (state.session?.session_id !== watcher.sessionId) throw Error();
      match = approvalsFor(client, target, watcher.sessionId, state.task).find(item => item.approval.id === approvalId);
      if (!match) throw Error();
      assertCurrent?.(); if (signal?.aborted || !watchers.has(watcher)) throw Error();
    } catch { throw notSubmitted(); }
    // One explicit native decision, never updatedPermissions or a permanent rule.
    // After dispatch an uncertain result must not be retried automatically.
    const result = await client.call('action.respond', { task_id: match.taskId, action_id: match.actionId,
      decision: decision === 'accept' ? 'approve' : 'deny' }, { signal }).catch(error => {
      if (error.code === 'ACTION_EXPIRED') throw notSubmitted();
      throw error;
    });
    if (result?.resolved !== true || result.task_id !== match.taskId || result.action_id !== match.actionId) {
      throw Error('千问审批答复未获确认，请在原客户端核对');
    }
    return { status: 'resolved' };
  }
  async function readTaskEvents(client, task) {
    try {
      return await client.call('task.events', { task_id: task.taskId, after: task.cursor, limit: 100 });
    } catch (error) {
      if (error.code !== 'EVENT_CURSOR_EXPIRED') throw error;
      return client.call('task.get', { task_id: task.taskId });
    }
  }
  async function sendShared(target, prompt, { requestId, signal, assertCurrent, uploads = [], references = [], pageContext } = {}) {
    const notSubmitted = reason => Object.assign(Error('千问办公尚未收到消息'), { code: 'NOT_SUBMITTED', reason });
    let page;
    try { page = normalizePageContext(pageContext); }
    catch { throw notSubmitted('invalid_page_context'); }
    // Plain chat still cannot preserve outer whitespace through this native API.
    // The page envelope preserves every original character inside its delimiters.
    if (!page && typeof prompt === 'string' && prompt !== prompt.trim()) throw notSubmitted('native_prompt_whitespace');
    if (!canSubmit || !requestPattern.test(requestId || '') || typeof prompt !== 'string' ||
        !prompt.trim() || prompt.length > 4000 || !Array.isArray(uploads) || !Array.isArray(references)) {
      throw notSubmitted();
    }
    let client, sessionId;
    try {
      client = await connectQwenDesktop(controlDir);
      const watcher = [...watchers].find(watcher => watcher.id === target && watcher.instance === client.instance);
      sessionId = watcher?.sessionId;
      assertCurrent?.();
      if (signal?.aborted || !sessionId) throw Error();
    } catch {
      throw notSubmitted();
    }
    const scope = page && qwenPageScope(page);
    const signature = JSON.stringify([prompt, page, uploads, references]);
    const previous = pageContexts.get(target);
    let reuse = false;
    let nativePrompt = qwenPagePrompt(prompt, page);
    if (previous?.instance === client.instance && previous.lastRequestId === requestId) {
      if (previous.signature !== signature) throw notSubmitted('request_changed');
      nativePrompt = previous.lastPrompt;
      reuse = true;
    } else if (page && previous?.instance === client.instance && previous.scope === scope) {
      // Confirm both the last web turn and its context anchor still exist in
      // native history. Foreign/native messages, reset/truncation or reconnect
      // all invalidate reuse. Never infer continuity from the browser alone.
      let history;
      try { history = await client.call('session.history', { session_id: sessionId, limit: 40 }, { signal }); }
      catch { pageContexts.delete(target); throw notSubmitted('context_check_failed'); }
      const users = history?.messages?.filter(message => message.role === 'user');
      const content = message => stripQwenAttachmentPrefix(message?.parts?.filter(part => part.type === 'text').map(part => part.text).join('\n'));
      const last = users?.at(-1);
      reuse = last?.id === previous.lastRequestId && content(last) === previous.lastPrompt &&
        users.some(message => message.id === previous.anchorRequestId && content(message) === previous.anchorPrompt);
      if (reuse) nativePrompt = qwenContinuationPrompt(prompt);
    }
    let attachments = [], stagedPaths = [], fileSummary = [];
    if (uploads.length || references.length) {
      let workspace = '';
      if (references.length) {
        try {
          const state = await client.call('session.get', { session_id: sessionId }, { signal });
          if (state.session?.session_id !== sessionId) throw Error();
          workspace = sessionWorkspaceDir(state.session);
        } catch {
          throw notSubmitted('workspace_read_failed');
        }
      }
      try {
        const built = await buildQwenAttachments({ uploads, references, workspace });
        attachments = built.attachments;
        stagedPaths = built.stagedPaths;
        fileSummary = built.fileSummary;
      } catch {
        throw notSubmitted('invalid_attachments');
      }
    }
    try { assertCurrent?.(); if (signal?.aborted) throw Error(); }
    catch {
      await cleanupStagedFiles(stagedPaths);
      throw notSubmitted();
    }
    const submitParams = {
      session_id: sessionId,
      prompt: nativePrompt,
      request_id: requestId,
      ...(attachments.length ? { attachments } : {}),
    };
    const task = await client.call('task.submit', submitParams, { signal, timeout: 15500 })
      .catch(async error => {
        pageContexts.delete(target);
        if (error.code === 'SESSION_BUSY') { await cleanupStagedFiles(stagedPaths); throw notSubmitted('busy'); }
        if (['DESKTOP_AUTH_REQUIRED', 'SESSION_NOT_FOUND', 'INVALID_INPUT'].includes(error.code)) {
          await cleanupStagedFiles(stagedPaths);
          throw notSubmitted();
        }
        throw error;
      });
    if (task?.task_id !== requestId || task.session_id !== sessionId) {
      pageContexts.delete(target);
      throw Error('千问办公提交结果待核对');
    }
    if (page) pageContexts.set(target, { instance: client.instance, scope, signature,
      anchorRequestId: reuse ? previous.anchorRequestId : requestId,
      anchorPrompt: reuse ? previous.anchorPrompt : nativePrompt,
      lastRequestId: requestId, lastPrompt: nativePrompt });
    else pageContexts.delete(target);
    for (const watcher of watchers) {
      if (watcher.id === target && watcher.instance === client.instance) {
        watcher.observeSubmission(task);
        watcher.observePromptTitle(prompt);
      }
    }
    return {
      id: requestId,
      payload: { text: prompt, ...(fileSummary.length ? { files: fileSummary } : {}) },
      accepted: true,
      delivery: 'accepted',
      nativeEcho: true,
      nativeTurnId: task.turn_id,
    };
  }
  function watch(target, listener, onState = () => {}) {
    const sessionId = lookupSession(target);
    if (!sessionId) throw Error('该千问办公会话不在当前来源范围内');
    const params = { session_id: sessionId };
    let closed = false, timer, current, revision = 0, nextHistoryRead = 0;
    let instance, submitted, knownTitle = '', titleFromNative = false;
    const known = new Map();
    let pendingApprovals = new Map();
    function projectTitle(rawSession) {
      const next = normalizeQwenTitle(rawSession?.title);
      if (!next) return;
      titleFromNative = true;
      if (next === knownTitle) return;
      knownTitle = next;
      emit('session.title.updated', { title: next });
    }
    function projectApprovals(client, task) {
      const next = new Map(approvalsFor(client, target, sessionId, task).map(item => [item.approval.id, item.approval]));
      for (const id of pendingApprovals.keys()) if (!next.has(id)) emit('session.approval.resolved', { id });
      for (const [id, approval] of next) if (!pendingApprovals.has(id)) emit('session.approval.created', { approval });
      pendingApprovals = next;
    }
    const emit = (type, data = {}) => {
      if (!closed) listener({ id: 'qwen:' + target + ':' + watcherEpoch + ':' + (++revision), type, data: { sessionID: target, ...data } });
    };
    const watcherEpoch = ++watchSequence;
    function projectMessage(message, { promote = false } = {}) {
      const sig = JSON.stringify([message.text, message.files || []]);
      const previous = known.get(message.id);
      if (previous === sig && !promote) return false;
      known.set(message.id, sig);
      if (message.role === 'user') {
        emit('session.inbox.enqueued', { inboxID: message.id, item: { type: 'user', payload: { text: message.text, ...(message.files?.length ? { files: message.files } : {}) } } });
      } else {
        // Replace from the native cumulative answer. This also repairs missed
        // pages and lets redaction inspect text across delta boundaries.
        emit('session.text.updated', { assistantMessageID: message.id, ordinal: 0, text: message.text, ...(promote ? { promote: true } : {}) });
      }
      return true;
    }
    const ready = (async () => {
      const client = await connectQwenDesktop(controlDir);
      const initial = await readState(client, sessionId);
      instance = client.instance;
      const initialTitle = normalizeQwenTitle(initial.session?.title);
      if (initialTitle) {
        knownTitle = initialTitle;
        titleFromNative = true;
      }
      projectApprovals(client, initial.task);
      for (const message of initial.messages) known.set(message.id, JSON.stringify([message.text, message.files || []]));
      schedule(client);
    })();
    function schedule(client, delay = 200) {
      if (!closed) timer = setTimeout(() => void poll(client), delay).unref();
    }
    async function poll(client) {
      try {
        const loadHistory = Date.now() >= nextHistoryRead;
        // A known task can be read alongside session validation. Publish its
        // events only after the session and task IDs have both been checked.
        const [snapshot, state, knownTaskEvents] = await Promise.all([
          loadHistory ? client.call('session.history', { ...params, limit: 12 }) : null,
          client.call('session.get', params),
          current ? readTaskEvents(client, current) : null
        ]);
        if (closed) return;
        const { session, task } = state;
        let approvalTask = task;
        if (session?.session_id !== sessionId) throw Error('千问办公会话范围已变化');
        projectTitle(session);
        const next = task && active.has(task.status) ? task : submitted;
        if (!current && next) {
          if (next.session_id !== sessionId || !sessionPattern.test(next.task_id || '')) throw Error('千问办公任务不匹配');
          current = { taskId: next.task_id, turnId: next.turn_id, cursor: 0, answer: '', hadToolsSinceText: false };
          emit('session.execution.started');
        }
        if (submitted?.task_id === current?.taskId) submitted = undefined;
        if (snapshot) {
          nextHistoryRead = Date.now() + 700;
          let latestReply;
          for (const message of historyMessages(snapshot)) {
            if (message.role === 'assistant' && message.id === current?.turnId) continue;
            if (projectMessage(message) && message.role === 'assistant') latestReply = message;
          }
          if (!current && latestReply) {
            emit(terminalEvents[latestReply.status] || terminalEvents.completed);
          }
        }
        if (current) {
          const events = knownTaskEvents ?? await readTaskEvents(client, current);
          if (closed) return;
          if (events.session_id !== sessionId || events.task_id !== current.taskId) throw Error('千问办公任务不匹配');
          current.turnId = events.events?.find(item => item.event.type === 'turn.started')?.event.assistantMessageId ??
            current.turnId ?? events.turn_id;
          for (const entry of events.events || []) {
            if (entry?.event?.type?.startsWith('tool.')) current.hadToolsSinceText = true;
            recordToolEvent(target, current.turnId, entry?.event, emit);
          }
          current.cursor = events.next_cursor ?? events.last_sequence;
          const answer = text(events.answer);
          if (answer && answer !== current.answer && sessionPattern.test(current.turnId || '')) {
            const promote = current.hadToolsSinceText && Boolean(current.answer);
            current.answer = answer;
            current.hadToolsSinceText = false;
            projectMessage({ id: current.turnId, role: 'assistant', text: answer }, { promote });
          }
          if (events.terminal) {
            if (current.answer && current.hadToolsSinceText && sessionPattern.test(current.turnId || '')) {
              current.hadToolsSinceText = false;
              projectMessage({ id: current.turnId, role: 'assistant', text: current.answer }, { promote: true });
            }
            if (approvalTask?.task_id === events.task_id) approvalTask = null;
            emit(terminalEvents[events.status] || 'session.execution.failed');
            current = null;
          }
        }
        projectApprovals(client, approvalTask);
        while (known.size > 100) known.delete(known.keys().next().value);
        schedule(client, current ? 200 : 500);
      } catch {
        if (!closed) {
          watcher.close();
          onState('disconnected');
        }
      }
    }
    const watcher = {
      id: target, sessionId, ready,
      get instance() { return instance; },
      get currentTaskId() { return current?.taskId || submitted?.task_id || ''; },
      observeSubmission(task) { if (task.task_id !== current?.taskId) submitted = task; },
      observePromptTitle(rawPrompt) {
        if (titleFromNative || knownTitle) return;
        const next = normalizeQwenTitle(rawPrompt);
        if (!next) return;
        knownTitle = next;
        emit('session.title.updated', { title: next });
      },
      close() {
        closed = true; clearTimeout(timer); watchers.delete(watcher);
        if (![...watchers].some(item => item.id === target)) pageContexts.delete(target);
      }
    };
    watchers.add(watcher);
    return watcher;
  }
  let watchSequence = 0;
  return {
    descriptor, health, bindSession, createSharedSession, readShared, readToolDetail, searchWorkspaceFiles, interruptShared, watch, sendShared, listApprovals, respondApproval,
    capabilities: {
      get submitPrompt() { return canSubmit; },
      get newSession() { return !fixedSessionId && canSubmit; },
      get nativeApprovals() { return canRespond; },
      get attachments() { return canSubmit; },
      get cancelRun() { return canSubmit; },
      workspaceFiles: true,
      toolDetailFetch: true,
      pageContext: true,
      publishUI: false, uiCommands: false, uiReceipts: false
    },
    async listSessions() {
      return fixedSessionId ? [await bindSession(fixedKey)] : readSessionList(await connectQwenDesktop(controlDir));
    },
    close() { for (const watcher of watchers) watcher.close(); }
  };
}

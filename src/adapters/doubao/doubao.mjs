import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { codexPageContext, normalizePageContext } from '../../protocol/page-context.mjs';
import { publicApproval } from '../../session/shared-state.mjs';
import { redactText } from '../../tools/display-safety.mjs';
import { FILE_LIMITS, normalizeUploads, readWorkspaceReference, workspacePath } from '../../tools/prompt-files.mjs';
import { createDetailStore, detailPolicy, makeToolDetail } from '../../tools/tool-details.mjs';
import { publicToolInfo, publicToolResult } from '../../tools/tool-public.mjs';
import { createDoubaoServiceManager } from '../../runtime/doubao-service.mjs';
import { createDoubaoAcpClient } from './acp-client.mjs';

const PAGE_FALLBACK_START = '【豆包工作页面协作上下文 v1】\n';
const PAGE_FALLBACK_BODY = '\n【用户原文开始】\n';
const PAGE_FALLBACK_END = '\n【用户原文结束】';
const ATTACHMENT_HEADER_START = '【本地上传附件】\n';
const ATTACHMENT_HEADER_END = '\n请直接通过本机工具读取上述附件路径内容来回答以下用户问题。\n【附件说明结束】\n';
const MAX_MEDIA_CACHE = 48;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const MAX_STAGED_UPLOAD_DIRS = 40;
const MAX_STAGED_UPLOAD_AGE_MS = 24 * 60 * 60 * 1000;

const digest = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
export const doubaoSessionKey = rawId => 'ses_db_' + digest(rawId);
const toolKey = id => 'db_' + digest(id).slice(0, 24);
const safeId = (prefix, raw) => prefix + '_' + digest(raw).slice(0, 24);

function cleanTitle(value) {
  return redactText(String(value ?? ''), false, { complete: true }).replace(/\s+/g, ' ').trim().slice(0, 100);
}

function projectNameFromDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return '';
  return basename(dir.replace(/[\\/]+$/, '')) || '';
}

function defaultUploadRoot() {
  return join(homedir(), '.kuaimai-agent', 'code', 'doubao-uploads');
}

function safeStageName(name) {
  const cleaned = basename(String(name || 'attachment')).replace(/[^\w.\-\u4e00-\u9fff]+/g, '_').slice(0, 100);
  return cleaned || 'attachment';
}

function detectImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return '';
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  return '';
}

function parseDataUrl(uri) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(uri || ''));
  if (!match) return null;
  return { mime: match[1].toLowerCase(), base64: match[2] };
}

function attachmentKindLabel(ext, mime = '') {
  if (mime.startsWith('image/')) return '图片';
  if (ext === '.xlsx' || ext === '.xls') return 'Excel 表格';
  if (ext === '.docx') return 'Word 文档';
  if (ext === '.pdf') return 'PDF 文档';
  if (ext === '.csv') return 'CSV 表格';
  return '本地文件';
}

export function wrapDoubaoPageContext(prompt, page) {
  const instructionValue = codexPageContext(page)['kuaimai.current-page'].value;
  return PAGE_FALLBACK_START + instructionValue + PAGE_FALLBACK_BODY + prompt + PAGE_FALLBACK_END;
}

export function stripDoubaoPageContext(text) {
  if (typeof text !== 'string' || !text.startsWith(PAGE_FALLBACK_START) || !text.endsWith(PAGE_FALLBACK_END)) return text;
  const bodyIdx = text.indexOf(PAGE_FALLBACK_BODY, PAGE_FALLBACK_START.length);
  if (bodyIdx === -1) return text;
  return text.slice(bodyIdx + PAGE_FALLBACK_BODY.length, -PAGE_FALLBACK_END.length);
}

export function stripDoubaoAttachmentHeader(text) {
  if (typeof text !== 'string' || !text.startsWith(ATTACHMENT_HEADER_START)) return text;
  const endIndex = text.indexOf(ATTACHMENT_HEADER_END, ATTACHMENT_HEADER_START.length);
  if (endIndex === -1) return text;
  return text.slice(endIndex + ATTACHMENT_HEADER_END.length);
}

export function cleanDoubaoUserText(text) {
  return stripDoubaoAttachmentHeader(stripDoubaoPageContext(String(text || ''))).trim();
}

function buildStagedAttachmentHeader(stagedItems) {
  if (!stagedItems.length) return '';
  const lines = stagedItems.map(item => `- ${item.name}（${item.label}）：${item.path}`);
  return ATTACHMENT_HEADER_START + lines.join('\n') + ATTACHMENT_HEADER_END;
}

function extractToolText(update) {
  const parts = [];
  if (Array.isArray(update?.content)) {
    for (const part of update.content) {
      if (part?.type === 'content' && part.content?.type === 'text' && typeof part.content.text === 'string') {
        parts.push(part.content.text);
      } else if (part?.type === 'text' && typeof part.text === 'string') {
        parts.push(part.text);
      }
    }
  }
  if (!parts.length && typeof update?.rawOutput === 'string' && update.rawOutput) {
    parts.push(update.rawOutput);
  } else if (!parts.length && update?.rawOutput && typeof update.rawOutput === 'object') {
    try {
      const serialized = JSON.stringify(update.rawOutput);
      if (serialized && serialized.length <= 24000) parts.push(serialized);
    } catch {}
  }
  return parts.join('\n').trim();
}

function normalizeToolInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return {};
  if (typeof rawInput.file_path === 'string' && !rawInput.filePath) {
    return { ...rawInput, filePath: rawInput.file_path };
  }
  return rawInput;
}

function approvalFromPermission(params, publicSessionId) {
  const toolCall = params?.toolCall || {};
  const rawOptions = Array.isArray(params?.options) ? params.options : [];
  const allowOption = rawOptions.find(o => o?.kind === 'allow_once' || /allow/i.test(String(o?.optionId || '')));
  const rejectOption = rawOptions.find(o => o?.kind === 'reject_once' || /reject|deny/i.test(String(o?.optionId || '')));
  const decisions = [];
  if (allowOption) decisions.push('accept');
  if (rejectOption) decisions.push('decline');
  decisions.push('cancel');
  const titleText = String(toolCall.title || '').trim();
  const kindRaw = String(toolCall.kind || '').toLowerCase();
  const isFileChange = ['edit', 'write', 'delete', 'patch'].includes(kindRaw) || /write|edit|patch/i.test(titleText);
  const rawInput = normalizeToolInput(toolCall.rawInput);
  const command = typeof rawInput.command === 'string' ? rawInput.command : '';
  const targetPath = typeof rawInput.filePath === 'string' ? rawInput.filePath : (toolCall.locations?.[0]?.path || '');
  const id = safeId('db_perm', `${toolCall.toolCallId || randomUUID()}:${randomUUID()}`);
  const approval = publicApproval({
    id,
    sessionId: publicSessionId,
    turnId: 'db_turn',
    itemId: toolKey(toolCall.toolCallId || id),
    kind: isFileChange ? 'fileChange' : 'command',
    title: titleText ? `豆包工作请求权限：${titleText}` : '豆包工作权限审批',
    description: command
      ? `命令：${command}`
      : targetPath
        ? `目标：${targetPath}`
        : '允许后仅对本次操作生效。',
    command,
    cwd: typeof rawInput.cwd === 'string' ? rawInput.cwd : '',
    decisions,
  }, publicSessionId);
  return {
    approval,
    allowOptionId: allowOption?.optionId || null,
    rejectOptionId: rejectOption?.optionId || null,
  };
}

function emptySessionState(publicId, rawId, { title = '', cwd = '', updatedAt = 0 } = {}) {
  return {
    publicId,
    rawId,
    title: cleanTitle(title) || '豆包工作会话',
    cwd,
    updatedAt,
    status: 'idle',
    model: null,
    loaded: false,
    messages: new Map(),
    tools: new Map(),
    activities: new Map(),
    timeline: [],
    turnOrdinal: 0,
    activeAssistantId: null,
    activeTextOrdinal: 0,
    activeReasoningOrdinal: null,
    activeTurnActive: false,
    eventSeq: 0,
  };
}

export function createDoubaoAdapter({
  directory = homedir(),
  uploadDir = defaultUploadRoot(),
  serviceManager = null,
  acpClientFactory = createDoubaoAcpClient,
  now = Date.now,
} = {}) {
  const manager = serviceManager || createDoubaoServiceManager();
  const ownsManager = !serviceManager;
  const rawToPublic = new Map();
  const publicToRaw = new Map();
  const states = new Map(); // rawId -> session state
  const watchers = new Map(); // rawId -> Set<{ onEvent, onState }>
  const pendingApprovals = new Map(); // approvalId -> { rawId, publicId, approval, allowOptionId, rejectOptionId, responder }
  const detailStore = createDetailStore();
  const mediaStore = new Map(); // mediaId -> { mime, bytes, name, sessionId }
  let acpClient = null;
  let clientAuthEpoch = manager.authEpoch?.() ?? 0;
  let closed = false;

  function cacheMedia(publicSessionId, { mime, bytes, name }) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_MEDIA_BYTES) return '';
    const mediaId = 'db_img_' + randomUUID().replace(/-/g, '').slice(0, 20);
    mediaStore.set(mediaId, { mime, bytes, name, sessionId: publicSessionId });
    while (mediaStore.size > MAX_MEDIA_CACHE) {
      mediaStore.delete(mediaStore.keys().next().value);
    }
    return mediaId;
  }

  function ensureState(rawId, meta = {}) {
    const publicId = doubaoSessionKey(rawId);
    rawToPublic.set(rawId, publicId);
    publicToRaw.set(publicId, rawId);
    let state = states.get(rawId);
    if (!state) {
      state = emptySessionState(publicId, rawId, meta);
      states.set(rawId, state);
    } else {
      if (meta.title && (!state.title || state.title === '豆包工作会话' || state.title === '豆包工作新会话')) {
        state.title = cleanTitle(meta.title) || state.title;
      }
      if (meta.cwd && !state.cwd) state.cwd = meta.cwd;
      if (meta.updatedAt && meta.updatedAt > state.updatedAt) state.updatedAt = meta.updatedAt;
    }
    return state;
  }

  function pushTimeline(state, kind, id) {
    if (!state.timeline.some(x => x.kind === kind && x.id === id)) {
      state.timeline.push({ kind, id });
      if (state.timeline.length > 140) state.timeline = state.timeline.slice(-140);
    }
  }

  function emit(rawId, event) {
    const set = watchers.get(rawId);
    if (!set?.size) return;
    for (const watcher of set) {
      try { watcher.onEvent(event); } catch {}
    }
  }

  function emitState(rawId, nextState) {
    const set = watchers.get(rawId);
    if (!set?.size) return;
    for (const watcher of set) {
      try { watcher.onState(nextState); } catch {}
    }
  }

  function nextEventId(state, prefix) {
    state.eventSeq += 1;
    return `db:${state.publicId}:${prefix}:${state.eventSeq}`;
  }

  function settleSessionApprovals(rawId, { cancelResponder = true } = {}) {
    const state = states.get(rawId);
    for (const [approvalId, entry] of [...pendingApprovals.entries()]) {
      if (entry.rawId !== rawId) continue;
      pendingApprovals.delete(approvalId);
      if (cancelResponder) {
        try { entry.responder.cancel(); } catch {}
      }
      if (state) {
        emit(rawId, {
          id: nextEventId(state, 'perm_end'),
          type: 'session.approval.resolved',
          data: { sessionID: state.publicId, id: approvalId },
        });
      }
    }
  }

  function endActiveReasoning(state, live) {
    if (state.activeReasoningOrdinal === null || !state.activeAssistantId) return;
    const ordinal = state.activeReasoningOrdinal;
    const assistantMessageID = state.activeAssistantId;
    state.activeReasoningOrdinal = null;
    const actId = `thinking:${assistantMessageID}:${ordinal}`;
    const existing = state.activities.get(actId);
    if (existing) existing.status = 'completed';
    if (live) {
      emit(state.rawId, {
        id: nextEventId(state, 'reason_end'),
        type: 'session.reasoning.ended',
        data: { sessionID: state.publicId, assistantMessageID, ordinal },
      });
    }
  }

  function applySessionUpdate(rawId, update, { live = true } = {}) {
    if (!update || typeof update !== 'object') return;
    const state = ensureState(rawId);
    const kind = update.sessionUpdate;

    if (kind === 'user_message_chunk') {
      const textChunk = update.content?.type === 'text' ? String(update.content.text || '') : '';
      if (!textChunk) return;
      const msgId = safeId('db_u', update.messageId || `u_${state.messages.size}`);
      const existing = state.messages.get(msgId);
      const mergedRaw = (existing?._rawText || '') + textChunk;
      const display = cleanDoubaoUserText(mergedRaw);
      const record = existing || { id: msgId, role: 'user', text: '', _rawText: '', files: [] };
      record._rawText = mergedRaw;
      record.text = display;
      state.messages.set(msgId, record);
      pushTimeline(state, 'message', msgId);
      if (live) {
        emit(rawId, {
          id: nextEventId(state, 'user'),
          type: 'session.inbox.enqueued',
          data: {
            sessionID: state.publicId,
            inboxID: msgId,
            item: { type: 'user', payload: { text: display, files: record.files || [] } },
          },
        });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const assistantMessageID = safeId('db_a', update.messageId || state.activeAssistantId || `turn_${state.turnOrdinal}`);
      state.activeAssistantId = assistantMessageID;
      if (state.activeReasoningOrdinal === null) {
        state.activeReasoningOrdinal = state.activeTextOrdinal;
        const actId = `thinking:${assistantMessageID}:${state.activeReasoningOrdinal}`;
        state.activities.set(actId, {
          id: actId,
          messageId: assistantMessageID,
          kind: 'thinking',
          status: live ? 'running' : 'completed',
          label: '思考',
          startedAt: now(),
        });
        pushTimeline(state, 'activity', actId);
        if (live) {
          emit(rawId, {
            id: nextEventId(state, 'reason_start'),
            type: 'session.reasoning.started',
            created: now(),
            data: { sessionID: state.publicId, assistantMessageID, ordinal: state.activeReasoningOrdinal },
          });
        }
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const textChunk = update.content?.type === 'text' ? String(update.content.text || '') : '';
      if (!textChunk) return;
      endActiveReasoning(state, live);
      const msgId = safeId('db_a', update.messageId || state.activeAssistantId || `turn_${state.turnOrdinal}`);
      const isNew = !state.messages.has(msgId);
      state.activeAssistantId = msgId;
      const record = state.messages.get(msgId) || { id: msgId, role: 'assistant', text: '', segments: [{ ordinal: 0, text: '' }] };
      record.text += textChunk;
      record.segments[0].text = record.text;
      state.messages.set(msgId, record);
      pushTimeline(state, 'message', msgId);
      if (live) {
        if (isNew) {
          emit(rawId, {
            id: nextEventId(state, 'text_start'),
            type: 'session.text.started',
            data: { sessionID: state.publicId, assistantMessageID: msgId, ordinal: 0 },
          });
        }
        emit(rawId, {
          id: nextEventId(state, 'text_delta'),
          type: 'session.text.delta',
          data: { sessionID: state.publicId, assistantMessageID: msgId, ordinal: 0, delta: textChunk },
        });
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      endActiveReasoning(state, live);
      const rawToolId = String(update.toolCallId || `tool_${state.tools.size}`);
      const id = toolKey(rawToolId);
      const existing = state.tools.get(id);
      const toolName = String(update.title || existing?.name || update.kind || '本地工具').slice(0, 70);
      const rawInput = normalizeToolInput(update.rawInput);
      const statusRaw = String(update.status || 'in_progress').toLowerCase();
      const mappedStatus = ['completed', 'success', 'succeeded'].includes(statusRaw)
        ? 'completed'
        : ['failed', 'error', 'cancelled', 'canceled'].includes(statusRaw)
          ? 'failed'
          : 'running';
      const assistantMessageID = state.activeAssistantId || safeId('db_a', `turn_${state.turnOrdinal}`);
      const isNew = !existing;
      const toolRecord = existing || { id, name: toolName, status: mappedStatus };
      toolRecord.name = toolName;
      toolRecord.status = mappedStatus;
      state.tools.set(id, toolRecord);

      const outputText = extractToolText(update);
      const hasRawInput = Object.keys(rawInput).length > 0;
      const policy = detailPolicy(toolName, hasRawInput ? rawInput : undefined);
      const publicTool = publicToolInfo(toolName, rawInput);
      const previousDetail = detailStore.get(state.publicId, id);
      const detailObj = makeToolDetail({
        toolId: id,
        name: toolName,
        input: hasRawInput ? rawInput : undefined,
        content: outputText ? [{ type: 'text', text: outputText }] : undefined,
        error: mappedStatus === 'failed' ? (outputText || '工具执行失败') : undefined,
        status: mappedStatus,
        policy,
        previous: previousDetail,
      });
      if (detailObj) detailStore.put(state.publicId, id, detailObj);

      const actId = 'tool:' + id;
      const existingAct = state.activities.get(actId);
      const hasExplicitTitle = typeof update.title === 'string' && update.title.trim().length > 0;
      const actRecord = {
        ...(existingAct || {}),
        id: actId,
        messageId: assistantMessageID,
        kind: 'tool',
        toolName,
        label: hasExplicitTitle ? ('调用 ' + toolName) : (existingAct?.label || ('调用 ' + toolName)),
        status: mappedStatus,
        summary: publicTool?.summary && publicTool.summary !== '本地工具操作' ? publicTool.summary : toolName,
        hasDetails: Boolean(detailObj) || Boolean(existingAct?.hasDetails),
        startedAt: existingAct?.startedAt || now(),
      };
      if (mappedStatus !== 'running') {
        const resultSummary = publicToolResult(toolName, { error: mappedStatus === 'failed' ? (outputText || '工具执行失败') : undefined });
        Object.assign(actRecord, resultSummary);
      }
      state.activities.set(actId, actRecord);
      pushTimeline(state, 'activity', actId);

      if (live) {
        if (isNew) {
          emit(rawId, {
            id: nextEventId(state, 'tool_start'),
            type: 'session.tool.input.started',
            created: now(),
            data: { sessionID: state.publicId, id, name: toolName, assistantMessageID },
          });
        }
        if (mappedStatus === 'running') {
          emit(rawId, {
            id: nextEventId(state, 'tool_call'),
            type: 'session.tool.called',
            data: {
              sessionID: state.publicId,
              id,
              assistantMessageID,
              publicTool: {
                ...(publicTool || {}),
                toolName,
                label: actRecord.label,
                summary: actRecord.summary,
                hasDetails: Boolean(detailObj),
              },
            },
          });
        } else {
          if (hasExplicitTitle && existingAct && existingAct.label !== actRecord.label) {
            emit(rawId, {
              id: nextEventId(state, 'tool_call'),
              type: 'session.tool.called',
              data: {
                sessionID: state.publicId,
                id,
                assistantMessageID,
                publicTool: {
                  ...(publicTool || {}),
                  toolName,
                  label: actRecord.label,
                  summary: actRecord.summary,
                  hasDetails: Boolean(detailObj),
                },
              },
            });
          }
          const publicResult = publicToolResult(toolName, { error: mappedStatus === 'failed' ? (outputText || '工具执行失败') : undefined });
          emit(rawId, {
            id: nextEventId(state, 'tool_done'),
            type: mappedStatus === 'completed' ? 'session.tool.success' : 'session.tool.failed',
            data: {
              sessionID: state.publicId,
              id,
              publicResult: {
                ...(publicResult || {}),
                hasDetails: Boolean(detailObj),
              },
            },
          });
        }
      }
      return;
    }

    if (kind === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
      const next = cleanTitle(update.title);
      if (next && next !== state.title) {
        state.title = next;
        if (live) {
          emit(rawId, {
            id: nextEventId(state, 'title'),
            type: 'session.title.updated',
            data: { sessionID: state.publicId, title: next },
          });
        }
      }
    }
  }

  function handlePermissionRequest(params, responder) {
    const rawId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    const state = rawId ? states.get(rawId) : null;
    if (!state) {
      responder.cancel();
      return;
    }
    const { approval, allowOptionId, rejectOptionId } = approvalFromPermission(params, state.publicId);
    if (!approval) {
      responder.cancel();
      return;
    }
    pendingApprovals.set(approval.id, {
      rawId,
      publicId: state.publicId,
      approval,
      allowOptionId,
      rejectOptionId,
      responder,
    });
    emit(rawId, {
      id: nextEventId(state, 'perm_req'),
      type: 'session.approval.created',
      data: { sessionID: state.publicId, approval },
    });
  }

  function handleDisconnect() {
    for (const [rawId, state] of states) {
      state.loaded = false;
      state.activeTurnActive = false;
      settleSessionApprovals(rawId, { cancelResponder: false });
      emitState(rawId, 'disconnected');
    }
  }

  function ensureClient() {
    const currentEpoch = manager.authEpoch?.() ?? 0;
    if (acpClient && currentEpoch !== clientAuthEpoch) {
      const stale = acpClient;
      acpClient = null;
      clientAuthEpoch = currentEpoch;
      for (const state of states.values()) {
        state.loaded = false;
        state.loadPromise = null;
      }
      void stale.close?.().catch(() => {});
    }
    if (acpClient) return acpClient;
    clientAuthEpoch = currentEpoch;
    acpClient = acpClientFactory({
      cliPath: async () => (await manager.getCliPath()).path,
      cwd: directory,
      onNotification: (method, params) => {
        if (method === 'session/update' && typeof params?.sessionId === 'string') {
          const state = states.get(params.sessionId);
          applySessionUpdate(params.sessionId, params.update, { live: state ? state.loaded : true });
        }
      },
      onPermissionRequest: handlePermissionRequest,
      onDisconnect: handleDisconnect,
    });
    return acpClient;
  }

  async function health() {
    if (closed) return { ready: false, version: null, message: '豆包工作适配器已关闭' };
    const prep = typeof manager.inspect === 'function' ? await manager.inspect() : await manager.readPreparation();
    if (prep.phase === 'ready' && prep.authenticated) {
      return {
        ready: true,
        version: prep.version || null,
        message: prep.message || '豆包工作 CLI 已就绪（ACP v1）',
      };
    }
    return {
      ready: false,
      version: prep.version || null,
      message: prep.message || '豆包工作 CLI 尚未就绪',
    };
  }

  async function listSessions() {
    const status = await health();
    if (!status.ready) throw Error(status.message || '豆包工作 CLI 尚未就绪');
    const client = ensureClient();
    const res = await client.sessionList({});
    const items = Array.isArray(res?.sessions) ? res.sessions : [];
    const results = [];
    for (const item of items) {
      if (!item || typeof item.sessionId !== 'string' || !item.sessionId.trim()) continue;
      const rawId = item.sessionId.trim();
      const updatedAt = item.updatedAt ? Date.parse(item.updatedAt) || 0 : 0;
      const state = ensureState(rawId, { title: item.title, cwd: item.cwd, updatedAt });
      results.push({
        id: state.publicId,
        title: state.title || '豆包工作会话',
        projectName: projectNameFromDir(state.cwd),
        updatedAt: state.updatedAt,
        status: state.status,
      });
    }
    return results;
  }

  async function resolveRawId(publicId) {
    let rawId = publicToRaw.get(publicId);
    if (!rawId) {
      await listSessions();
      rawId = publicToRaw.get(publicId);
    }
    if (!rawId) throw Error('未找到对应的豆包工作会话，请刷新会话列表');
    return rawId;
  }

  async function createSharedSession(_fromSessionId, { assertCurrent = () => {} } = {}) {
    const status = await health();
    if (!status.ready) throw Error(status.message || '豆包工作 CLI 尚未就绪');
    assertCurrent();
    const client = ensureClient();
    const targetCwd = directory || homedir();
    const res = await client.sessionNew({ cwd: targetCwd, mcpServers: [] });
    if (!res || typeof res.sessionId !== 'string' || !res.sessionId.trim()) {
      throw Error('豆包工作未能返回新会话标识');
    }
    const rawId = res.sessionId.trim();
    const state = ensureState(rawId, {
      title: '豆包工作新会话',
      cwd: res._meta?.cwd || targetCwd,
      updatedAt: now(),
    });
    state.loaded = true;
    state.model = res.models?.currentModelId || null;
    return {
      id: state.publicId,
      title: state.title,
      projectName: projectNameFromDir(state.cwd),
    };
  }

  async function bindSession(publicId) {
    const rawId = await resolveRawId(publicId);
    const state = ensureState(rawId);
    return {
      id: state.publicId,
      title: state.title,
      projectName: projectNameFromDir(state.cwd),
    };
  }

  async function ensureLoaded(rawId) {
    const state = ensureState(rawId);
    if (state.loaded) return state;
    if (state.loadPromise) return state.loadPromise;
    const client = ensureClient();
    state.loadPromise = (async () => {
      state.messages.clear();
      state.tools.clear();
      state.activities.clear();
      state.timeline = [];
      try {
        const res = await client.sessionLoad({
          sessionId: rawId,
          cwd: state.cwd || directory || homedir(),
          mcpServers: [],
        });
        state.loaded = true;
        if (res?.models?.currentModelId) state.model = res.models.currentModelId;
      } catch (error) {
        if (error?.code === 'session_already_open' || error?.rpcCode === -32901) {
          state.loaded = true;
        } else {
          throw error;
        }
      }
      return state;
    })();
    try {
      return await state.loadPromise;
    } finally {
      state.loadPromise = null;
    }
  }

  function snapshotFor(state) {
    const approvals = [...pendingApprovals.values()]
      .filter(entry => entry.rawId === state.rawId)
      .map(entry => entry.approval);
    return {
      status: state.status,
      title: state.title,
      model: state.model,
      messages: [...state.messages.values()].map(m => ({
        id: m.id,
        role: m.role,
        text: m.text,
        ...(m.files?.length ? { files: m.files } : {}),
        ...(m.segments ? { segments: m.segments } : {}),
      })),
      tools: [...state.tools.values()],
      activities: [...state.activities.values()],
      timeline: [...state.timeline],
      approvals,
      questions: [],
    };
  }

  async function readShared(publicId) {
    const rawId = await resolveRawId(publicId);
    const state = await ensureLoaded(rawId);
    return snapshotFor(state);
  }

  function watch(publicId, onEvent, onState = () => {}) {
    const rawId = publicToRaw.get(publicId);
    if (!rawId) {
      queueMicrotask(() => onState('disconnected'));
      return { ready: Promise.reject(Error('未找到豆包工作会话')), close() {} };
    }
    let set = watchers.get(rawId);
    if (!set) {
      set = new Set();
      watchers.set(rawId, set);
    }
    const entry = { onEvent, onState };
    set.add(entry);
    const ready = ensureClient().ensureConnected().then(() => {
      if (set.has(entry)) onState('connected');
    });
    return {
      ready,
      close() {
        set.delete(entry);
        if (!set.size) watchers.delete(rawId);
      },
    };
  }

  async function pruneStagedUploads() {
    try {
      const entries = await readdir(uploadDir, { withFileTypes: true });
      const dirs = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const full = join(uploadDir, entry.name);
        const info = await stat(full).catch(() => null);
        if (info) dirs.push({ full, mtimeMs: info.mtimeMs });
      }
      dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const cutoff = now() - MAX_STAGED_UPLOAD_AGE_MS;
      for (let i = 0; i < dirs.length; i += 1) {
        if (i >= MAX_STAGED_UPLOAD_DIRS || dirs[i].mtimeMs < cutoff) {
          await rm(dirs[i].full, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {}
  }

  async function stageUploads(publicId, uploads) {
    if (!uploads?.length) return { stagedItems: [], fileMetas: [], totalBytes: 0 };
    const normalized = normalizeUploads(uploads);
    await mkdir(uploadDir, { recursive: true, mode: 0o700 });
    const turnDir = join(uploadDir, randomUUID());
    await mkdir(turnDir, { recursive: true, mode: 0o700 });
    const stagedItems = [];
    const fileMetas = [];
    const usedNames = new Set();
    let totalBytes = 0;
    for (const item of normalized) {
      const parsed = parseDataUrl(item.uri);
      const bytes = parsed ? Buffer.from(parsed.base64, 'base64') : Buffer.alloc(0);
      totalBytes += bytes.length;
      if (totalBytes > FILE_LIMITS.total) throw Error('附件合计不能超过20MiB');
      const baseSafe = safeStageName(item.name);
      const ext = extname(baseSafe).toLowerCase();
      const stem = ext ? baseSafe.slice(0, -ext.length) : baseSafe;
      let safeName = baseSafe;
      let suffix = 2;
      while (usedNames.has(safeName.toLowerCase())) {
        safeName = `${stem}_${suffix++}${ext}`;
      }
      usedNames.add(safeName.toLowerCase());
      const targetPath = join(turnDir, safeName);
      await writeFile(targetPath, bytes, { mode: 0o600 });
      const mime = parsed?.mime || '';
      const label = attachmentKindLabel(ext, mime);
      stagedItems.push({ name: item.name, label, path: targetPath });
      const detected = mime.startsWith('image/') ? detectImageMime(bytes) : '';
      const mediaId = detected
        ? cacheMedia(publicId, { mime: detected, bytes, name: item.name })
        : '';
      fileMetas.push({ name: item.name, mime, ...(mediaId ? { mediaId } : {}) });
    }
    void pruneStagedUploads();
    return { stagedItems, fileMetas, totalBytes };
  }

  async function resolveReferences(cwd, references, initialBytes = 0) {
    if (!references?.length) return { refItems: [], refMetas: [] };
    const root = cwd || directory || homedir();
    const refItems = [];
    const refMetas = [];
    let totalBytes = initialBytes;
    for (const refPath of references) {
      const refFile = await readWorkspaceReference(root, refPath);
      const parsed = parseDataUrl(refFile.uri);
      totalBytes += parsed ? Buffer.from(parsed.base64, 'base64').length : 0;
      if (totalBytes > FILE_LIMITS.total) throw Error('附件合计不能超过20MiB');
      const checked = await workspacePath(root, refPath);
      const name = basename(checked.file);
      const ext = extname(name).toLowerCase();
      refItems.push({ name: refFile.name || name, label: attachmentKindLabel(ext, parsed?.mime || ''), path: checked.file });
      refMetas.push({ name: refFile.name || name, mime: parsed?.mime || '' });
    }
    return { refItems, refMetas };
  }

  async function sendShared(publicId, text, { pageContext, uploads = [], references = [], signal, assertCurrent = () => {} } = {}) {
    const notSubmitted = () => Object.assign(Error('尚未提交'), { code: 'NOT_SUBMITTED' });
    if (signal?.aborted) throw notSubmitted();
    const rawId = await resolveRawId(publicId);
    const state = await ensureLoaded(rawId);
    if (signal?.aborted) throw notSubmitted();
    assertCurrent();
    if (!Array.isArray(references) || uploads.length + references.length > FILE_LIMITS.count || new Set(references).size !== references.length) {
      throw Error('附件/引用数量或格式无效');
    }
    if (state.activeTurnActive) {
      throw Object.assign(Error('豆包工作本轮仍在运行'), { code: 'NOT_SUBMITTED', reason: 'busy' });
    }
    const { stagedItems, fileMetas, totalBytes } = await stageUploads(publicId, uploads);
    const { refItems, refMetas } = await resolveReferences(state.cwd, references, totalBytes);
    if (signal?.aborted) throw notSubmitted();
    assertCurrent();

    const allStaged = [...stagedItems, ...refItems];
    const allFileMetas = [...fileMetas, ...refMetas];
    const header = buildStagedAttachmentHeader(allStaged);
    const bodyText = header + String(text || '');
    const wireText = pageContext ? wrapDoubaoPageContext(bodyText, normalizePageContext(pageContext)) : bodyText;

    const client = ensureClient();
    await client.ensureConnected();
    if (signal?.aborted) throw notSubmitted();
    assertCurrent();

    const userMsgId = safeId('db_u', randomUUID());
    const displayText = String(text || '').trim();
    state.messages.set(userMsgId, {
      id: userMsgId,
      role: 'user',
      text: displayText,
      _rawText: wireText,
      files: allFileMetas,
    });
    pushTimeline(state, 'message', userMsgId);
    state.turnOrdinal += 1;
    state.activeAssistantId = null;
    state.activeTextOrdinal = 0;
    state.activeReasoningOrdinal = null;
    state.activeTurnActive = true;
    state.status = 'running';
    state.updatedAt = now();

    emit(rawId, {
      id: nextEventId(state, 'exec_start'),
      type: 'session.execution.started',
      created: now(),
      data: { sessionID: state.publicId },
    });

    if (state.title === '豆包工作新会话' && displayText) {
      const derived = cleanTitle(displayText);
      if (derived) {
        state.title = derived;
        emit(rawId, {
          id: nextEventId(state, 'title'),
          type: 'session.title.updated',
          data: { sessionID: state.publicId, title: derived },
        });
      }
    }

    void client.sessionPrompt({
      sessionId: rawId,
      prompt: [{ type: 'text', text: wireText }],
    }).then(result => {
      state.activeTurnActive = false;
      endActiveReasoning(state, true);
      settleSessionApprovals(rawId, { cancelResponder: true });
      const stopReason = String(result?.stopReason || 'end_turn');
      const cancelled = stopReason === 'cancelled' || stopReason === 'canceled';
      state.status = cancelled ? 'interrupted' : 'completed';
      state.updatedAt = now();
      if (state.activeAssistantId) {
        const msg = state.messages.get(state.activeAssistantId);
        if (msg) {
          emit(rawId, {
            id: nextEventId(state, 'text_end'),
            type: 'session.text.ended',
            data: { sessionID: state.publicId, assistantMessageID: msg.id, ordinal: 0, text: msg.text },
          });
        }
      }
      emit(rawId, {
        id: nextEventId(state, 'exec_done'),
        type: cancelled ? 'session.execution.interrupted' : 'session.execution.succeeded',
        data: { sessionID: state.publicId },
      });
    }).catch(() => {
      state.activeTurnActive = false;
      endActiveReasoning(state, true);
      settleSessionApprovals(rawId, { cancelResponder: true });
      state.status = 'failed';
      state.updatedAt = now();
      emit(rawId, {
        id: nextEventId(state, 'exec_fail'),
        type: 'session.execution.failed',
        data: { sessionID: state.publicId },
      });
    });

    return {
      id: userMsgId,
      accepted: true,
      delivery: 'accepted',
      payload: { text: displayText, files: allFileMetas },
    };
  }

  async function interruptShared(publicId) {
    const rawId = await resolveRawId(publicId);
    const state = states.get(rawId);
    settleSessionApprovals(rawId, { cancelResponder: true });
    const client = ensureClient();
    try {
      await client.sessionCancel({ sessionId: rawId });
    } catch {
      return { interrupted: false };
    }
    if (state) {
      state.activeTurnActive = false;
      state.status = 'interrupted';
    }
    return { interrupted: true };
  }

  async function listApprovals(publicId) {
    const rawId = await resolveRawId(publicId);
    return [...pendingApprovals.values()]
      .filter(entry => entry.rawId === rawId)
      .map(entry => entry.approval);
  }

  async function respondApproval(publicId, approvalId, decision, { assertCurrent = () => {} } = {}) {
    assertCurrent();
    const entry = pendingApprovals.get(approvalId);
    if (!entry || entry.publicId !== publicId) {
      throw Object.assign(Error('当前审批项已不存在或已处理'), { code: 'APPROVAL_NOT_SUBMITTED' });
    }
    pendingApprovals.delete(approvalId);
    if (decision === 'accept' && entry.allowOptionId) {
      entry.responder.select(entry.allowOptionId);
    } else if (decision === 'decline' && entry.rejectOptionId) {
      entry.responder.select(entry.rejectOptionId);
    } else {
      entry.responder.cancel();
    }
    const state = states.get(entry.rawId);
    if (state) {
      emit(entry.rawId, {
        id: nextEventId(state, 'perm_res'),
        type: 'session.approval.resolved',
        data: { sessionID: state.publicId, id: approvalId },
      });
    }
    return { status: 'resolved' };
  }

  async function readToolDetail(publicId, toolId) {
    return detailStore.get(publicId, toolId) || null;
  }

  async function readGeneratedImage(publicId, imageId) {
    const media = mediaStore.get(imageId);
    if (!media || media.sessionId !== publicId) return null;
    const detected = detectImageMime(media.bytes);
    if (!detected) return null;
    return {
      imageId,
      mime: detected,
      base64: media.bytes.toString('base64'),
    };
  }

  async function searchWorkspaceFiles(publicId, query = '') {
    const rawId = await resolveRawId(publicId);
    const state = states.get(rawId);
    const root = state?.cwd || directory || homedir();
    const realRoot = await realpath(root).catch(() => null);
    if (!realRoot) return [];
    const needle = String(query || '').trim().toLowerCase();
    const matches = [];
    const skip = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache']);
    async function walk(dir, relPrefix, depth) {
      if (depth > 4 || matches.length >= 40) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (matches.length >= 40) break;
        if (skip.has(entry.name) || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, rel, depth + 1);
        } else if (entry.isFile()) {
          if (!needle || rel.toLowerCase().includes(needle)) {
            if (detailPolicy('read', { path: full }).blocked) continue;
            const info = await lstat(full).catch(() => null);
            if (info && info.isFile() && !info.isSymbolicLink() && info.size <= FILE_LIMITS.each) {
              matches.push({ path: rel });
            }
          }
        }
      }
    }
    await walk(realRoot, '', 0);
    return matches;
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const rawId of [...states.keys()]) {
      settleSessionApprovals(rawId, { cancelResponder: true });
    }
    await acpClient?.close?.();
    acpClient = null;
    if (ownsManager) await manager.close();
  }

  return {
    descriptor: { id: 'doubao', status: 'native' },
    capabilities: { pageContext: true },
    health,
    listSessions,
    createSharedSession,
    bindSession,
    readShared,
    watch,
    sendShared,
    interruptShared,
    listApprovals,
    respondApproval,
    readToolDetail,
    readGeneratedImage,
    searchWorkspaceFiles,
    close,
  };
}

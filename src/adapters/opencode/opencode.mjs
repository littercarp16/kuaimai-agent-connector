import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { codexPageContext, normalizePageContext } from '../../protocol/page-context.mjs';
import { qwenUserText } from '../../protocol/qwen-page-context.mjs';
import { publicApproval, publicQuestion, questionAnswer } from '../../session/shared-state.mjs';
import { redactText } from '../../tools/display-safety.mjs';
import { FILE_LIMITS, normalizeUploads, readWorkspaceReference, workspacePath } from '../../tools/prompt-files.mjs';
import { createDetailStore, detailPolicy, makeToolDetail } from '../../tools/tool-details.mjs';
import { publicToolInfo, publicToolResult } from '../../tools/tool-public.mjs';
import { discoverOpenCodeService } from '../../runtime/opencode-service.mjs';

const FORM_NOT_APPLIED = new Set(['UnauthorizedError', 'InvalidRequestError', 'FormInvalidAnswerError']);
const APPROVAL_NOT_APPLIED = new Set(['UnauthorizedError', 'InvalidRequestError', 'PermissionNotFoundError']);
const OFFICE_EXTS = new Set(['.xlsx', '.xls', '.docx']);
const ATTACHMENT_HEADER_START = '【本地上传附件】\n';
const ATTACHMENT_HEADER_END = '\n请直接通过本机工具读取上述附件路径内容来回答以下用户问题。\n【附件说明结束】\n';
const PAGE_FALLBACK_START = '【OpenCode 页面协作上下文 v1】\n';
const PAGE_FALLBACK_BODY = '\n【用户原文开始】\n';
const PAGE_FALLBACK_END = '\n【用户原文结束】';
const MAX_MEDIA_CACHE = 48;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const MAX_STAGED_UPLOAD_DIRS = 40;
const MAX_STAGED_UPLOAD_AGE_MS = 24 * 60 * 60 * 1000;
const PAGE_CONTEXT_KEY = 'km-page-context';

function wrapOpenCodeFallbackPageContext(prompt, page) {
  const instructionValue = codexPageContext(page)['kuaimai.current-page'].value;
  return PAGE_FALLBACK_START + instructionValue + PAGE_FALLBACK_BODY + prompt + PAGE_FALLBACK_END;
}

export function stripOpenCodeFallbackPageContext(text) {
  if (typeof text !== 'string' || !text.startsWith(PAGE_FALLBACK_START) || !text.endsWith(PAGE_FALLBACK_END)) return text;
  const bodyIdx = text.indexOf(PAGE_FALLBACK_BODY, PAGE_FALLBACK_START.length);
  if (bodyIdx === -1) return text;
  return text.slice(bodyIdx + PAGE_FALLBACK_BODY.length, -PAGE_FALLBACK_END.length);
}

function attachmentKindLabel(ext, mime = '') {
  if (mime.startsWith('image/')) return '图片';
  if (ext === '.xlsx' || ext === '.xls') return 'Excel 表格';
  if (ext === '.docx') return 'Word 文档';
  if (ext === '.pdf') return 'PDF 文档';
  if (ext === '.csv') return 'CSV 表格';
  return '本地文件';
}

export function stripOpenCodeAttachmentHeader(text) {
  if (typeof text !== 'string' || !text.startsWith(ATTACHMENT_HEADER_START)) return text;
  const endIndex = text.indexOf(ATTACHMENT_HEADER_END, ATTACHMENT_HEADER_START.length);
  if (endIndex === -1) return text;
  return text.slice(endIndex + ATTACHMENT_HEADER_END.length);
}

function buildStagedAttachmentHeader(stagedItems) {
  if (!stagedItems.length) return '';
  const lines = stagedItems.map(item => `- ${item.name}（${item.label}）：${item.path}`);
  return ATTACHMENT_HEADER_START + lines.join('\n') + ATTACHMENT_HEADER_END;
}

const digest = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
export const openCodeSessionKey = rawId => 'ses_oc_' + digest(rawId);

function cleanTitle(value) {
  return redactText(String(value ?? ''), false, { complete: true }).replace(/\s+/g, ' ').trim().slice(0, 100);
}

function projectNameFromDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return '';
  return basename(dir.replace(/[\\/]+$/, '')) || '';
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

function defaultUploadRoot() {
  return join(homedir(), '.kuaimai-agent', 'code', 'opencode-uploads');
}

function safeStageName(name) {
  const cleaned = basename(String(name || 'attachment')).replace(/[^\w.\-\u4e00-\u9fff]+/g, '_').slice(0, 100);
  return cleaned || 'attachment';
}

function approvalFromPermission(perm, publicSessionId) {
  if (!perm || typeof perm.id !== 'string' || !/^[\w:.-]{1,140}$/.test(perm.id)) return null;
  const action = String(perm.action || '').trim();
  const resources = Array.isArray(perm.resources) ? perm.resources.filter(r => typeof r === 'string' && r.trim()) : [];
  const lower = action.toLowerCase();
  const isFileChange = ['edit', 'write', 'patch', 'file_write', 'file_edit'].some(k => lower.includes(k));
  const kind = isFileChange ? 'fileChange' : 'command';
  const primaryResource = resources[0] || '';
  const title = action ? `OpenCode 请求权限：${action}` : 'OpenCode 权限审批';
  const description = typeof perm.message === 'string' && perm.message.trim()
    ? perm.message.trim()
    : resources.length > 1
      ? `涉及 ${resources.length} 项资源：${resources.slice(0, 3).join('、')}`
      : primaryResource
        ? `目标：${primaryResource}`
        : '允许后仅对本次操作生效。';
  return publicApproval({
    id: perm.id,
    sessionId: publicSessionId,
    turnId: 'oc_turn',
    itemId: perm.id,
    kind,
    title,
    description,
    command: !isFileChange ? primaryResource : '',
    cwd: typeof perm.metadata?.cwd === 'string' ? perm.metadata.cwd : '',
    decisions: ['accept', 'decline'],
  }, publicSessionId);
}

function questionFromForm(form, publicSessionId) {
  if (!form || !Array.isArray(form.fields) || !form.fields.length ||
    form.fields.some(f => !['string', 'multiselect'].includes(f.type) || f.hidden || f.when?.length || f.format === 'password')) {
    return null;
  }
  return publicQuestion({
    id: form.id,
    sessionId: publicSessionId,
    title: form.title,
    questions: form.fields.map(f => ({
      key: f.key,
      header: f.title || '问题',
      question: f.description || f.title || form.title,
      options: f.options || [],
      multiple: f.type === 'multiselect',
      custom: f.custom === true || (f.type === 'string' && !f.options?.length),
      required: f.required === true,
      minItems: f.minItems,
      maxItems: f.maxItems,
    })),
  }, publicSessionId);
}

export function createOpenCodeAdapter({
  discover = () => discoverOpenCodeService(),
  serviceManager = null,
  directory = process.cwd(),
  uploadDir = defaultUploadRoot(),
} = {}) {
  const defaultDirectory = resolve(directory);
  const idMap = new Map();
  const reverseMap = new Map();
  const bound = new Map();
  const details = createDetailStore();
  const mediaCache = new Map();
  let current = null;

  const rememberMapping = rawId => {
    const publicId = openCodeSessionKey(rawId);
    idMap.set(publicId, rawId);
    reverseMap.set(rawId, publicId);
    if (idMap.size > 500) {
      const oldest = idMap.keys().next().value;
      const oldRaw = idMap.get(oldest);
      idMap.delete(oldest);
      if (oldRaw && reverseMap.get(oldRaw) === oldest) reverseMap.delete(oldRaw);
    }
    return publicId;
  };

  function rememberMedia(publicSessionId, key, entry) {
    let bucket = mediaCache.get(publicSessionId);
    if (!bucket) {
      bucket = new Map();
      mediaCache.set(publicSessionId, bucket);
    }
    bucket.set(key, entry);
    while (bucket.size > MAX_MEDIA_CACHE) {
      bucket.delete(bucket.keys().next().value);
    }
  }

  function mapUserFiles(publicSessionId, messageId, files) {
    if (!Array.isArray(files) || !files.length) return [];
    const mapped = [];
    for (const [index, file] of files.slice(0, 5).entries()) {
      const name = String(file?.name || `附件${index + 1}`).slice(0, 180);
      const parsedData = file?.uri ? parseDataUrl(file.uri) : null;
      const mime = String(file?.mime || parsedData?.mime || '').slice(0, 120);
      let mediaId;
      if (mime.startsWith('image/')) {
        const candidateId = `oc_img_${digest(`${messageId}:${index}:${name}`)}`;
        if (typeof file?.data === 'string' && file.data) {
          if (file.data.startsWith('media:')) {
            rememberMedia(publicSessionId, candidateId, { kind: 'hash', hash: file.data.slice(6), mime });
            mediaId = candidateId;
          } else {
            const parsedInline = parseDataUrl(file.data);
            rememberMedia(publicSessionId, candidateId, {
              kind: 'base64',
              base64: parsedInline ? parsedInline.base64 : file.data,
              mime: parsedInline?.mime || mime,
            });
            mediaId = candidateId;
          }
        } else if (parsedData?.base64) {
          rememberMedia(publicSessionId, candidateId, { kind: 'base64', base64: parsedData.base64, mime });
          mediaId = candidateId;
        } else if (typeof file?.uri === 'string' && file.uri.startsWith('media:')) {
          rememberMedia(publicSessionId, candidateId, { kind: 'hash', hash: file.uri.slice(6), mime });
          mediaId = candidateId;
        }
      }
      mapped.push({ name, mime, ...(mediaId ? { mediaId } : {}) });
    }
    return mapped;
  }

  function mergeUserFiles(publicSessionId, messageId, nativeFiles, metadataFiles) {
    const mapped = mapUserFiles(publicSessionId, messageId, nativeFiles);
    if (!Array.isArray(metadataFiles) || !metadataFiles.length) return mapped;
    const seen = new Set(mapped.map(f => f.name));
    for (const [index, file] of metadataFiles.slice(0, 5).entries()) {
      const name = String(file?.name || `附件${index + 1}`).slice(0, 180);
      if (seen.has(name) || mapped.length >= 5) continue;
      seen.add(name);
      mapped.push({ name, mime: String(file?.mime || '').slice(0, 120) });
    }
    return mapped;
  }

  function cleanUserMessageText(rawText) {
    const unwrapped = stripOpenCodeFallbackPageContext(qwenUserText(String(rawText || '')));
    return stripOpenCodeAttachmentHeader(unwrapped).slice(0, 14000);
  }

  async function health() {
    try {
      const found = await discover();
      if (!found?.client || !found.version?.startsWith('2.')) {
        current = null;
        const prep = serviceManager?.status?.();
        const message = prep?.phase === 'starting'
          ? prep.message
          : prep?.phase === 'failed' && prep.message
            ? prep.message
            : '未检测到运行中的 OpenCode V2 服务，选择后可自动启动。';
        return { ready: false, version: null, message };
      }
      current = found;
      return {
        ready: true,
        version: found.version,
        message: `OpenCode V2 服务已就绪（v${found.version}）`,
      };
    } catch {
      current = null;
      return { ready: false, version: null, message: 'OpenCode 本地服务暂不可用，请检查服务状态。' };
    }
  }

  function isReconnectableError(error) {
    if (!error) return false;
    if (error.status === 401) return true;
    const code = error.code || error.cause?.code;
    return code === 'ECONNREFUSED' || code === 'ECONNRESET' || error.name === 'TimeoutError' || error instanceof TypeError;
  }

  async function ensureClient({ forceRefresh = false } = {}) {
    if (forceRefresh) current = null;
    if (!current) await health();
    if (!current?.client) throw Error('OpenCode 服务未就绪');
    return current.client;
  }

  async function withClient(fn) {
    const client = await ensureClient();
    try {
      return await fn(client);
    } catch (error) {
      if (!isReconnectableError(error)) throw error;
      const fresh = await ensureClient({ forceRefresh: true });
      return fn(fresh);
    }
  }

  function getBound(publicId) {
    const context = bound.get(publicId);
    if (!context) throw Error('尚未授权绑定此 OpenCode 会话');
    return context;
  }

  function assertContext(publicId, context) {
    if (bound.get(publicId) !== context) throw Error('原生会话绑定上下文已变化，未返回旧连接内容');
  }

  function rememberTool(publicId, { id, name, input, content, error, status, historical = false }) {
    const contexts = getBound(publicId).contexts;
    const old = contexts.get(id);
    const resolvedName = name || old?.name || '';
    const policy = input === undefined ? old?.policy || detailPolicy(resolvedName) : detailPolicy(resolvedName, input);
    contexts.set(id, { name: resolvedName, policy });
    while (contexts.size > 100) contexts.delete(contexts.keys().next().value);
    const previous = details.get(publicId, id);
    const value = makeToolDetail({ toolId: id, name: resolvedName, input, content, error, status, policy, previous });
    if (historical && previous && ['completed', 'failed'].includes(previous.status)) {
      value.status = previous.status;
      value.result = previous.result;
    }
    details.put(publicId, id, value);
    return value;
  }

  async function listSessions() {
    const list = await withClient(client => client.listSessions({ limit: 30, order: 'desc', archived: 'false', parentID: 'null' }));
    const items = [];
    for (const s of list) {
      if (!s?.id || s.time?.archived) continue;
      const publicId = rememberMapping(s.id);
      const updated = Number(s.time?.updated || s.time?.created || 0);
      items.push({
        id: publicId,
        title: cleanTitle(s.title) || '未命名会话',
        updated,
        updatedAt: updated,
        projectName: projectNameFromDir(s.location?.directory),
      });
    }
    return items.sort((a, b) => b.updated - a.updated).slice(0, 30);
  }

  async function resolveRawId(publicId, client) {
    let rawId = idMap.get(publicId);
    if (rawId) return rawId;
    const sessions = await client.listSessions({ limit: 50, order: 'desc', archived: 'false', parentID: 'null' });
    for (const s of sessions) {
      if (s?.id) rememberMapping(s.id);
    }
    rawId = idMap.get(publicId);
    if (!rawId) throw Error('未找到对应的 OpenCode 会话');
    return rawId;
  }

  async function bindSession(publicId) {
    if (typeof publicId !== 'string' || !/^ses_oc_[a-f0-9]{32}$/.test(publicId)) {
      throw Error('OpenCode 会话标识无效');
    }
    const { client, rawId, info } = await withClient(async c => {
      const resolvedRawId = await resolveRawId(publicId, c);
      const sessionInfo = await c.getSession(resolvedRawId);
      return { client: c, rawId: resolvedRawId, info: sessionInfo };
    });
    if (!info?.id || info.time?.archived) throw Error('无法绑定已归档或不存在的 OpenCode 会话');
    const dir = info.location?.directory ? resolve(info.location.directory) : defaultDirectory;
    const previous = bound.get(publicId);
    bound.set(publicId, {
      client,
      rawId,
      directory: dir,
      contexts: previous?.contexts || new Map(),
      instructionsSupported: previous?.instructionsSupported ?? true,
    });
    return {
      id: publicId,
      title: cleanTitle(info.title) || '未命名会话',
      directory: dir,
    };
  }

  async function createSharedSession(sourcePublicId, { assertCurrent = () => {} } = {}) {
    assertCurrent();
    let dir = defaultDirectory;
    if (sourcePublicId && bound.has(sourcePublicId)) {
      dir = bound.get(sourcePublicId).directory || defaultDirectory;
    }
    const created = await withClient(client => client.createSession({
      location: { directory: dir },
      metadata: { source: 'kmmdtable' },
    }));
    assertCurrent();
    if (!created?.id) throw Error('新建 OpenCode 会话失败');
    const publicId = rememberMapping(created.id);
    return {
      id: publicId,
      title: cleanTitle(created.title) || '新会话',
      directory: created.location?.directory ? resolve(created.location.directory) : dir,
    };
  }

  async function listApprovals(publicId) {
    const context = getBound(publicId);
    const list = await context.client.listPermissions(context.rawId);
    assertContext(publicId, context);
    const approvals = [];
    for (const item of list || []) {
      const a = approvalFromPermission(item, publicId);
      if (a) approvals.push(a);
      if (approvals.length >= 16) break;
    }
    return approvals;
  }

  async function respondApproval(publicId, approvalId, decision, { assertCurrent = () => {}, signal } = {}) {
    let submitted = false;
    try {
      const context = getBound(publicId);
      const check = () => {
        assertCurrent();
        if (signal?.aborted || bound.get(publicId) !== context) throw Error('审批所属绑定已变化');
      };
      check();
      if (typeof approvalId !== 'string' || !/^[\w:.-]{1,140}$/.test(approvalId)) {
        throw Error('审批标识无效');
      }
      if (!['accept', 'decline', 'cancel'].includes(decision)) {
        throw Error('审批决定无效');
      }
      const pending = await context.client.listPermissions(context.rawId, { signal });
      check();
      const target = (pending || []).find(item => item.id === approvalId && item.sessionID === context.rawId);
      if (!target) throw Error('当前会话没有此待审批项');
      const replyDecision = decision === 'accept' ? 'once' : 'reject';
      submitted = true;
      await context.client.replyPermission(context.rawId, approvalId, replyDecision, { signal });
      check();
      return { approvalId, status: 'resolved' };
    } catch (error) {
      if ((!submitted || APPROVAL_NOT_APPLIED.has(error?._tag)) && error && typeof error === 'object' && !error.code) {
        error.code = 'APPROVAL_NOT_SUBMITTED';
      }
      throw error;
    }
  }

  async function listQuestions(publicId) {
    const context = getBound(publicId);
    const forms = await context.client.listForms(context.rawId);
    assertContext(publicId, context);
    const result = [];
    let bytes = 0;
    for (const form of forms || []) {
      if (form?.sessionID !== context.rawId) continue;
      const q = questionFromForm(form, publicId);
      if (!q) continue;
      const size = Buffer.byteLength(JSON.stringify(q));
      if (result.length >= 16 || bytes + size > 256000) break;
      bytes += size;
      result.push(q);
    }
    return result;
  }

  async function settleQuestion(publicId, questionId, answers, { reject = false, assertCurrent = () => {}, signal } = {}) {
    let submitted = false;
    try {
      const context = getBound(publicId);
      const c = context.client;
      const check = () => {
        assertCurrent();
        if (signal?.aborted || bound.get(publicId) !== context) throw Error('问题所属绑定已变化');
      };
      check();
      if (typeof questionId !== 'string' || !/^[\w:.-]{1,140}$/.test(questionId)) {
        throw Error('问题标识无效');
      }
      const pending = await c.listForms(context.rawId, { signal });
      check();
      const source = (pending || []).find(f => f.id === questionId && f.sessionID === context.rawId);
      const q = questionFromForm(source, publicId);
      if (!q) throw Error('当前会话没有此待答问题');
      const detail = await c.getForm(context.rawId, questionId, { signal });
      check();
      if (detail?.sessionID !== context.rawId || detail?.id !== questionId || detail?.state?.status !== 'pending') {
        throw Error('原生问题已结束或内容已变化');
      }
      const answer = reject ? null : questionAnswer(q, answers);
      submitted = true;
      if (reject) await c.cancelForm(context.rawId, questionId, { signal });
      else await c.replyForm(context.rawId, questionId, answer, { signal });
      check();
      return { questionId, status: reject ? 'rejected' : 'answered' };
    } catch (error) {
      if ((!submitted || FORM_NOT_APPLIED.has(error?._tag)) && error && typeof error === 'object' && !error.code) {
        error.code = 'QUESTION_NOT_SUBMITTED';
      }
      throw error;
    }
  }

  async function readShared(publicId) {
    const context = getBound(publicId);
    const c = context.client;
    const [info, messageList, active, inbox, approvals, questions] = await Promise.all([
      c.getSession(context.rawId),
      c.listMessages(context.rawId, { limit: 40, order: 'desc' }),
      c.activeSessions().catch(() => ({})),
      c.listInbox(context.rawId).catch(() => []),
      listApprovals(publicId).catch(() => []),
      listQuestions(publicId).catch(() => []),
    ]);
    assertContext(publicId, context);
    if (info?.location?.directory) context.directory = resolve(info.location.directory);

    const messages = [];
    const tools = [];
    const activities = [];
    const timeline = [];
    const timing = part => ({
      historical: true,
      ...(Number.isFinite(part.time?.created) ? { startedAt: part.time.created } : {}),
      ...(Number.isFinite(part.time?.completed) && Number.isFinite(part.time?.created)
        ? { durationMs: Math.max(0, part.time.completed - part.time.created) }
        : {}),
    });

    for (const m of [...(messageList || [])].reverse()) {
      if (m.type === 'user') {
        const files = mergeUserFiles(publicId, m.id, m.files, m.metadata?.kmFiles);
        messages.push({
          id: m.id,
          role: 'user',
          text: cleanUserMessageText(m.text),
          ...(files.length ? { files } : {}),
        });
        timeline.push({ id: m.id, kind: 'message' });
      }
      if (m.type === 'assistant') {
        const content = Array.isArray(m.content) ? m.content : [];
        const segments = content
          .map((part, ordinal) => ({ part, ordinal }))
          .filter(x => x.part?.type === 'text' && typeof x.part.text === 'string')
          .map(({ part, ordinal }) => ({ ordinal, text: part.text.slice(0, 100000) }));
        messages.push({
          id: m.id,
          role: 'assistant',
          text: segments.map(p => p.text).join('\n'),
          segments,
        });
        let textOrdered = false;
        for (const [ordinal, part] of content.entries()) {
          if (part?.type === 'text' && part.text && !textOrdered) {
            timeline.push({ id: m.id, kind: 'message' });
            textOrdered = true;
          }
          if (part?.type === 'tool') {
            const name = String(part.name || 'tool').slice(0, 70);
            const state = part.state || {};
            const skill = name === 'skill' && (state.input?.id || state.input?.name);
            const status = state.status === 'completed'
              ? 'completed'
              : ['error', 'failed'].includes(state.status)
                ? 'failed'
                : 'running';
            tools.push({ id: part.id, name, status: state.status || status });
            rememberTool(publicId, {
              id: part.id,
              name,
              input: state.input,
              content: state.content,
              error: state.error,
              status,
              historical: true,
            });
            const act = {
              id: 'tool:' + part.id,
              messageId: m.id,
              kind: name === 'skill' ? 'skill' : 'tool',
              toolName: name,
              hasDetails: true,
              label: typeof skill === 'string' && /^[\w-]{1,80}$/.test(skill) ? '技能 · ' + skill : '调用 ' + name,
              status,
              ...publicToolInfo(name, state.input),
              ...(['completed', 'error', 'failed'].includes(state.status) ? publicToolResult(name, { error: state.error }) : {}),
              ...timing(part),
            };
            activities.push(act);
            timeline.push({ id: act.id, kind: 'activity' });
          }
          if (part?.type === 'reasoning') {
            const act = {
              id: `thinking:${m.id}:${ordinal}`,
              messageId: m.id,
              kind: 'thinking',
              label: '思考',
              status: part.time?.completed || m.time?.completed || !active?.[context.rawId] ? 'completed' : 'running',
              ...timing(part),
            };
            activities.push(act);
            timeline.push({ id: act.id, kind: 'activity' });
          }
        }
      }
    }

    const pendingInbox = (inbox || []).filter(item => item?.type === 'user');
    for (const item of pendingInbox) {
      if (!messages.some(m => m.id === item.id)) {
        const files = mergeUserFiles(publicId, item.id, item.payload?.files, item.payload?.metadata?.kmFiles);
        messages.push({
          id: item.id,
          role: 'user',
          text: cleanUserMessageText(item.payload?.text),
          ...(files.length ? { files } : {}),
        });
        timeline.push({ id: item.id, kind: 'message' });
      }
    }

    const status = active?.[context.rawId]
      ? 'running'
      : pendingInbox.length
        ? 'queued'
        : info?.outcome === 'failed'
          ? 'failed'
          : info?.outcome === 'interrupted'
            ? 'interrupted'
            : info?.outcome === 'succeeded'
              ? 'completed'
              : 'idle';

    return {
      title: cleanTitle(info?.title) || undefined,
      questions,
      approvals,
      messages,
      timeline: timeline.slice(-140),
      activities: activities.slice(-60),
      tools: tools.slice(-30),
      status,
      model: info?.model ? `${info.model.providerID}/${info.model.id}` : null,
    };
  }

  async function ensurePrivateUploadRoot() {
    await mkdir(uploadDir, { recursive: true, mode: 0o700 });
    const info = await lstat(uploadDir);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw Error('OpenCode 附件临时目录不安全');
    }
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      throw Error('OpenCode 附件临时目录归属无效');
    }
    return realpath(uploadDir);
  }

  async function pruneStagedUploads(root) {
    try {
      const entries = await readdir(root, { withFileTypes: true });
      const now = Date.now();
      const dirs = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const full = join(root, entry.name);
        const info = await stat(full).catch(() => null);
        if (!info) continue;
        dirs.push({ full, mtimeMs: info.mtimeMs });
      }
      dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const [index, item] of dirs.entries()) {
        if (index >= MAX_STAGED_UPLOAD_DIRS || now - item.mtimeMs > MAX_STAGED_UPLOAD_AGE_MS) {
          await rm(item.full, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {}
  }

  async function stageLocalFile(name, base64) {
    const root = await ensurePrivateUploadRoot();
    const dir = join(root, randomUUID());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = join(dir, safeStageName(name));
    await writeFile(filePath, Buffer.from(base64, 'base64'), { mode: 0o600 });
    void pruneStagedUploads(root);
    return filePath;
  }

  async function sendShared(publicId, text, { requestId, signal, pageContext, delivery = 'queue', uploads = [], references = [] } = {}) {
    const context = getBound(publicId);
    const c = context.client;
    const notSubmitted = () => Object.assign(Error('尚未提交'), { code: 'NOT_SUBMITTED' });
    if (signal?.aborted) throw notSubmitted();
    if (!Array.isArray(references) || uploads.length + references.length > FILE_LIMITS.count || new Set(references).size !== references.length) {
      throw Error('附件/引用数量或格式无效');
    }

    const normalized = normalizeUploads(uploads);
    const files = [];
    const stagedPromptFiles = [];
    const receiptFiles = [];
    let totalBytes = 0;

    for (const item of normalized) {
      const parsed = parseDataUrl(item.uri);
      const bytes = parsed ? Buffer.from(parsed.base64, 'base64') : Buffer.alloc(0);
      totalBytes += bytes.length;
      if (totalBytes > FILE_LIMITS.total) throw Error('附件合计不能超过20MiB');
      const ext = extname(item.name).toLowerCase();
      if (parsed) {
        const stagedPath = await stageLocalFile(item.name, parsed.base64);
        stagedPromptFiles.push({
          name: item.name,
          label: attachmentKindLabel(ext, parsed.mime),
          path: stagedPath,
        });
      }
      if (!OFFICE_EXTS.has(ext)) {
        files.push({ uri: item.uri, name: item.name });
      }
      receiptFiles.push({ name: item.name, mime: parsed?.mime || '' });
    }

    for (const refPath of references) {
      const refFile = await readWorkspaceReference(context.directory, refPath);
      const parsed = parseDataUrl(refFile.uri);
      totalBytes += parsed ? Buffer.from(parsed.base64, 'base64').length : 0;
      if (totalBytes > FILE_LIMITS.total) throw Error('附件合计不能超过20MiB');
      const ext = extname(refFile.name).toLowerCase();
      if (OFFICE_EXTS.has(ext)) {
        const absPath = resolve(context.directory, refFile.name);
        stagedPromptFiles.push({ name: refFile.name, label: attachmentKindLabel(ext), path: absPath });
      } else {
        files.push(refFile);
      }
      receiptFiles.push({ name: refFile.name, mime: parsed?.mime || '' });
    }

    if (signal?.aborted) throw notSubmitted();

    let promptText = buildStagedAttachmentHeader(stagedPromptFiles) + text;
    if (pageContext) {
      const page = normalizePageContext(pageContext);
      const instructionValue = codexPageContext(page)['kuaimai.current-page'].value;
      let attachedInstruction = false;
      if (context.instructionsSupported !== false) {
        try {
          await c.putInstruction(context.rawId, PAGE_CONTEXT_KEY, instructionValue, { signal });
          attachedInstruction = true;
        } catch (error) {
          if (error?.status === 404 || error?.status === 405) {
            context.instructionsSupported = false;
          } else if (signal?.aborted) {
            throw notSubmitted();
          }
        }
      }
      if (!attachedInstruction) {
        promptText = wrapOpenCodeFallbackPageContext(promptText, page);
      }
    }

    if (signal?.aborted) throw notSubmitted();
    const deliveryMode = delivery === 'steer' ? 'steer' : 'queue';
    const msgId = 'msg_km_' + String(requestId || randomUUID()).replaceAll('-', '');
    const receipt = await c.prompt(context.rawId, {
      id: msgId,
      text: promptText,
      ...(files.length ? { files } : {}),
      delivery: deliveryMode,
      metadata: { source: 'kmmdtable', requestId, ...(receiptFiles.length ? { kmFiles: receiptFiles } : {}) },
    }, { signal });

    return {
      id: receipt?.id || msgId,
      accepted: true,
      delivery: 'accepted',
      payload: { text, files: receiptFiles },
    };
  }

  async function searchWorkspaceFiles(publicId, query = '') {
    const context = getBound(publicId);
    if (typeof query !== 'string' || query.length > 120 || /[\x00-\x1f]/.test(query)) {
      throw Error('搜索文本无效');
    }
    const entries = await context.client.findFiles({ directory: context.directory, query, type: 'file', limit: 30 });
    const files = [];
    for (const entry of (entries || []).slice(0, 30)) {
      if (entry?.type !== 'file' || typeof entry.path !== 'string') continue;
      try {
        const checked = await workspacePath(context.directory, entry.path);
        files.push({ path: checked.rel });
      } catch {}
    }
    return files;
  }

  async function readToolDetail(publicId, toolId) {
    const context = getBound(publicId);
    let value = details.get(publicId, toolId);
    if (!value) {
      await readShared(publicId);
      assertContext(publicId, context);
      value = details.get(publicId, toolId);
    }
    return value;
  }

  async function readGeneratedImage(publicId, imageId) {
    const context = getBound(publicId);
    let entry = mediaCache.get(publicId)?.get(imageId);
    if (!entry) {
      await readShared(publicId);
      assertContext(publicId, context);
      entry = mediaCache.get(publicId)?.get(imageId);
    }
    if (!entry) return null;
    let bytes;
    let mime = entry.mime || '';
    if (entry.kind === 'base64') {
      bytes = Buffer.from(entry.base64, 'base64');
    } else if (entry.kind === 'hash') {
      const media = await context.client.readMedia(entry.hash);
      bytes = media.bytes;
      mime = media.mime || mime;
    } else {
      return null;
    }
    if (!bytes?.length || bytes.length > MAX_MEDIA_BYTES) return null;
    const detected = detectImageMime(bytes);
    if (!detected) return null;
    return {
      imageId,
      mime: detected || mime,
      base64: bytes.toString('base64'),
    };
  }

  function watch(publicId, onEvent, onState = () => {}) {
    const context = getBound(publicId);
    const c = context.client;
    const control = new AbortController();
    const toolNames = context.contexts;
    let resolveReady;
    let rejectReady;
    const started = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    const timer = setTimeout(() => {
      rejectReady(Error('OpenCode 事件流未就绪'));
      control.abort();
    }, 5000);
    timer.unref?.();

    void (async () => {
      try {
        for await (const event of c.subscribeEvents({ signal: control.signal })) {
          if (control.signal.aborted) break;
          if (event?.type === 'server.connected') {
            clearTimeout(timer);
            resolveReady();
            onState('connected');
            continue;
          }
          const d = event?.data || {};
          if (event?.type === 'session.renamed' && d.sessionID === context.rawId) {
            onEvent({
              id: event.id,
              type: 'session.title.updated',
              created: event.created,
              data: { sessionID: publicId, title: d.title },
            });
            continue;
          }
          if (event?.type === 'permission.asked' && d.sessionID === context.rawId) {
            const approval = approvalFromPermission(d, publicId);
            if (approval) {
              onEvent({
                id: event.id,
                type: 'session.approval.created',
                created: event.created,
                data: { sessionID: publicId, approval },
              });
            }
            continue;
          }
          if (event?.type === 'permission.replied' && d.sessionID === context.rawId) {
            onEvent({
              id: event.id,
              type: 'session.approval.resolved',
              created: event.created,
              data: { sessionID: publicId, id: d.requestID },
            });
            continue;
          }
          if (['form.created', 'form.replied', 'form.cancelled'].includes(event?.type)) {
            if (event.type === 'form.created' && d.form?.sessionID === context.rawId) {
              const question = questionFromForm(d.form, publicId);
              if (question) {
                onEvent({
                  id: event.id,
                  type: 'form.created',
                  created: event.created,
                  data: { sessionID: publicId, question },
                });
              }
            } else if (d.sessionID === context.rawId) {
              onEvent({
                id: event.id,
                type: event.type,
                created: event.created,
                data: { sessionID: publicId, id: d.id },
              });
            }
            continue;
          }
          if (d.sessionID !== context.rawId || event?.type === 'session.reasoning.delta') continue;
          if (event.type === 'session.moved' || event.type === 'session.deleted') {
            onEvent({ id: event.id, type: event.type, created: event.created, data: { sessionID: publicId } });
            control.abort();
            onState('disconnected');
            break;
          }

          const data = { sessionID: publicId };
          for (const key of ['assistantMessageID', 'inboxID', 'ordinal', 'id', 'name']) {
            if (d[key] !== undefined) data[key] = d[key];
          }
          if (event.type === 'session.tool.input.started') {
            toolNames.set(d.id, { name: d.name, policy: detailPolicy(d.name) });
            if (toolNames.size > 100) toolNames.delete(toolNames.keys().next().value);
          }
          if (event.type === 'session.tool.called') {
            const name = toolNames.get(d.id)?.name || '';
            if (name === 'skill') {
              const skill = d.input?.id || d.input?.name;
              if (typeof skill === 'string' && /^[\w-]{1,80}$/.test(skill)) data.publicSkill = skill;
            }
            rememberTool(publicId, { id: d.id, name, input: d.input, status: 'running' });
            data.publicTool = { ...publicToolInfo(name, d.input), hasDetails: true };
          }
          if (event.type === 'session.tool.success' || event.type === 'session.tool.failed') {
            const failed = event.type === 'session.tool.failed';
            const name = toolNames.get(d.id)?.name || '';
            const error = failed ? d.error : undefined;
            rememberTool(publicId, {
              id: d.id,
              name,
              content: d.content,
              error,
              status: failed ? 'failed' : 'completed',
            });
            data.publicResult = { ...publicToolResult(name, { error }), hasDetails: true };
          }
          if (event.type === 'session.text.delta') data.delta = d.delta;
          if (event.type === 'session.text.ended') data.text = d.text;
          if (event.type === 'session.inbox.enqueued' && d.item?.type === 'user') {
            const rawText = cleanUserMessageText(d.item.payload?.text);
            const mappedFiles = mergeUserFiles(publicId, d.inboxID || d.item.id || event.id, d.item.payload?.files, d.item.payload?.metadata?.kmFiles);
            data.item = {
              type: 'user',
              payload: { text: rawText, files: mappedFiles },
              delivery: d.item.delivery,
            };
          }
          onEvent({ id: event.id, type: event.type, created: event.created, data });
        }
        if (!control.signal.aborted) throw Error('OpenCode 事件流已关闭');
      } catch {
        if (!control.signal.aborted) {
          rejectReady(Error('OpenCode 事件流不可达'));
          onState('disconnected');
        }
      } finally {
        clearTimeout(timer);
      }
    })();

    return {
      ready: started,
      close() {
        control.abort();
        clearTimeout(timer);
        rejectReady(Error('OpenCode 订阅已取消'));
      },
    };
  }

  async function interruptShared(publicId) {
    const context = getBound(publicId);
    const res = await context.client.interrupt(context.rawId);
    return { interrupted: res?.interrupted !== false };
  }

  async function removeBridge(publicId) {
    const context = bound.get(publicId);
    if (!context || context.instructionsSupported === false) return;
    await context.client.removeInstruction(context.rawId, PAGE_CONTEXT_KEY).catch(() => {});
  }

  async function close() {
    bound.clear();
    mediaCache.clear();
    current = null;
    await serviceManager?.close?.();
  }

  return {
    descriptor: { id: 'opencode', status: 'native' },
    capabilities: {
      pageContext: true,
      newSession: true,
      workspaceFiles: true,
      attachments: true,
      nativeQuestions: true,
      nativeApprovals: true,
      toolDetails: true,
      toolDetailFetch: true,
      cancelRun: true,
      sharedSession: true,
      nativeEvents: true,
    },
    health,
    listSessions,
    bindSession,
    createSharedSession,
    readShared,
    readToolDetail,
    readGeneratedImage,
    listApprovals,
    respondApproval,
    listQuestions,
    replyQuestion: (id, questionId, answers, opts) => settleQuestion(id, questionId, answers, opts),
    rejectQuestion: (id, questionId, opts) => settleQuestion(id, questionId, null, { ...opts, reject: true }),
    sendShared,
    searchWorkspaceFiles,
    watch,
    interruptShared,
    removeBridge,
    close,
  };
}

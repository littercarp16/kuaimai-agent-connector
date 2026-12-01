const MAX_SSE_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function assertLoopbackUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw Error('OpenCode 服务地址无效'); }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw Error('OpenCode 仅允许连接本机 loopback 服务');
  }
  return parsed.origin;
}

export function basicAuthHeaders(password) {
  if (typeof password !== 'string' || !password) return {};
  return { Authorization: 'Basic ' + Buffer.from('opencode:' + password, 'utf8').toString('base64') };
}

function buildQuery(params = {}) {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    sp.set(key, String(value));
  }
  const str = sp.toString();
  return str ? '?' + str : '';
}

function makeApiError(status, payload, fallback) {
  const msg = typeof payload?.message === 'string' && payload.message.trim()
    ? payload.message.trim()
    : typeof payload?.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : fallback || `OpenCode HTTP ${status}`;
  const err = new Error(msg);
  err.status = status;
  if (typeof payload?._tag === 'string') err._tag = payload._tag;
  else if (typeof payload?.name === 'string') err._tag = payload.name;
  return err;
}

export function createOpenCodeClient({ baseUrl, headers = {}, fetchImpl = globalThis.fetch } = {}) {
  const origin = assertLoopbackUrl(baseUrl);
  const authHeaders = { ...headers };

  async function request(method, path, { query, body, signal, timeoutMs = 10000, expectEmpty = false } = {}) {
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const reqHeaders = { ...authHeaders, Accept: 'application/json' };
    let serialized;
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      serialized = JSON.stringify(body);
    }
    const response = await fetchImpl(origin + path + buildQuery(query), {
      method,
      headers: reqHeaders,
      body: serialized,
      redirect: 'error',
      signal: reqSignal,
    });
    if (response.status === 204 || expectEmpty && response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return undefined;
    }
    const text = await response.text();
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }
    if (!response.ok) {
      throw makeApiError(response.status, parsed, `OpenCode 请求失败 (${response.status})`);
    }
    return parsed;
  }

  async function* subscribeEvents({ signal } = {}) {
    const response = await fetchImpl(origin + '/api/event', {
      method: 'GET',
      headers: { ...authHeaders, Accept: 'text/event-stream' },
      redirect: 'error',
      signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel?.().catch(() => {});
      throw makeApiError(response.status, null, `OpenCode 事件流连接失败 (${response.status})`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer) > MAX_SSE_FRAME_BYTES) {
          throw Error('OpenCode 事件帧超出大小限制');
        }
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const rawFrame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const dataLines = [];
          for (const line of rawFrame.split(/\r?\n/)) {
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('data:')) {
              const payload = line.slice(5);
              dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
            }
          }
          if (!dataLines.length) continue;
          const rawData = dataLines.join('\n').trim();
          if (!rawData) continue;
          let event;
          try { event = JSON.parse(rawData); } catch { continue; }
          yield event;
        }
      }
      buffer += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async function readMedia(hash, { signal, timeoutMs = 10000 } = {}) {
    if (typeof hash !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(hash)) {
      throw Error('媒体标识无效');
    }
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(origin + '/api/experimental/media/' + encodeURIComponent(hash), {
      method: 'GET',
      headers: { ...authHeaders },
      redirect: 'error',
      signal: reqSignal,
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw makeApiError(response.status, null, `读取 OpenCode 媒体失败 (${response.status})`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_MEDIA_BYTES) {
      throw Error('图片大小超出预览限制');
    }
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return { bytes, mime };
  }

  const enc = value => encodeURIComponent(String(value));

  return {
    origin,
    info: opts => request('GET', '/api/info', { timeoutMs: 1500, ...opts }),
    listSessions: (query = {}, opts = {}) => request('GET', '/api/session', { query, ...opts }).then(res => res?.data || []),
    getSession: (sessionID, opts = {}) => request('GET', `/api/session/${enc(sessionID)}`, opts).then(res => res?.data || res),
    createSession: (body, opts = {}) => request('POST', '/api/session', { body, ...opts }).then(res => res?.data || res),
    activeSessions: (opts = {}) => request('GET', '/api/session/active', opts).then(res => res?.data || {}),
    listMessages: (sessionID, query = {}, opts = {}) => request('GET', `/api/session/${enc(sessionID)}/message`, { query, ...opts }).then(res => res?.data || []),
    listInbox: (sessionID, opts = {}) => request('GET', `/api/session/${enc(sessionID)}/inbox`, opts).then(res => res?.data || []),
    prompt: (sessionID, body, opts = {}) => request('POST', `/api/session/${enc(sessionID)}/prompt`, { body, timeoutMs: 15000, ...opts }).then(res => res?.data || res),
    interrupt: (sessionID, opts = {}) => request('POST', `/api/session/${enc(sessionID)}/interrupt`, opts),
    listPermissions: (sessionID, opts = {}) => request('GET', `/api/session/${enc(sessionID)}/permission`, opts).then(res => res?.data || []),
    getPermission: (sessionID, requestID, opts = {}) => request('GET', `/api/session/${enc(sessionID)}/permission/${enc(requestID)}`, opts).then(res => res?.data || res),
    replyPermission: (sessionID, requestID, decision, opts = {}) => request('POST', `/api/session/${enc(sessionID)}/permission/${enc(requestID)}/reply`, { body: { decision }, expectEmpty: true, ...opts }),
    listForms: (sessionID, opts = {}) => request('GET', `/api/session/${enc(sessionID)}/form`, opts).then(res => res?.data || []),
    getForm: (sessionID, formID, opts = {}) => request('GET', `/api/session/${enc(sessionID)}/form/${enc(formID)}`, opts).then(res => res?.data || res),
    replyForm: (sessionID, formID, answer, opts = {}) => request('POST', `/api/session/${enc(sessionID)}/form/${enc(formID)}/reply`, { body: { answer }, expectEmpty: true, ...opts }),
    cancelForm: (sessionID, formID, opts = {}) => request('DELETE', `/api/session/${enc(sessionID)}/form/${enc(formID)}`, { expectEmpty: true, ...opts }),
    findFiles: ({ directory, query = '', type = 'file', limit = 30 } = {}, opts = {}) => {
      const q = { query, type, limit };
      if (directory) q['location[directory]'] = directory;
      return request('GET', '/api/fs/find', { query: q, ...opts }).then(res => res?.data || []);
    },
    putInstruction: (sessionID, key, value, opts = {}) => request('PUT', `/api/experimental/session/${enc(sessionID)}/instructions/entries/${enc(key)}`, { body: { value }, expectEmpty: true, ...opts }),
    removeInstruction: (sessionID, key, opts = {}) => request('DELETE', `/api/experimental/session/${enc(sessionID)}/instructions/entries/${enc(key)}`, { expectEmpty: true, ...opts }),
    readMedia,
    subscribeEvents,
  };
}

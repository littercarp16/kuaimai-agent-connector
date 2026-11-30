import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { FILE_LIMITS, normalizeUploads, workspacePath, readWorkspaceReference } from '../tools/prompt-files.mjs';
import { cleanupStagedFiles, searchDirectoryFiles } from './codex/codex-files.mjs';

const INLINE_IMAGE_URL_MAX_CHARS = 12000000;
const MAX_STAGED_FILES = 100;
const MAX_STAGED_AGE_MS = 24 * 60 * 60 * 1000;

function defaultUploadDir() {
  const suffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(tmpdir(), `kuaimai-qwen-uploads-${suffix}`);
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'attachment')).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').trim();
  const ext = path.extname(base).slice(0, 16);
  const stem = base.slice(0, base.length - ext.length).replace(/^\.+/, '') || 'attachment';
  return stem.slice(0, 120) + ext;
}

function parseDataUri(uri) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(uri || ''));
  if (!match) throw Error('附件数据编码无效');
  return { mime: match[1], bytes: Buffer.from(match[2], 'base64') };
}

async function ensurePrivateUploadDir(target) {
  const dir = path.resolve(target || defaultUploadDir());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) {
      throw Error('附件暂存目录不安全');
    }
    await chmod(dir, 0o700);
  }
  return realpath(dir);
}

async function pruneUploadDir(dir, now = Date.now) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    const cutoff = now() - MAX_STAGED_AGE_MS;
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const info = await lstat(full).catch(() => null);
      if (!info || !info.isFile() || info.isSymbolicLink()) continue;
      if (info.mtimeMs < cutoff) {
        await unlink(full).catch(() => {});
      } else {
        files.push({ full, mtimeMs: info.mtimeMs });
      }
    }
    if (files.length > MAX_STAGED_FILES) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const old of files.slice(0, files.length - MAX_STAGED_FILES)) {
        await unlink(old.full).catch(() => {});
      }
    }
  } catch { /* Opportunistic cleanup must not block sends. */ }
}

async function stageBytes(dir, name, bytes) {
  const safe = sanitizeFileName(name);
  const filePath = path.join(dir, `${randomBytes(8).toString('hex')}-${safe}`);
  await writeFile(filePath, bytes, { mode: 0o600, flag: 'wx' });
  return filePath;
}

export async function buildQwenAttachments({
  uploads = [],
  references = [],
  workspace,
  uploadDir,
  now = Date.now,
} = {}) {
  if (!Array.isArray(uploads) || !Array.isArray(references)) throw Error('附件格式无效');
  if (uploads.length + references.length > FILE_LIMITS.count) throw Error('最多添加5项附件或引用');
  if (references.some(item => typeof item !== 'string' || !item || item.length > 500)) throw Error('工作区引用路径无效');
  const normalizedUploads = normalizeUploads(uploads);
  const attachments = [];
  const stagedPaths = [];
  const fileSummary = [];
  let totalBytes = 0;
  let resolvedUploadDir = null;

  const getUploadDir = async () => {
    if (!resolvedUploadDir) {
      resolvedUploadDir = await ensurePrivateUploadDir(uploadDir);
      void pruneUploadDir(resolvedUploadDir, now);
    }
    return resolvedUploadDir;
  };

  try {
    for (const item of normalizedUploads) {
      const { mime, bytes } = parseDataUri(item.uri);
      totalBytes += bytes.length;
      if (totalBytes > FILE_LIMITS.total) throw Error('附件合计不能超过20MiB');
      const filename = sanitizeFileName(item.name);
      fileSummary.push({ name: item.name, mime });
      if (mime.startsWith('image/')) {
        if (item.uri.length <= INLINE_IMAGE_URL_MAX_CHARS) {
          attachments.push({ type: 'input_image', filename, source: { type: 'url', url: item.uri } });
        } else {
          const dir = await getUploadDir();
          const filePath = await stageBytes(dir, filename, bytes);
          stagedPaths.push(filePath);
          attachments.push({ type: 'input_image', filename, source: { type: 'path', path: filePath } });
        }
      } else {
        const dir = await getUploadDir();
        const filePath = await stageBytes(dir, filename, bytes);
        stagedPaths.push(filePath);
        attachments.push({ type: 'input_file', filename, source: { type: 'path', path: filePath } });
      }
    }

    if (references.length) {
      if (typeof workspace !== 'string' || !workspace.trim()) throw Error('当前千问会话未绑定本地工作目录');
      for (const ref of references) {
        const checked = await workspacePath(workspace, ref);
        const read = await readWorkspaceReference(workspace, ref);
        const { mime, bytes } = parseDataUri(read.uri);
        totalBytes += bytes.length;
        if (totalBytes > FILE_LIMITS.total) throw Error('附件与引用合计不能超过20MiB');
        const filename = sanitizeFileName(path.basename(checked.rel));
        fileSummary.push({ name: checked.rel, mime });
        attachments.push({
          type: mime.startsWith('image/') ? 'input_image' : 'input_file',
          filename,
          source: { type: 'path', path: checked.file },
        });
      }
    }

    return { attachments, stagedPaths, fileSummary };
  } catch (error) {
    await cleanupStagedFiles(stagedPaths);
    throw error;
  }
}

export { cleanupStagedFiles, searchDirectoryFiles };

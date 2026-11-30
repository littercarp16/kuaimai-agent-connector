import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { FILE_LIMITS, normalizeUploads, workspacePath, readWorkspaceReference } from '../../tools/prompt-files.mjs';
import { INLINE_TEXT_MAX_BYTES, cleanupStagedFiles, searchDirectoryFiles } from '../codex/codex-files.mjs';

const PREVIEW_CHARS = 32 * 1024;
const MAX_STAGED_FILES = 100;
const MAX_STAGED_AGE_MS = 24 * 60 * 60 * 1000;

export function defaultWorkBuddyUploadDir() {
  const suffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(tmpdir(), `kuaimai-workbuddy-uploads-${suffix}`);
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'attachment')).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').trim();
  const ext = path.extname(base).slice(0, 16);
  const stem = base.slice(0, base.length - ext.length).replace(/^\.+/, '') || 'attachment';
  return stem.slice(0, 64) + ext;
}

function parseDataUri(uri) {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(uri || ''));
  if (!match) throw Error('附件数据编码无效');
  return { mime: match[1], base64: match[2], bytes: Buffer.from(match[2], 'base64') };
}

function formatAttachmentBlock(kind, name, mime, body) {
  return `【${kind}：${name} (${mime})】\n${body}`;
}

function binaryDocLabel(mime) {
  if (mime === 'application/pdf') return 'PDF';
  if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || mime === 'application/vnd.ms-excel') return 'Excel';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'Word';
  return '文件';
}

async function ensurePrivateUploadDir(target) {
  const dir = path.resolve(target || defaultWorkBuddyUploadDir());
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

export async function buildWorkBuddyAttachments({
  uploads = [],
  references = [],
  workspace,
  supportsImage = false,
  uploadDir,
  now = Date.now,
} = {}) {
  if (!Array.isArray(uploads) || !Array.isArray(references)) throw Error('附件格式无效');
  if (uploads.length + references.length > FILE_LIMITS.count) throw Error('最多添加5项附件或引用');
  if (references.some(item => typeof item !== 'string' || !item || item.length > 500)) throw Error('工作区引用路径无效');
  const normalizedUploads = normalizeUploads(uploads);
  const blocks = [];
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
      const { mime, base64, bytes } = parseDataUri(item.uri);
      totalBytes += bytes.length;
      if (totalBytes > FILE_LIMITS.total) throw Error('附件合计不能超过20MiB');
      fileSummary.push({ name: item.name, mime });
      if (mime.startsWith('image/')) {
        if (supportsImage) {
          blocks.push({ type: 'image', mimeType: mime, data: base64 });
        } else {
          const dir = await getUploadDir();
          const filePath = await stageBytes(dir, item.name, bytes);
          stagedPaths.push(filePath);
          blocks.push({ type: 'text', text: formatAttachmentBlock('快麦附件', item.name, mime, `图片附件已保存到本地路径：${filePath}`) });
        }
      } else if (mime === 'text/plain') {
        const content = bytes.toString('utf8');
        if (bytes.length <= INLINE_TEXT_MAX_BYTES) {
          blocks.push({ type: 'text', text: formatAttachmentBlock('快麦附件', item.name, mime, content) });
        } else {
          const dir = await getUploadDir();
          const filePath = await stageBytes(dir, item.name, bytes);
          stagedPaths.push(filePath);
          const body = `文件较大（${bytes.length} 字节），已保存到本地路径：${filePath}\n\n前 ${PREVIEW_CHARS} 字符预览：\n${content.slice(0, PREVIEW_CHARS)}`;
          blocks.push({ type: 'text', text: formatAttachmentBlock('快麦附件', item.name, mime, body) });
        }
      } else {
        const dir = await getUploadDir();
        const filePath = await stageBytes(dir, item.name, bytes);
        stagedPaths.push(filePath);
        const body = `${binaryDocLabel(mime)} 附件（${bytes.length} 字节），已保存到本地路径：${filePath}`;
        blocks.push({ type: 'text', text: formatAttachmentBlock('快麦附件', item.name, mime, body) });
      }
    }

    for (const ref of references) {
      const checked = await workspacePath(workspace, ref);
      const read = await readWorkspaceReference(workspace, ref);
      const { mime, base64, bytes } = parseDataUri(read.uri);
      totalBytes += bytes.length;
      if (totalBytes > FILE_LIMITS.total) throw Error('附件与引用合计不能超过20MiB');
      fileSummary.push({ name: checked.rel, mime });
      if (mime.startsWith('image/')) {
        if (supportsImage) {
          blocks.push({ type: 'image', mimeType: mime, data: base64 });
        } else {
          blocks.push({ type: 'text', text: formatAttachmentBlock('工作区文件', checked.rel, mime, `工作区图片路径：${checked.file}`) });
        }
      } else if (mime === 'text/plain') {
        const content = bytes.toString('utf8');
        if (bytes.length <= INLINE_TEXT_MAX_BYTES) {
          blocks.push({ type: 'text', text: formatAttachmentBlock('工作区文件', checked.rel, mime, `工作区相对路径：${checked.rel}\n\n${content}`) });
        } else {
          blocks.push({ type: 'text', text: formatAttachmentBlock('工作区文件', checked.rel, mime, `工作区相对路径：${checked.rel}（共 ${bytes.length} 字节，超出直接内联上限，请直接读取该工作区文件）\n\n前 ${PREVIEW_CHARS} 字符预览：\n${content.slice(0, PREVIEW_CHARS)}`) });
        }
      } else {
        blocks.push({ type: 'text', text: formatAttachmentBlock('工作区文件', checked.rel, mime, `工作区 ${binaryDocLabel(mime)} 文件：${checked.rel}（${bytes.length} 字节）`) });
      }
    }

    return { blocks, stagedPaths, fileSummary };
  } catch (error) {
    await cleanupStagedFiles(stagedPaths);
    throw error;
  }
}

export { cleanupStagedFiles, searchDirectoryFiles };

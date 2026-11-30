import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeUploads } from '../../src/tools/prompt-files.mjs';
import { buildCodexInput, cleanupStagedFiles, parseAttachmentBlock, searchDirectoryFiles } from '../../src/adapters/codex/codex-files.mjs';
import { buildWorkBuddyAttachments } from '../../src/adapters/workbuddy/workbuddy-files.mjs';
import { buildQwenAttachments } from '../../src/adapters/qwenwork-files.mjs';

const ZIP_SAMPLE = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(32, 0x41)]);
const OLE2_SAMPLE = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(32, 0x42)]);
const CSV_SAMPLE = Buffer.from('sku,qty\nA001,12\n', 'utf8');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLS_MIME = 'application/vnd.ms-excel';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

test('prompt-files and all three Agent file builders support .xlsx, .xls, .docx, and .csv safely', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'office-ws-')));
  const uploadDir = await realpath(await mkdtemp(join(tmpdir(), 'office-up-')));
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
    await rm(uploadDir, { recursive: true, force: true });
  });

  await writeFile(join(workspace, 'sales.xlsx'), ZIP_SAMPLE);
  await writeFile(join(workspace, 'legacy.xls'), OLE2_SAMPLE);
  await writeFile(join(workspace, 'spec.docx'), ZIP_SAMPLE);
  await writeFile(join(workspace, 'orders.csv'), CSV_SAMPLE);

  // 1) normalizeUploads accepts valid .xlsx/.xls/.docx/.csv (including Windows .csv reported as vnd.ms-excel)
  const normalized = normalizeUploads([
    { name: 'sales.xlsx', mime: XLSX_MIME, base64: ZIP_SAMPLE.toString('base64') },
    { name: 'legacy.xls', mime: XLS_MIME, base64: OLE2_SAMPLE.toString('base64') },
    { name: 'spec.docx', mime: DOCX_MIME, base64: ZIP_SAMPLE.toString('base64') },
    { name: 'orders.csv', mime: XLS_MIME, base64: CSV_SAMPLE.toString('base64') },
  ]);
  assert.equal(normalized.length, 4);
  assert.ok(normalized[0].uri.startsWith(`data:${XLSX_MIME};base64,`));
  assert.ok(normalized[1].uri.startsWith(`data:${XLS_MIME};base64,`));
  assert.ok(normalized[2].uri.startsWith(`data:${DOCX_MIME};base64,`));
  assert.ok(normalized[3].uri.startsWith('data:text/plain;base64,'));

  // Reject spoofed bytes and macro-enabled .xlsm
  assert.throws(() => normalizeUploads([{ name: 'fake.xlsx', mime: XLSX_MIME, base64: Buffer.from('<html>bad</html>').toString('base64') }]));
  assert.throws(() => normalizeUploads([{ name: 'fake.xls', mime: XLS_MIME, base64: Buffer.from('not-ole2-content').toString('base64') }]));
  assert.throws(() => normalizeUploads([{ name: 'macro.xlsm', mime: 'application/vnd.ms-excel.sheet.macroEnabled.12', base64: ZIP_SAMPLE.toString('base64') }]));

  // 2) Workspace @ search finds all 4 formats
  const found = (await searchDirectoryFiles(workspace, '')).map(item => item.path).sort();
  assert.deepEqual(found, ['legacy.xls', 'orders.csv', 'sales.xlsx', 'spec.docx']);

  const uploads = [
    { name: 'sales.xlsx', mime: XLSX_MIME, base64: ZIP_SAMPLE.toString('base64') },
    { name: 'legacy.xls', mime: XLS_MIME, base64: OLE2_SAMPLE.toString('base64') },
    { name: 'spec.docx', mime: DOCX_MIME, base64: ZIP_SAMPLE.toString('base64') },
    { name: 'orders.csv', mime: 'text/plain', base64: CSV_SAMPLE.toString('base64') },
  ];

  // 3) Codex builds staged Excel/Word attachments and parses the 71-char .docx attachment header cleanly
  const codex = await buildCodexInput({ text: '分析表格和文档', uploads, references: ['sales.xlsx'], directory: workspace, uploadDir });
  assert.equal(codex.fileSummary.length, 5);
  assert.match(codex.input[1].text, /Excel 附件/);
  assert.match(codex.input[2].text, /Excel 附件/);
  assert.match(codex.input[3].text, /Word 附件/);
  assert.deepEqual(parseAttachmentBlock(codex.input[3].text), { kind: '快麦附件', name: 'spec.docx', mime: DOCX_MIME });
  assert.match(codex.input[4].text, /sku,qty/);
  assert.match(codex.input[5].text, /工作区 Excel 文件：sales\.xlsx/);
  await cleanupStagedFiles(codex.stagedPaths);

  // 4) WorkBuddy builds staged Excel/Word attachments cleanly
  const wb = await buildWorkBuddyAttachments({ uploads, references: ['spec.docx'], workspace, uploadDir });
  assert.equal(wb.fileSummary.length, 5);
  assert.match(wb.blocks[0].text, /Excel 附件/);
  assert.match(wb.blocks[1].text, /Excel 附件/);
  assert.match(wb.blocks[2].text, /Word 附件/);
  assert.match(wb.blocks[4].text, /工作区 Word 文件：spec\.docx/);
  await cleanupStagedFiles(wb.stagedPaths);

  // 5) QwenWork builds native input_file path attachments for all 4 formats
  const qwen = await buildQwenAttachments({ uploads, references: ['legacy.xls'], workspace, uploadDir });
  assert.equal(qwen.attachments.length, 5);
  for (const att of qwen.attachments) {
    assert.equal(att.type, 'input_file');
    assert.equal(att.source.type, 'path');
    assert.equal((await stat(att.source.path)).isFile(), true);
  }
  await cleanupStagedFiles(qwen.stagedPaths);
});

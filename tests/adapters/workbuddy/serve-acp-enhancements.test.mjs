import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkBuddyServeSession } from '../../../src/adapters/workbuddy/serve-acp.mjs';
import { createProjection } from '../../../src/session/shared-state.mjs';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8X8AAAAASUVORK5CYII=';

test('WorkBuddy ACP projects thinking/tools with redacted details, supports cancel, attachments, workspace search, and workspace Read/Glob approvals', { timeout: 10000 }, async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'wb-enhance-')));
  await mkdir(join(workspace, 'src'), { recursive: true });
  await writeFile(join(workspace, 'src', 'app.vue'), '<template><div>hello</div></template>');
  await writeFile(join(workspace, '.env'), 'SECRET=topsecret');
  const sessionId = 'enhance-session';
  let stream, notificationsStream, rpcId, lastPrompt, cancelCalls = 0, approvalDecision;
  const frame = (res, message) => res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n\n');

  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end();
    if (req.method === 'GET') {
      notificationsStream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    if (req.url.endsWith('/connect')) {
      return res.end(JSON.stringify({ connectionId: 'conn-1', sessionToken: 'tok-1' }));
    }
    if (msg.method === 'session/cancel') {
      cancelCalls++;
      assert.equal(msg.id, undefined);
      assert.equal(msg.params?.sessionId, sessionId);
      if (stream && !stream.writableEnded) {
        frame(stream, { id: rpcId, result: { stopReason: 'cancelled' } });
        stream.end();
      }
      return res.writeHead(202).end();
    }
    if (msg.method === 'session/prompt') {
      stream = res;
      rpcId = msg.id;
      lastPrompt = msg.params.prompt;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      return;
    }
    if (msg.result) {
      approvalDecision = msg.result.outcome;
      return res.writeHead(202).end();
    }
    const result = msg.method === 'initialize'
      ? { agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true, image: true } } }
      : { sessionId };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  let adapter;
  t.after(async () => {
    await adapter?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
  });

  adapter = await openWorkBuddyServeSession({
    endpoint: 'http://127.0.0.1:' + server.address().port,
    password: 'fixture-password-1234',
    workspace,
    title: '新建 CLI 会话',
    approvalFile: join(workspace, 'draft.html'),
    managedBash: true,
  });

  assert.equal(adapter.capabilities.attachments, true);
  assert.equal(adapter.capabilities.workspaceFiles, true);
  assert.equal(adapter.capabilities.toolDetailFetch, true);
  assert.equal(adapter.capabilities.cancelRun, true);

  const [{ id }] = await adapter.listSessions();

  // 1) Workspace @ search finds src/app.vue and excludes .env
  const files = await adapter.searchWorkspaceFiles(id, 'app');
  assert.deepEqual(files.map(f => f.path), ['src/app.vue']);
  const secretSearch = await adapter.searchWorkspaceFiles(id, 'env');
  assert.deepEqual(secretSearch, []);

  // 2) Send with image upload + text upload + workspace @ reference
  const projection = createProjection(id);
  let turnDone = Promise.withResolvers();
  let approvalReady = Promise.withResolvers();
  const titleUpdates = [];
  let asyncTitleReady = Promise.withResolvers();
  adapter.watch(id, event => {
    projection.accept(event);
    if (event.type === 'session.title.updated') {
      titleUpdates.push(event.data.title);
      if (event.data.title === '柯基背景换天空蓝') asyncTitleReady.resolve(event.data.title);
    }
    if (event.type === 'session.approval.created') approvalReady.resolve(event.data.approval);
    if (['session.execution.succeeded', 'session.execution.interrupted'].includes(event.type)) turnDone.resolve(event.type);
  }, () => {});

  const receipt = await adapter.sendShared(id, '帮我参考截图和源码修改页面', {
    requestId: 'req-attach-1',
    uploads: [
      { name: 'design.png', mime: 'image/png', base64: TINY_PNG_BASE64 },
      { name: 'notes.txt', mime: 'text/plain', base64: Buffer.from('字段说明: 销售额').toString('base64') },
    ],
    references: ['src/app.vue'],
  });
  assert.equal(receipt.accepted, true);
  assert.equal(lastPrompt[0].type, 'text');
  assert.equal(lastPrompt[1].type, 'image');
  assert.equal(lastPrompt[1].mimeType, 'image/png');
  assert.equal(lastPrompt[1].data, TINY_PNG_BASE64);
  assert.equal(lastPrompt[2].type, 'text');
  assert.match(lastPrompt[2].text, /notes\.txt/);
  assert.match(lastPrompt[2].text, /字段说明: 销售额/);
  assert.equal(lastPrompt[3].type, 'text');
  assert.match(lastPrompt[3].text, /src\/app\.vue/);

  // 3) Emit thought chunk (private text must NOT leak), tool_call, tool_call_update, workspace Read approval, and assistant text
  frame(stream, {
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_REASONING_DO_NOT_LEAK' } } },
  });
  frame(stream, {
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-read-1',
        title: 'Read',
        status: 'in_progress',
        rawInput: { file_path: join(workspace, 'src', 'app.vue') },
        _meta: { 'codebuddy.ai/toolName': 'Read' },
      },
    },
  });
  frame(stream, {
    method: 'session/request_permission',
    id: 91,
    params: {
      sessionId,
      options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'reject' }],
      toolCall: {
        toolCallId: 'call-read-1',
        _meta: { 'codebuddy.ai/toolName': 'Read' },
        rawInput: { file_path: join(workspace, 'src', 'app.vue') },
        locations: [{ path: join(workspace, 'src', 'app.vue') }],
      },
    },
  });
  const wsApproval = await approvalReady.promise;
  assert.equal(wsApproval.command, join(workspace, 'src', 'app.vue'));
  await adapter.respondApproval(id, wsApproval.id, 'accept');
  assert.deepEqual(approvalDecision, { outcome: 'selected', optionId: 'once' });

  frame(stream, {
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-read-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'read ok token=sk-123456789012345678901234567890' } }],
        _meta: { 'codebuddy.ai/toolName': 'Read' },
      },
    },
  });
  frame(stream, {
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成修改。' } } },
  });
  frame(stream, { id: rpcId, result: { stopReason: 'end_turn' } });
  stream.end();

  assert.equal(await turnDone.promise, 'session.execution.succeeded');
  assert.ok(!JSON.stringify(projection.value).includes('PRIVATE_REASONING_DO_NOT_LEAK'));
  const thinking = projection.value.activities.find(a => a.kind === 'thinking');
  assert.ok(thinking);
  assert.equal(thinking.status, 'completed');
  const toolAct = projection.value.activities.find(a => a.kind === 'tool' && a.toolName === 'Read');
  assert.ok(toolAct);
  assert.equal(toolAct.status, 'completed');
  assert.equal(toolAct.hasDetails, true);
  assert.match(toolAct.summary, /src\/app\.vue/);

  // Tool detail is readable and redacted
  const detail = await adapter.readToolDetail(id, toolAct.id.slice(5));
  assert.ok(detail);
  assert.equal(detail.status, 'completed');
  assert.equal(detail.result.available, true);
  assert.ok(!detail.result.text.includes('sk-123456789012345678901234567890'));

  // 3.5) DeferExecuteTool (e.g. ImageEdit) surfaces a one-time web approval instead of cancelling
  turnDone = Promise.withResolvers();
  approvalReady = Promise.withResolvers();
  await adapter.sendShared(id, '天空蓝（保留海边氛围）', { requestId: 'req-defer-1' });
  frame(stream, {
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-defer-1',
        title: 'DeferExecuteTool',
        status: 'in_progress',
        rawInput: { toolName: 'ImageEdit', params: { prompt: '把背景改成天空蓝' } },
        _meta: { 'codebuddy.ai/toolName': 'DeferExecuteTool' },
      },
    },
  });
  frame(stream, {
    method: 'session/request_permission',
    id: 92,
    params: {
      sessionId,
      options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'reject' }],
      toolCall: {
        toolCallId: 'call-defer-1',
        _meta: { 'codebuddy.ai/toolName': 'DeferExecuteTool' },
        rawInput: { toolName: 'ImageEdit', params: { prompt: '把背景改成天空蓝' } },
      },
    },
  });
  const deferApproval = await approvalReady.promise;
  assert.match(deferApproval.title, /ImageEdit/);
  assert.match(deferApproval.command, /把背景改成天空蓝/);
  await adapter.respondApproval(id, deferApproval.id, 'accept');
  await mkdir(join(workspace, 'generated-images'), { recursive: true });
  const generatedPath = join(workspace, 'generated-images', 'corgi-blue.png');
  await writeFile(generatedPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
  frame(stream, {
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-defer-1',
        status: 'completed',
        content: [{
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({ type: 'image_gen_tool_result', status: 'completed', images: [{ localPath: generatedPath }] }),
          },
        }],
      },
    },
  });
  // Large (>1 MiB) ViewImage SSE frame with inline base64 must not fail the turn
  frame(stream, {
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-view-1',
        title: 'ViewImage',
        status: 'in_progress',
        rawInput: { image_path: generatedPath },
        _meta: { 'codebuddy.ai/toolName': 'ViewImage' },
      },
    },
  });
  frame(stream, {
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-view-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'A'.repeat(1400 * 1024) } }],
      },
    },
  });
  frame(stream, { id: rpcId, result: { stopReason: 'end_turn' } });
  stream.end();
  assert.equal(await turnDone.promise, 'session.execution.succeeded');
  const deferAct = projection.value.activities.find(a => a.kind === 'tool' && a.toolName === 'image_generation');
  assert.ok(deferAct);
  assert.match(deferAct.summary, /ImageEdit/);
  const imageId = deferAct.id.slice(5);
  const generatedMedia = await adapter.readGeneratedImage(id, imageId);
  assert.equal(generatedMedia?.imageId, imageId);
  assert.equal(generatedMedia?.mime, 'image/png');
  assert.equal(generatedMedia?.base64, TINY_PNG_BASE64);
  const generatedDetail = await adapter.readToolDetail(id, imageId);
  assert.deepEqual(generatedDetail?.image, { mime: 'image/png', base64: TINY_PNG_BASE64 });
  const viewAct = projection.value.activities.find(a => a.kind === 'tool' && a.toolName === 'ViewImage');
  assert.ok(viewAct);
  assert.equal(viewAct.status, 'completed');
  assert.equal(viewAct.summary, 'corgi-blue.png');

  // 4) Native interruptShared cancels active turn cleanly via session/cancel
  turnDone = Promise.withResolvers();
  await adapter.sendShared(id, '执行一个长任务', { requestId: 'req-cancel-1' });
  const cancelReceipt = await adapter.interruptShared(id);
  assert.equal(cancelReceipt.interrupted, true);
  assert.equal(cancelCalls, 1);
  assert.equal(await turnDone.promise, 'session.execution.interrupted');
  assert.equal(projection.value.status, 'interrupted');
  assert.equal(projection.value.interruptionCode, null);

  // 5) First prompt updates default title, and async session_info_update strips <image_local_path>
  assert.ok(titleUpdates.includes('帮我参考截图和源码修改页面'));
  frame(notificationsStream, {
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'session_info_update', title: '柯基背景换天空蓝 <image_local_path>/tmp/fake.webp' },
    },
  });
  assert.equal(await asyncTitleReady.promise, '柯基背景换天空蓝');
  assert.equal((await adapter.bindSession(id)).title, '柯基背景换天空蓝');
});

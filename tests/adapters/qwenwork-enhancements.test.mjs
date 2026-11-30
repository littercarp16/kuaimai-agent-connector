import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createQwenWorkAdapter } from '../../src/adapters/qwenwork.mjs';
import { createProjection } from '../../src/session/shared-state.mjs';
import { qwenPagePrompt, qwenUserText } from '../../src/protocol/qwen-page-context.mjs';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8X8AAAAASUVORK5CYII=';

test('千问办公支持附件上传、@工作区文件搜索、工具活动与脱敏详情、任务取消及会话元数据', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'km-qwen-enhance-'));
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'km-qwen-ws-')));
  await mkdir(join(workspace, 'src'), { recursive: true });
  await writeFile(join(workspace, 'src', 'dashboard.vue'), '<template><h1>看板</h1></template>');
  await writeFile(join(workspace, '.env'), 'API_KEY=secret');

  const instance = 'a'.repeat(32);
  const session = {
    session_id: 'qwen-enh-1',
    title: '千问页面协作',
    workspace,
    project_name: 'km-demo',
    updated_at: 1795900000000,
  };
  const submissions = [];
  const cancelCalls = [];
  let createdTitle = '';
  let activeTask = null;
  let taskEvents = [];
  let taskTerminal = false;
  let taskStatus = 'running';

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { method, params } = JSON.parse(Buffer.concat(chunks));
    let data;
    if (method === 'desktop.status') {
      data = {
        protocol: 'qwenwork.desktop.v1',
        authenticated: true,
        app: { version: '2.1.0' },
        features: { session_history: true, task_events: true, task_execution: true, single_action_response: true },
      };
    } else if (method === 'session.list') {
      data = { sessions: [session] };
    } else if (method === 'session.create') {
      createdTitle = params.title;
      data = { session: { session_id: 'qwen-created-1', title: params.title, workspace } };
    } else if (method === 'session.get') {
      data = { session, task: activeTask };
    } else if (method === 'session.history') {
      data = {
        messages: [
          {
            id: 'u-hist-1',
            role: 'user',
            parts: [
              { type: 'text', text: '看看这张图' },
              { type: 'data-image', data: { filename: 'shot.png', mediaType: 'image/png' } },
            ],
          },
        ],
      };
    } else if (method === 'task.submit') {
      submissions.push(params);
      activeTask = { task_id: params.request_id, session_id: session.session_id, turn_id: 'turn-1', status: 'running' };
      data = activeTask;
    } else if (method === 'task.events') {
      const after = params.after || 0;
      const sliced = taskEvents.filter(e => e.sequence > after);
      const nextCursor = sliced.at(-1)?.sequence ?? after;
      data = {
        session_id: session.session_id,
        task_id: params.task_id,
        turn_id: 'turn-1',
        status: taskStatus,
        terminal: taskTerminal,
        answer: taskTerminal ? '已完成修改' : '',
        events: sliced,
        next_cursor: nextCursor,
        last_sequence: taskEvents.at(-1)?.sequence ?? 0,
      };
    } else if (method === 'task.cancel') {
      cancelCalls.push(params);
      taskStatus = 'cancelled';
      taskTerminal = true;
      activeTask = null;
      data = { task_id: params.task_id, session_id: session.session_id, status: 'cancelled', cancelled: true };
    } else {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Qwenwork-Instance': instance });
    res.end(JSON.stringify({ ok: true, data }));
  });

  const adapter = createQwenWorkAdapter({ controlDir: directory });
  t.after(async () => {
    adapter.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await mkdir(join(directory, instance));
  await writeFile(join(directory, instance, 'token'), 'b'.repeat(64), { mode: 0o600 });
  await writeFile(join(directory, 'endpoint.json'), JSON.stringify({
    protocol: 'qwenwork.desktop.v1',
    port: server.address().port,
    instance_id: instance,
  }), { mode: 0o600 });

  assert.equal((await adapter.health()).ready, true);
  assert.equal(adapter.capabilities.attachments, true);
  assert.equal(adapter.capabilities.workspaceFiles, true);
  assert.equal(adapter.capabilities.toolDetailFetch, true);
  assert.equal(adapter.capabilities.cancelRun, true);

  // 1) Session metadata includes projectName & updatedAt; created session omits title for native auto-title
  const [listed] = await adapter.listSessions();
  assert.equal(listed.projectName, 'km-demo');
  assert.equal(listed.updatedAt, 1795900000000);
  const created = await adapter.createSharedSession();
  assert.equal(createdTitle, undefined);
  assert.equal(created.title, '千问办公会话');

  // 2) Workspace @ search finds dashboard.vue and excludes .env
  const matches = await adapter.searchWorkspaceFiles(listed.id, 'dash');
  assert.deepEqual(matches.map(m => m.path), ['src/dashboard.vue']);
  assert.deepEqual(await adapter.searchWorkspaceFiles(listed.id, 'env'), []);

  // 3) History preserves user attachment summaries
  const initialShared = await adapter.readShared(listed.id);
  assert.deepEqual(initialShared.messages[0].files, [{ name: 'shot.png', mime: 'image/png' }]);

  // 4) Send with image upload + text upload + workspace reference, observe tool events & redacted tool detail
  const projection = createProjection(listed.id);
  const toolCompleted = Promise.withResolvers();
  const titleUpdated = Promise.withResolvers();
  const observedTitles = [];
  const watcher = adapter.watch(listed.id, event => {
    projection.accept(event);
    if (event.type === 'session.tool.success') toolCompleted.resolve();
    if (event.type === 'session.title.updated') {
      observedTitles.push(event.data.title);
      if (event.data.title === '页面源码与截图改造') titleUpdated.resolve(event.data.title);
    }
  }, () => {});
  await watcher.ready;

  const reqId = randomUUID();
  const receipt = await adapter.sendShared(listed.id, '参考截图和源码更新页面', {
    requestId: reqId,
    uploads: [
      { name: 'ui.png', mime: 'image/png', base64: TINY_PNG_BASE64 },
      { name: 'spec.txt', mime: 'text/plain', base64: Buffer.from('需求说明').toString('base64') },
    ],
    references: ['src/dashboard.vue'],
  });
  assert.equal(receipt.accepted, true);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].attachments.length, 3);
  assert.equal(submissions[0].attachments[0].type, 'input_image');
  assert.equal(submissions[0].attachments[0].source.type, 'url');
  assert.equal(submissions[0].attachments[1].type, 'input_file');
  assert.equal(submissions[0].attachments[1].source.type, 'path');
  assert.equal((await stat(submissions[0].attachments[1].source.path)).isFile(), true);
  assert.equal(submissions[0].attachments[2].type, 'input_file');
  assert.equal(submissions[0].attachments[2].source.path, join(workspace, 'src', 'dashboard.vue'));

  taskEvents = [
    { sequence: 1, event: { type: 'turn.started', turnId: 'turn-1', assistantMessageId: 'turn-1' } },
    { sequence: 2, event: { type: 'tool.started', turnId: 'turn-1', call: { id: 'tc-think', name: 'Thinking' } } },
    { sequence: 3, event: { type: 'tool.completed', turnId: 'turn-1', callId: 'tc-think' } },
    { sequence: 4, event: { type: 'tool.started', turnId: 'turn-1', call: { id: 'tc-bash', name: 'mcp__qw-builtin__mcp__workspace__bash', input: { command: 'ls -la' } } } },
    { sequence: 5, event: { type: 'tool.completed', turnId: 'turn-1', callId: 'tc-bash', output: 'ok' } },
    { sequence: 6, event: { type: 'tool.started', turnId: 'turn-1', call: { id: 'tc-1', name: 'Read', input: { file_path: join(workspace, 'src', 'dashboard.vue') } } } },
    { sequence: 7, event: { type: 'tool.completed', turnId: 'turn-1', callId: 'tc-1', output: 'ok token=sk-987654321098765432109876543210' } },
  ];
  await toolCompleted.promise;

  const thinkingAct = projection.value.activities.find(a => a.kind === 'thinking');
  assert.ok(thinkingAct);
  assert.equal(thinkingAct.status, 'completed');
  const bashAct = projection.value.activities.find(a => a.kind === 'tool' && a.toolName === 'bash');
  assert.ok(bashAct);
  assert.match(bashAct.summary, /ls/);

  const toolAct = projection.value.activities.find(a => a.kind === 'tool' && a.toolName === 'Read');
  assert.ok(toolAct);
  assert.equal(toolAct.status, 'completed');
  assert.equal(toolAct.hasDetails, true);
  assert.match(toolAct.summary, /src\/dashboard\.vue/);

  const detail = await adapter.readToolDetail(listed.id, toolAct.id.slice(5));
  assert.ok(detail);
  assert.equal(detail.result.available, true);
  assert.ok(!detail.result.text.includes('sk-987654321098765432109876543210'));

  // 4.5) Host terminal command approval is surfaced cleanly to web approvals
  activeTask = {
    ...activeTask,
    status: 'waiting_for_input',
    actions: [
      {
        action_id: 'QxcHostShell_1',
        kind: 'permission',
        tool_name: 'Bash',
        input: {
          command: 'npx --yes kuaimai-agent-connector@latest status',
          cwd: workspace,
          justification: '是否允许在本机查询快麦 Agent 连接器的连接状态？',
          sandbox_permissions: 'require_escalated',
          description: 'Run outside sandbox',
        },
        decisions: ['approve', 'deny'],
      },
    ],
  };
  const approvals = await adapter.listApprovals(listed.id);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].kind, 'command');
  assert.equal(approvals[0].command, 'npx --yes kuaimai-agent-connector@latest status');
  assert.equal(approvals[0].cwd, workspace);
  assert.match(approvals[0].title, /本机执行终端命令/);
  assert.match(approvals[0].description, /查询快麦 Agent 连接器/);

  // 4.6) Title sync ignores raw page-context envelope fallback and picks up generated native title
  session.title = '【绫通页面协作上下文 v2】 {"pageId":1}';
  await new Promise(resolve => setTimeout(resolve, 260));
  assert.equal(observedTitles.some(t => t.includes('绫通页面协作上下文')), false);
  session.title = '页面源码与截图改造';
  assert.equal(await titleUpdated.promise, '页面源码与截图改造');

  // 5) Native interruptShared cancels running task via task.cancel
  const cancelled = await adapter.interruptShared(listed.id);
  assert.equal(cancelled.interrupted, true);
  assert.deepEqual(cancelCalls, [{ task_id: reqId }]);

  // 6) qwenUserText unwraps page context even when QwenWork prepends @[file:local:...] attachment markers
  const envelope = qwenPagePrompt('这个文件有多少条数据', {
    appId: '925',
    pageId: '20',
    pageName: '页面 3',
    draftVersionNo: 1,
    webOrigin: 'http://local.lt.com:8251',
  });
  assert.equal(qwenUserText('@[file:local:/tmp/sample.xlsx]\n' + envelope), '这个文件有多少条数据');
  assert.equal(qwenUserText('@[file:local:/tmp/sample.xlsx]\n纯附件提问'), '纯附件提问');

  // 7) Promoting cumulative assistant text moves the final answer below subsequent tool calls in timeline
  const orderProj = createProjection('ses_order_1');
  orderProj.accept({ id: 'o1', type: 'session.text.updated', data: { sessionID: 'ses_order_1', assistantMessageID: 'm1', ordinal: 0, text: '先检查文件' } });
  orderProj.accept({ id: 'o2', type: 'session.tool.input.started', data: { sessionID: 'ses_order_1', id: 't1', name: 'bash', assistantMessageID: 'm1' } });
  orderProj.accept({ id: 'o3', type: 'session.tool.success', data: { sessionID: 'ses_order_1', id: 't1', publicResult: { detail: 'ok' } } });
  assert.equal(orderProj.value.timeline.at(-1).id, 'tool:t1');
  orderProj.accept({ id: 'o4', type: 'session.text.updated', data: { sessionID: 'ses_order_1', assistantMessageID: 'm1', ordinal: 0, text: '先检查文件\n\n共有 14 条数据', promote: true } });
  assert.equal(orderProj.value.timeline.at(-1).id, 'm1');
  assert.equal(orderProj.value.timeline.at(-1).kind, 'message');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createSharedHub } from '../../src/session/shared-hub.mjs';
import { fixture, THREAD, turn, until } from '../fixtures/codex-fixture.mjs';

test('shared hub updates session title live on session.title.updated and notifies binding observers', async () => {
  let emitEvent = null;
  let changeCount = 0;
  let sessionChangeCount = 0;
  const session = { id: 'ses_demo_1', provider: 'workbuddy', title: '新建 CLI 会话' };
  const adapter = {
    async bindSession() { return { ...session }; },
    async readShared() { return { messages: [], activities: [], status: 'idle', approvals: [], questions: [] }; },
    watch(_id, onEvent, onState) {
      emitEvent = onEvent;
      queueMicrotask(() => onState('connected'));
      return { ready: Promise.resolve(), close() {} };
    },
  };

  const hub = createSharedHub({
    adapter,
    session,
    onChange() { changeCount++; },
    onSessionChange() { sessionChangeCount++; },
  });

  await hub.start();
  assert.equal(hub.session.title, '新建 CLI 会话');
  const changesBefore = changeCount;

  emitEvent({ id: 'ev-1', type: 'session.title.updated', data: { sessionID: session.id, title: '  柯基背景\n改天空蓝  ' } });
  assert.equal(hub.session.title, '柯基背景 改天空蓝');
  assert.equal(changeCount, changesBefore + 1);
  assert.equal(sessionChangeCount, 1);

  // Duplicate title does not trigger redundant updates
  emitEvent({ id: 'ev-2', type: 'session.title.updated', data: { sessionID: session.id, title: '柯基背景 改天空蓝' } });
  assert.equal(changeCount, changesBefore + 1);
  assert.equal(sessionChangeCount, 1);

  // Secrets in titles are redacted before broadcast
  emitEvent({ id: 'ev-3', type: 'session.title.updated', data: { sessionID: session.id, title: '调试 token=sk-123456789012345678901234567890' } });
  assert.ok(!hub.session.title.includes('sk-123456789012345678901234567890'));

  await hub.close();
});

test('Codex adapter syncs session title from first prompt and thread/name/updated through shared hub', async t => {
  const f = await fixture(t);
  f.thread.name = '';
  f.thread.preview = '';
  const session = await f.bind();
  assert.equal(session.title, '未命名会话');

  const owner = {};
  const hub = createSharedHub({ adapter: f.adapter, session, onChange() {}, onSessionChange() {} });
  hub.members.add(owner);
  await hub.start();
  t.after(() => hub.close());

  f.handlers.set('turn/start', () => ({ turn: turn('turn-title-1', 'inProgress') }));
  await hub.submit(owner, { requestId: 'req-codex-title-1', text: '帮我做一个多维表库存看板' });
  await until(() => hub.session.title === '帮我做一个多维表库存看板');

  f.thread.name = '库存看板设计与实现';
  f.emit('thread/name/updated', { threadId: THREAD, threadName: '库存看板设计与实现' });
  await until(() => hub.session.title === '库存看板设计与实现');
  assert.equal(hub.session.title, '库存看板设计与实现');
});

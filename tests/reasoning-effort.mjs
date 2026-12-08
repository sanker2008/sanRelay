import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Conversations } from '../lib/conversations.mjs';

function fixture(t) {
  const codex = new EventEmitter();
  const calls = [];
  const thread = { id: 'chat', cwd: process.cwd(), modelProvider: 'provider', status: { type: 'idle' } };
  const levels = (...values) => values.map(reasoningEffort => ({ reasoningEffort, description: '' }));
  codex.call = async (method, params) => {
    calls.push({ method, params });
    switch (method) {
      case 'thread/start':
      case 'thread/resume':
        return { thread: { ...thread }, model: 'standard', reasoningEffort: 'high' };
      case 'thread/read':
        return { thread: { ...thread, model: 'standard', reasoningEffort: 'high' } };
      case 'thread/turns/list':
        return { data: thread.status.type === 'active' ? [{ id: 'other', status: 'inProgress', items: [] }] : [] };
      case 'model/list':
        assert.equal(params.modelProvider, 'provider');
        return { data: [
          { model: 'standard', supportedReasoningEfforts: levels('low', 'high'), defaultReasoningEffort: 'low' },
          { model: 'deep', supportedReasoningEfforts: levels('high', 'xhigh'), defaultReasoningEffort: 'high' },
          { model: 'legacy' },
        ] };
      case 'turn/start': return { turn: { id: 'turn' } };
      case 'thread/unsubscribe': return {};
      default: assert.fail('Unexpected request ' + method);
    }
  };
  const chats = new Conversations(codex, thread.cwd, {});
  t.after(() => chats.close());
  const requests = method => calls.filter(call => call.method === method).map(call => call.params);
  return { chats, requests, thread };
}

test('Codex model choices distinguish the configured effort from each model default', async t => {
  const { chats } = fixture(t);
  const catalog = await chats.models('chat');
  assert.equal(catalog.current, 'standard');
  assert.equal(catalog.currentReasoningEffort, 'high');
  assert.deepEqual(catalog.models.map(model => [model.id, model.supportedReasoningEfforts, model.defaultReasoningEffort]), [
    ['standard', ['low', 'high'], 'low'],
    ['deep', ['high', 'xhigh'], 'high'],
    ['legacy', [], null],
  ]);
  assert.equal((await chats.read('chat')).thread.reasoningEffort, 'high');
});

test('a new Codex draft sends only compatible model and effort selections', async t => {
  const { chats, requests } = fixture(t);
  const { id } = await chats.create();
  const catalog = await chats.models(id);
  assert.equal(catalog.current, 'standard');
  assert.equal(catalog.currentReasoningEffort, 'high');
  await assert.rejects(chats.send(id, 'wrong level', [], 'deep', undefined, 'low'), { status: 400 });
  await assert.rejects(chats.send(id, 'no levels', [], 'legacy', undefined, 'high'), { status: 400 });
  assert.equal(requests('turn/start').length, 0);
  const result = await chats.send(id, 'hello', [], 'deep', 'readOnly', 'xhigh');
  assert.equal(result.modelApplied, true);
  assert.equal(result.reasoningEffortApplied, true);
  const [turn] = requests('turn/start');
  assert.equal(turn.model, 'deep');
  assert.equal(turn.effort, 'xhigh');
  assert.equal(turn.sandboxPolicy.type, 'readOnly');
  assert.equal((await chats.models(id)).currentReasoningEffort, 'xhigh');
});

test('a resumed Codex thread can override effort without overriding its model', async t => {
  const { chats, requests } = fixture(t);
  const result = await chats.send('chat', 'hello', [], undefined, undefined, 'low');
  assert.equal(result.modelApplied, false);
  assert.equal(result.reasoningEffortApplied, true);
  const [turn] = requests('turn/start');
  assert.equal(Object.hasOwn(turn, 'model'), false);
  assert.equal(turn.effort, 'low');
  await assert.rejects(chats.send('chat', 'during turn', [], undefined, undefined, 'high'), { status: 409 });
  assert.equal(requests('turn/steer').length, 0);
  assert.equal(requests('turn/start').length, 1);
});

test('Codex rejects effort changes to an active turn discovered on resume', async t => {
  const { chats, requests, thread } = fixture(t);
  thread.status.type = 'active';
  await assert.rejects(chats.send('chat', 'during desktop turn', [], undefined, undefined, 'high'), { status: 409 });
  assert.equal(requests('turn/steer').length, 0);
  assert.equal(requests('turn/start').length, 0);
});

test('Codex leaves unspecified effort to the runtime when switching model', async t => {
  const { chats, requests } = fixture(t);
  const { id } = await chats.create();
  const result = await chats.send(id, 'just change model', [], 'legacy');
  assert.equal(result.reasoningEffortApplied, false);
  const [turn] = requests('turn/start');
  assert.equal(turn.model, 'legacy');
  assert.equal(Object.hasOwn(turn, 'effort'), false);
  const state = await chats.models(id);
  assert.equal(state.current, 'legacy');
  assert.equal(state.currentReasoningEffort, null);
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Conversations } from '../lib/conversations.mjs';

const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function fixture(t, policy = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000 });
  const codex = new EventEmitter();
  const calls = [];
  const handlers = new Map();
  const history = new Map();
  let sequence = 0;
  codex.call = async (method, params) => {
    calls.push({ method, params });
    if (handlers.has(method)) return handlers.get(method)(params);
    if (method === 'thread/read' || method === 'thread/resume') {
      return { thread: { id: params.threadId, cwd: process.cwd(), status: { type: 'idle' } } };
    }
    if (method === 'turn/start') return { turn: { id: 'turn-' + ++sequence } };
    if (method === 'thread/turns/list') return { data: history.get(params.threadId) ?? [] };
    return {};
  };
  const conversations = new Conversations(codex, process.cwd(), {
    preview: source => source, referenceLocal: () => null,
  }, { completedRunTtlMs: 1_000, sweepIntervalMs: 100, maxCompletedRuns: 2, ...policy });
  t.after(() => conversations.close());
  const complete = async (id, text = 'saved answer') => {
    const turnId = conversations.run(id).turnId;
    const item = { id: 'answer-' + turnId, type: 'agentMessage', text };
    history.set(id, [{ id: turnId, status: 'completed', items: [item], completedAt: 1 }]);
    codex.emit('notification', 'item/completed', { threadId: id, turnId, item });
    codex.emit('notification', 'turn/completed', { threadId: id, turn: { id: turnId, status: 'completed' } });
    await settle();
  };
  return { codex, calls, handlers, conversations, complete };
}

test('paged lists keep local drafts, fill filtered pages and preserve the next upstream cursor', async t => {
  const { conversations, handlers } = fixture(t);
  handlers.set('thread/start', () => ({ thread: { id: 'draft', updatedAt: 10 } }));
  await conversations.create();
  const upstream = [
    { id: 'one', updatedAt: 4 }, { id: 'nested', parentThreadId: 'one' },
    { id: 'two', updatedAt: 3 }, { id: 'three', updatedAt: 2 }, { id: 'four', updatedAt: 1 },
  ];
  handlers.set('thread/list', ({ cursor, limit }) => {
    const first = Number(cursor);
    const end = first + limit;
    return { data: upstream.slice(first, end), nextCursor: end < upstream.length ? String(end) : null };
  });
  const ids = page => page.threads.map(thread => thread.id);
  assert.deepEqual(ids(await conversations.list(false, 2)), ['draft', 'one']);
  const first = await conversations.list(false, 2, '');
  assert.deepEqual(ids(first), ['draft', 'one', 'two']);
  assert.equal(first.nextCursor, '3');
  const last = await conversations.list(false, 2, first.nextCursor);
  assert.deepEqual(ids(last), ['three', 'four']);
  assert.equal(last.nextCursor, null);
});

test('finished message references expire without another send and history stays readable', async t => {
  const { conversations, complete } = fixture(t);
  await conversations.send('completed', 'prompt');
  const text = 'x'.repeat(2 * 1024 * 1024);
  await complete('completed', text);
  await conversations.send('active', 'still working');
  assert.equal(conversations.run('completed').messages[0].text.length, text.length);

  t.mock.timers.tick(999);
  assert.ok(conversations.run('completed'));
  t.mock.timers.tick(101);
  assert.equal(conversations.run('completed'), null);
  assert.equal(conversations.run('active').status, 'inProgress');
  const result = await conversations.read('completed');
  assert.equal(result.run, null);
  assert.equal(result.turns[0].messages[0].text, text);
});

test('completed count is bounded while active and watched runs are protected', async t => {
  const { conversations, complete } = fixture(t);
  await conversations.send('active', 'working');
  await conversations.follow('watched');
  await conversations.send('watched', 'watch this');
  await complete('watched');
  for (const id of ['old', 'new']) {
    t.mock.timers.tick(1);
    await conversations.send(id, id);
    await complete(id);
  }
  assert.equal(conversations.run('old'), null);
  assert.ok(conversations.run('new'));
  assert.ok(conversations.run('watched'));
  assert.equal(conversations.run('active').status, 'inProgress');
  t.mock.timers.tick(1_100);
  assert.equal(conversations.run('new'), null);
  assert.ok(conversations.run('watched'));
  await conversations.release('watched');
  assert.equal(conversations.run('watched'), null);
});

test('release protects a pending unsubscribe and a new watcher from cleanup', async t => {
  const { conversations, handlers, complete } = fixture(t);
  await conversations.follow('thread');
  await conversations.send('thread', 'prompt');
  const unsubscribe = deferred();
  handlers.set('thread/unsubscribe', () => unsubscribe.promise);
  await complete('thread');
  t.mock.timers.tick(1_100);
  const releasing = conversations.release('thread');
  t.mock.timers.tick(1_100);
  assert.ok(conversations.run('thread'));
  await assert.rejects(conversations.send('thread', 'racing send'), /请等待当前操作结束/);
  await conversations.follow('thread');
  unsubscribe.resolve({});
  await releasing;
  await settle();
  assert.ok(conversations.run('thread'), 'new watcher retains the finished turn');
  await conversations.release('thread');
  assert.equal(conversations.run('thread'), null);
});

test('completion cleanup waits for unsubscribe and metadata mutations to finish', async t => {
  const { conversations, handlers, complete } = fixture(t);
  await conversations.send('thread', 'prompt');
  const unsubscribe = deferred();
  handlers.set('thread/unsubscribe', () => unsubscribe.promise);
  await complete('thread');
  t.mock.timers.tick(1_100);
  assert.ok(conversations.run('thread'));
  unsubscribe.resolve({});
  await settle();
  assert.equal(conversations.run('thread'), null);

  handlers.delete('thread/unsubscribe');
  await conversations.send('rename', 'prompt');
  await complete('rename');
  const rename = deferred();
  handlers.set('thread/name/set', () => rename.promise);
  const renaming = conversations.rename('rename', 'new name');
  t.mock.timers.tick(1_100);
  assert.ok(conversations.run('rename'));
  rename.resolve({});
  await renaming;
  assert.equal(conversations.run('rename'), null);
});

test('release during an active turn keeps it until completion then expires it', async t => {
  const { conversations, calls, complete } = fixture(t);
  await conversations.follow('thread');
  await conversations.send('thread', 'prompt');
  await conversations.release('thread');
  t.mock.timers.tick(2_000);
  assert.equal(conversations.run('thread').status, 'inProgress');
  assert.equal(calls.filter(call => call.method === 'thread/unsubscribe').length, 0);
  await complete('thread');
  assert.equal(calls.filter(call => call.method === 'thread/unsubscribe').length, 1);
  t.mock.timers.tick(1_100);
  assert.equal(conversations.run('thread'), null);
});

test('close removes listeners and prevents in-flight follow from restoring cached runs', async t => {
  const { conversations, codex, handlers, calls } = fixture(t);
  const turns = deferred();
  handlers.set('thread/read', ({ threadId }) => ({
    thread: { id: threadId, cwd: process.cwd(), status: { type: 'active' } },
  }));
  handlers.set('thread/resume', ({ threadId }) => ({
    thread: { id: threadId, cwd: process.cwd(), status: { type: 'active' } },
  }));
  handlers.set('thread/turns/list', () => turns.promise);
  const following = conversations.follow('thread');
  await settle();
  const before = calls.length;
  conversations.close();
  conversations.close();
  for (const event of ['notification', 'disconnect', 'interactive']) assert.equal(codex.listenerCount(event), 0);
  turns.resolve({ data: [{ id: 'active', status: 'inProgress', items: [] }] });
  await following;
  t.mock.timers.tick(10_000);
  assert.equal(conversations.run('thread'), null);
  assert.equal(calls.length, before, 'close does not submit RPCs');
  await conversations.follow('closed');
  assert.equal(calls.length, before);
});

test('a released follow cannot attach on behalf of a replacement watcher', async t => {
  const { conversations, handlers, calls } = fixture(t);
  const oldRead = deferred();
  const newRead = deferred();
  const reads = [oldRead, newRead];
  handlers.set('thread/read', () => reads.shift().promise);
  const oldFollow = conversations.follow('thread');
  await conversations.release('thread');
  const newFollow = conversations.follow('thread');
  const result = { thread: { id: 'thread', cwd: process.cwd(), status: { type: 'active' } } };
  oldRead.resolve(result);
  await oldFollow;
  assert.equal(calls.filter(call => call.method === 'thread/resume').length, 0);
  newRead.resolve(result);
  await newFollow;
  assert.equal(calls.filter(call => call.method === 'thread/resume').length, 1);
});

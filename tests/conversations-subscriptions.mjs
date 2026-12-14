import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Conversations } from '../lib/conversations.mjs';
import { RpcError } from '../lib/codex.mjs';

const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function fixture(t) {
  const codex = new EventEmitter();
  const calls = [];
  const handlers = new Map();
  const thread = { id: 'thread', cwd: process.cwd(), updatedAt: 1, status: { type: 'idle' } };
  let turns = [];
  codex.call = async (method, params) => {
    calls.push({ method, params });
    if (handlers.has(method)) return handlers.get(method)(params);
    if (method === 'thread/read' || method === 'thread/resume') return { thread: { ...thread } };
    if (method === 'thread/turns/list') return { data: turns };
    if (method === 'turn/start') return { turn: { id: 'turn' } };
    return {};
  };
  const conversations = new Conversations(codex, process.cwd(), {
    preview: source => source, referenceLocal: () => null,
  });
  t.after(() => conversations.close());
  const historyEvents = [];
  conversations.on('historyChanged', id => historyEvents.push(id));
  const count = method => calls.filter(call => call.method === method).length;
  const activate = (id = 'turn') => {
    thread.status = { type: 'active' };
    turns = [{ id, status: 'inProgress', items: [] }];
  };
  const complete = async () => {
    const id = conversations.run('thread').turnId;
    thread.status = { type: 'idle' };
    turns = [{ id, status: 'completed', items: [] }];
    codex.emit('notification', 'turn/completed', { threadId: 'thread', turn: turns[0] });
    await settle();
  };
  return { codex, calls, count, handlers, conversations, thread, historyEvents, activate, complete };
}

test('idle transcript browsing never resumes a runtime and detects same-second short turns', async t => {
  const { conversations, thread, count, historyEvents } = fixture(t);
  const directory = await mkdtemp(join(tmpdir(), 'codex-link-subscriptions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  thread.path = join(directory, 'history.jsonl');
  await writeFile(thread.path, 'old turn\n');
  await conversations.follow('thread');
  await conversations.follow('thread');
  assert.equal(historyEvents.length, 1, 'first watch synchronizes the initial history');
  await appendFile(thread.path, 'a complete turn between polls in the same second\n');
  await conversations.follow('thread');
  await conversations.follow('thread');
  assert.equal(thread.updatedAt, 1);
  assert.equal(historyEvents.length, 2);
  assert.equal(count('thread/resume'), 0, 'idle viewing cannot create per-thread MCP runtimes');
  assert.equal(count('thread/start'), 0);
  assert.equal(count('turn/start'), 0);
  assert.equal(count('thread/turns/list'), 0, 'polling does not load message bodies');
});

test('steer before the live subscription targets exactly the desktop turn from history', async t => {
  const { conversations, calls, handlers } = fixture(t);
  await conversations.steer('thread', 'desktop-turn', '追加', [{ url: 'data:image/png;base64,AA==' }]);
  assert.deepEqual(calls, [{ method: 'turn/steer', params: {
    threadId: 'thread', expectedTurnId: 'desktop-turn', input: [
      { type: 'text', text: '追加', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,AA==' },
    ],
  } }]);
  handlers.set('turn/steer', () => { throw new RpcError('turn/steer', 'expected active turn id A but found B'); });
  await assert.rejects(conversations.steer('thread', 'desktop-turn', '旧草稿'), /本轮状态已变化/);
  assert.deepEqual(calls.map(call => call.method), ['turn/steer', 'turn/steer']);
});

test('both independent writer errors preserve the draft and explain how to reconnect', async t => {
  const { conversations, handlers, count } = fixture(t);
  for (const message of ['already has a live local writer', 'already has an active writer']) {
    handlers.set('turn/steer', () => { throw new RpcError('turn/steer', message); });
    await assert.rejects(conversations.steer('thread', 'desktop-turn', '追加'), {
      status: 409, code: 'thread_in_use', message: /重启 Codex/,
    });
  }
  assert.equal(count('turn/start'), 0);
});

test('unavailable transcript stat falls back to metadata and never fails polling', async t => {
  const { conversations, thread, count, historyEvents } = fixture(t);
  thread.path = join(tmpdir(), 'codex-link-nonexistent-thread', 'history.jsonl');
  await conversations.follow('thread');
  thread.updatedAt++;
  await conversations.follow('thread');
  assert.equal(historyEvents.length, 2);
  assert.equal(count('thread/resume'), 0);
});

test('active turns stream but completion releases this connection even with an open watcher', async t => {
  const { conversations, codex, count, activate, complete } = fixture(t);
  activate();
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 1);
  codex.emit('notification', 'item/agentMessage/delta', {
    threadId: 'thread', turnId: 'turn', itemId: 'message', delta: 'live text',
  });
  assert.equal(conversations.run('thread').messages[0].text, 'live text');
  await complete();
  assert.equal(count('thread/unsubscribe'), 1);
  await conversations.follow('thread');
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 1, 'an idle watcher stays detached');
  activate('next-turn');
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 2);
  assert.equal(conversations.run('thread').turnId, 'next-turn');
});

test('a turn finishing between status read and resume refreshes history and releases the runtime', async t => {
  const { conversations, handlers, thread, count, historyEvents, activate } = fixture(t);
  activate();
  handlers.set('thread/resume', () => {
    thread.status = { type: 'idle' };
    return { thread: { ...thread } };
  });
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 1);
  assert.equal(count('thread/unsubscribe'), 1);
  assert.equal(conversations.run('thread'), null);
  assert.ok(historyEvents.length >= 2, 'the completed turn is re-read after the race');
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 1);
});

test('a turn finishing before its active-page response also refreshes and detaches', async t => {
  const { conversations, handlers, thread, count, historyEvents, activate } = fixture(t);
  activate();
  handlers.set('thread/turns/list', () => {
    thread.status = { type: 'idle' };
    return { data: [{ id: 'turn', status: 'completed', items: [] }] };
  });
  await conversations.follow('thread');
  assert.equal(count('thread/unsubscribe'), 1);
  assert.equal(conversations.run('thread'), null);
  assert.ok(historyEvents.length >= 2);
});

test('a replacement watcher reuses an in-flight attach and old release cannot detach it', async t => {
  const { conversations, handlers, thread, count, activate } = fixture(t);
  activate();
  const resume = deferred();
  handlers.set('thread/resume', () => resume.promise);
  const following = conversations.follow('thread');
  await settle();
  await conversations.release('thread');
  await conversations.follow('thread');
  await assert.rejects(conversations.send('thread', 'racing send'), /请等待当前操作结束/);
  resume.resolve({ thread: { ...thread } });
  await following;
  assert.equal(count('thread/resume'), 1);
  assert.equal(count('thread/unsubscribe'), 0);
  assert.equal(conversations.run('thread').status, 'inProgress');
});

test('failed send releases a successfully resumed idle thread', async t => {
  const { conversations, handlers, count } = fixture(t);
  handlers.set('turn/start', () => { throw new RpcError('turn/start', 'rejected'); });
  await assert.rejects(conversations.send('thread', 'prompt'), /rejected/);
  assert.equal(count('thread/resume'), 1);
  assert.equal(count('thread/unsubscribe'), 1);
  assert.equal(conversations.run('thread').status, 'failed');
});

test('a failed send that actually started on the backend is not unsubscribed', async t => {
  const { conversations, handlers, count, activate, complete } = fixture(t);
  handlers.set('turn/start', () => {
    activate();
    throw new RpcError('turn/start', 'timed out');
  });
  await assert.rejects(conversations.send('thread', 'prompt'), /timed out/);
  assert.equal(conversations.run('thread').prompt, undefined);
  assert.match(conversations.run('thread').error, /避免重复发送/);
  assert.equal(count('thread/unsubscribe'), 0);
  await conversations.follow('thread');
  assert.equal(conversations.run('thread').status, 'inProgress');
  assert.equal(count('thread/resume'), 1, 'the existing subscription is reused');
  await complete();
  assert.equal(count('thread/unsubscribe'), 1);
});

test('failed active-page reads do not unsubscribe a still-active backend turn', async t => {
  const { conversations, handlers, count, activate } = fixture(t);
  activate();
  handlers.set('thread/turns/list', () => { throw new RpcError('thread/turns/list', 'temporary failure'); });
  await assert.rejects(conversations.follow('thread'), /temporary failure/);
  assert.equal(count('thread/unsubscribe'), 0);
  handlers.delete('thread/turns/list');
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 1);
  assert.equal(conversations.run('thread').status, 'inProgress');
});

test('a new desktop turn arriving during unsubscribe is reattached instead of remaining stuck busy', async t => {
  const { conversations, codex, handlers, count, activate, complete } = fixture(t);
  activate();
  await conversations.follow('thread');
  const unsubscribe = deferred();
  handlers.set('thread/unsubscribe', () => unsubscribe.promise);
  await complete();
  activate('next-turn');
  codex.emit('notification', 'turn/started', {
    threadId: 'thread', turn: { id: 'next-turn', status: 'inProgress', items: [] },
  });
  unsubscribe.resolve({});
  await settle();
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 2);
  assert.equal(conversations.run('thread').turnId, 'next-turn');
  await complete();
  assert.equal(conversations.run('thread').status, 'completed');
  assert.equal(count('thread/unsubscribe'), 2);
});

test('an idle-check response cannot unsubscribe a new turn announced while that check was pending', async t => {
  const { conversations, codex, handlers, count, activate, complete } = fixture(t);
  const read = deferred();
  handlers.set('thread/read', () => read.promise);
  handlers.set('turn/start', () => { throw new RpcError('turn/start', 'rejected'); });
  const sending = conversations.send('thread', 'prompt');
  const rejected = assert.rejects(sending, /rejected/);
  await settle();
  activate('next-turn');
  codex.emit('notification', 'turn/started', {
    threadId: 'thread', turn: { id: 'next-turn', status: 'inProgress', items: [] },
  });
  read.resolve({ thread: { status: { type: 'idle' } } });
  await rejected;
  assert.equal(count('thread/unsubscribe'), 0);
  assert.equal(conversations.run('thread').status, 'inProgress');
  handlers.delete('thread/read');
  await complete();
  assert.equal(count('thread/unsubscribe'), 1);
});

test('a short turn finishing during unsubscribe is recovered from history without a stuck live run', async t => {
  const { conversations, codex, handlers, thread, count, historyEvents, activate, complete } = fixture(t);
  activate();
  await conversations.follow('thread');
  const unsubscribe = deferred();
  handlers.set('thread/unsubscribe', () => unsubscribe.promise);
  await complete();
  activate('short-turn');
  codex.emit('notification', 'turn/started', {
    threadId: 'thread', turn: { id: 'short-turn', status: 'inProgress', items: [] },
  });
  // This completion is no longer delivered after the backend handles unsubscribe.
  thread.status = { type: 'idle' };
  unsubscribe.resolve({});
  await settle();
  const before = historyEvents.length;
  await conversations.follow('thread');
  assert.equal(conversations.run('thread'), null);
  assert.ok(historyEvents.length > before);
  assert.equal(count('thread/resume'), 1);
});

test('resume success followed by a lost reply still releases the idle subscription', async t => {
  const { conversations, handlers, count } = fixture(t);
  handlers.set('thread/resume', () => { throw new RpcError('thread/resume', 'reply timed out'); });
  await assert.rejects(conversations.send('thread', 'prompt'), /reply timed out/);
  assert.equal(count('thread/read'), 1);
  assert.equal(count('thread/unsubscribe'), 1);
  assert.equal(count('turn/start'), 0);
});

test('an uncertain resume for an active thread retries attachment before trusting its live cache', async t => {
  const { conversations, handlers, count, activate, complete } = fixture(t);
  activate();
  handlers.set('thread/resume', () => { throw new RpcError('thread/resume', 'reply timed out'); });
  await assert.rejects(conversations.follow('thread'), /reply timed out/);
  assert.equal(count('thread/unsubscribe'), 0);
  handlers.delete('thread/resume');
  await conversations.follow('thread');
  assert.equal(count('thread/resume'), 2);
  assert.equal(conversations.run('thread').status, 'inProgress');
  await complete();
  assert.equal(count('thread/unsubscribe'), 1);
});

test('newer turn notifications win over an older in-flight history snapshot', async t => {
  const { conversations, codex, handlers, activate, complete } = fixture(t);
  activate('old-turn');
  const page = deferred();
  handlers.set('thread/turns/list', () => page.promise);
  const following = conversations.follow('thread');
  await settle();
  activate('new-turn');
  codex.emit('notification', 'turn/started', {
    threadId: 'thread', turn: { id: 'new-turn', status: 'inProgress', items: [] },
  });
  page.resolve({ data: [{ id: 'old-turn', status: 'inProgress', items: [] }] });
  await following;
  assert.equal(conversations.run('thread').turnId, 'new-turn');
  await complete();
  assert.equal(conversations.run('thread').status, 'completed');
});

test('a lost turn-start reply can recover the same turn already announced by notification', async t => {
  const { conversations, codex, handlers, count, activate } = fixture(t);
  handlers.set('turn/start', () => {
    activate();
    codex.emit('notification', 'turn/started', {
      threadId: 'thread', turn: { id: 'turn', status: 'inProgress', items: [] },
    });
    throw new RpcError('turn/start', 'reply timed out');
  });
  await assert.rejects(conversations.send('thread', 'prompt'), /reply timed out/);
  await conversations.follow('thread');
  assert.equal(conversations.run('thread').turnId, 'turn');
  assert.equal(conversations.run('thread').status, 'inProgress');
  assert.equal(count('thread/unsubscribe'), 0);
});

test('an uncertain reattach followed by an unobserved completion clears the old busy state', async t => {
  const { conversations, codex, handlers, thread, count, activate, complete } = fixture(t);
  activate();
  await conversations.follow('thread');
  const unsubscribe = deferred();
  handlers.set('thread/unsubscribe', () => unsubscribe.promise);
  await complete();
  activate('next-turn');
  codex.emit('notification', 'turn/started', {
    threadId: 'thread', turn: { id: 'next-turn', status: 'inProgress', items: [] },
  });
  unsubscribe.resolve({});
  await settle();
  handlers.set('thread/resume', () => { throw new RpcError('thread/resume', 'reply timed out'); });
  await assert.rejects(conversations.follow('thread'), /reply timed out/);
  thread.status = { type: 'idle' };
  await conversations.follow('thread');
  assert.equal(conversations.run('thread'), null);
  assert.equal(count('thread/unsubscribe'), 2);
});

test('stop must match both the run and the turn visible to the phone', async t => {
  const { conversations, complete, count, handlers, calls } = fixture(t);
  const first = (await conversations.send('thread', 'one')).run;
  await complete();
  handlers.set('turn/start', () => ({ turn: { id: 'two' } }));
  const next = (await conversations.send('thread', 'two')).run;
  for (const [key, id] of [[], [first.key, first.turnId], [first.key, next.turnId], [next.key, first.turnId]]) {
    await assert.rejects(conversations.interrupt('thread', key, id), { status: 409 });
  }
  assert.equal(count('turn/interrupt'), 0);
  await conversations.interrupt('thread', next.key, next.turnId);
  assert.deepEqual(calls.at(-1).params, { threadId: 'thread', turnId: 'two' });
});

test('normal sends never steer a known or newly discovered active turn', async t => {
  const { conversations, count, activate } = fixture(t);
  activate('desktop');
  await assert.rejects(conversations.send('thread', 'first'), { status: 409 });
  await assert.rejects(conversations.send('thread', 'second'), { status: 409 });
  assert.equal(conversations.run('thread').turnId, 'desktop');
  assert.equal(count('turn/steer'), 0);
  assert.equal(count('turn/start'), 0);
  await conversations.steer('thread', 'desktop', 'explicit');
  assert.equal(count('turn/steer'), 1);
});

test('a failed preflight is not broadcast as a submitted prompt', async t => {
  const { conversations, count, handlers } = fixture(t);
  handlers.set('model/list', () => ({ data: [] }));
  const updates = [];
  conversations.on('changed', id => updates.push(conversations.run(id)));
  await assert.rejects(conversations.send('thread', 'draft', [], 'gone'), { status: 400 });
  assert.equal(count('turn/start'), 0);
  assert.equal(conversations.run('thread'), null);
  assert.deepEqual(updates, []);
});

test('a desktop turn announced during model validation wins over the pending send', async t => {
  const { conversations, handlers, count, codex } = fixture(t);
  const modelList = deferred();
  handlers.set('model/list', () => modelList.promise);
  const sending = conversations.send('thread', 'still a draft', [], 'model');
  await settle();
  assert.equal(conversations.run('thread'), null);
  await assert.rejects(conversations.send('thread', 'second'), { status: 409 });
  codex.emit('notification', 'turn/started', {
    threadId: 'thread', turn: { id: 'desktop', status: 'inProgress', items: [] },
  });
  modelList.resolve({ data: [{ model: 'model' }] });
  await assert.rejects(sending, { status: 409 });
  assert.equal(count('turn/start'), 0);
  assert.equal(count('turn/steer'), 0);
  assert.equal(conversations.run('thread').turnId, 'desktop');
});

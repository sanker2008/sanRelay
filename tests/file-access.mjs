import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { Conversations } from '../lib/conversations.mjs';

test('phone turns apply file policy and bind a single approval to its turn', async () => {
  const codex = new EventEmitter();
  const thread = { id: 'chat', cwd: process.cwd() };
  codex.call = async (method, params) => {
    if (method === 'thread/start') return { thread };
    assert.equal(method, 'turn/start');
    assert.deepEqual(params.sandboxPolicy, { type: 'readOnly' });
    assert.equal(params.approvalPolicy, 'on-request');
    return { turn: { id: 'turn' } };
  };
  const chats = new Conversations(codex, thread.cwd, {});
  await chats.create();
  await assert.rejects(chats.send(thread.id, 'hello', [], undefined, 'unknown'), { status: 400 });
  await chats.send(thread.id, 'hello', [], undefined, 'readOnly');
  let result;
  const params = { threadId: thread.id, turnId: 'turn', itemId: 'edit' };
  codex.emit('notification', 'item/started', { ...params, item: { id: 'edit', type: 'fileChange', changes: [{ path: 'note.txt' }] } });
  codex.emit('fileApproval', params, answer => { result = answer; }, () => {}, 12);
  const { permission } = chats.run(thread.id);
  assert.equal(permission.detail, 'note.txt');
  assert.throws(() => chats.decide('another', permission.key, 'accept'), { status: 409 });
  assert.throws(() => chats.decide(thread.id, permission.key, 'acceptForSession'), { status: 400 });
  chats.decide(thread.id, permission.key, 'accept');
  assert.equal(result, 'accept');
  assert.throws(() => chats.decide(thread.id, permission.key, 'accept'), { status: 409 });
});

test('new phone threads pass the selected sandbox or inherit the Codex default', async () => {
  const codex = new EventEmitter();
  const chats = new Conversations(codex, process.cwd(), {});
  const requests = [];
  codex.call = async (method, params) => {
    assert.equal(method, 'thread/start');
    requests.push(params);
    return { thread: { id: String(requests.length), cwd: params.cwd } };
  };
  for (const access of [undefined, 'workspaceWrite', 'readOnly']) {
    await chats.create(undefined, undefined, access);
  }
  await assert.rejects(chats.create(undefined, undefined, 'invalid'), { status: 400 });
  assert.deepEqual(requests.map(({ sandbox }) => sandbox), [undefined, 'workspace-write', 'read-only']);
  assert.ok(!Object.hasOwn(requests[0], 'sandbox'));
});

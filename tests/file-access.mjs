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

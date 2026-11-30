import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readMessageTimes } from '../lib/message-times.mjs';

test('message times survive partial appends, concurrent reads and log replacement', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-link-times-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'thread.jsonl');
  const completed = (id, time) => JSON.stringify({ type: 'event_msg',
    payload: { type: 'item_completed', item: { id }, completed_at_ms: time } });
  const read = (...ids) => readMessageTimes(file, [{ items: ids.map(id => ({ id })) }]);
  const fallback = JSON.stringify({ type: 'response_item', timestamp: '2026-01-01T00:00:00Z',
    payload: { type: 'message', id: 'first' } });
  const tail = Buffer.from(completed('新消息', 200));
  const split = tail.indexOf(Buffer.from('新')) + 1;
  await writeFile(file, Buffer.concat([Buffer.from(fallback + '\r\n'), tail.subarray(0, split)]));
  assert.equal((await read('first')).get('first'), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal((await read('新消息')).size, 0);
  await appendFile(file, tail.subarray(split));
  assert.equal((await read('新消息')).get('新消息'), 200);
  await appendFile(file, '\n' + completed('first', 100) + '\n');
  const [one, two] = await Promise.all([read('first'), read('新消息')]);
  assert.equal(one.get('first'), 100);
  assert.equal(two.get('新消息'), 200);
  await writeFile(file, completed('short', 300) + '\n');
  assert.deepEqual([...(await read('first', 'short'))], [['short', 300]]);
  await rename(file, join(dir, 'old.jsonl'));
  await writeFile(file, completed('replacement', 400) + '\n');
  assert.deepEqual([...(await read('short', 'replacement'))], [['replacement', 400]]);
});

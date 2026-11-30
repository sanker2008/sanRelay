import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const indexes = new Map();
const maxFiles = 24;

function recordTime(times, line) {
  if (!line.includes('"item_completed"') && !line.includes('"response_item"')) return;
  let row;
  try { row = JSON.parse(line); } catch { return; }
  const payload = row?.payload;
  const completed = row?.type === 'event_msg' && payload?.type === 'item_completed';
  if (!completed && !(row?.type === 'response_item' && payload?.type === 'message')) return;
  const id = completed ? payload.item?.id : payload.id;
  if (!id) return;
  const existing = times.get(id);
  if (existing && (!completed || existing.completed)) return;
  const time = (completed ? payload.completed_at_ms : undefined) ?? Date.parse(row.timestamp);
  if (Number.isFinite(time)) times.set(id, { time, completed });
}

async function updateIndex(path, index) {
  const file = await open(path, 'r');
  try {
    const current = await file.stat();
    const before = index.stat;
    const sameFile = before && before.dev === current.dev && before.ino === current.ino &&
      before.birthtimeMs === current.birthtimeMs;
    if (sameFile && before.size === current.size && before.mtimeMs === current.mtimeMs) return;
    if (!sameFile || current.size <= before.size) {
      index.times.clear();
      index.offset = 0;
    }
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder('utf8');
    let start = index.offset;
    let fragment = '';
    while (start < current.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, current.size - start), start);
      if (!bytesRead) break; // The log was truncated while open.
      const chunk = buffer.subarray(0, bytesRead);
      const lines = decoder.write(chunk).split('\n');
      lines[0] = fragment + lines[0];
      fragment = lines.pop();
      for (const line of lines) recordTime(index.times, line);
      const newline = chunk.lastIndexOf(10);
      if (newline >= 0) index.offset = start + newline + 1;
      start += bytesRead;
    }
    // The final record can be readable before its newline is flushed. Revisit it on append.
    index.tail.clear();
    recordTime(index.tail, fragment + decoder.end());
    index.stat = start === current.size ? current : null;
  } finally {
    await file.close();
  }
}

export async function readMessageTimes(path, turns) {
  const result = new Map();
  if (typeof path !== 'string' || !isAbsolute(path) || !path.endsWith('.jsonl') ||
      !turns.some(turn => turn.items?.length)) return result;
  let index = indexes.get(path);
  if (!index) index = { times: new Map(), tail: new Map(), offset: 0 };
  indexes.delete(path);
  indexes.set(path, index);
  if (indexes.size > maxFiles) indexes.delete(indexes.keys().next().value);
  index.updating ??= updateIndex(path, index).finally(() => { index.updating = null; });
  try { await index.updating; }
  catch {
    if (indexes.get(path) === index) indexes.delete(path);
    return result;
  }
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      const saved = index.times.get(item.id);
      const last = index.tail.get(item.id);
      const found = (!saved || (!saved.completed && last?.completed)) ? last : saved;
      if (found) result.set(item.id, found.time);
    }
  }
  return result;
}

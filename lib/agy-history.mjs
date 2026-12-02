import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { phonePrefix } from './agy-desktop.mjs';

let sqlite;
const activeStatuses = new Set(['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_CANCELING', 'CASCADE_RUN_STATUS_BUSY']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function active(row) {
  if (row.killed) return false;
  if (row.not_fully_idle === 1 || activeStatuses.has(row.status)) return true;
  if (row.status === 'CASCADE_RUN_STATUS_IDLE') return false;
}

async function readSummaries(directory, query, ...params) {
  const file = join(directory, 'conversation_summaries.db');
  try { await stat(file); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const { DatabaseSync } = await (sqlite ??= import('node:sqlite'));
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(query).all(...params); } finally { db.close(); }
}

export async function localCatalog(directory, profile) {
  const rows = await readSummaries(directory, `
    SELECT conversation_id, title, workspace_uris, last_modified_time, status, not_fully_idle, killed,
           app_data_dir, step_count
      FROM conversation_summaries
     WHERE COALESCE(parent_conversation_id, '') = ''
  `);
  if (!rows) return;
  const entries = await readdir(join(directory, 'conversations'), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  return rows.filter(row => {
    const id = row.conversation_id;
    return uuid.test(id) && (!row.app_data_dir || basename(row.app_data_dir) === profile) &&
      (files.has(id + '.db') || files.has(id + '.pb'));
  }).map(row => ({
    id: row.conversation_id, title: row.title, workspaces: row.workspace_uris,
    updatedAt: Math.floor(Date.parse(row.last_modified_time?.replace(' ', 'T')) / 1000) || 0,
    active: active(row), steps: row.step_count,
  }));
}

export async function desktopActivity(directory, id) {
  try {
    const [row] = await readSummaries(directory, `
      SELECT status, not_fully_idle, killed FROM conversation_summaries WHERE conversation_id = ?
    `, id) ?? [];
    return row && active(row);
  } catch { return undefined; }
}

// Antigravity publishes completed steps in its sidecar transcript. Only user
// requests, paired-phone notifications, and visible model answers belong in chat.
export async function desktopHistory(file, previous) {
  const info = await stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return { turns: [] };
  const stamp = info.size + ':' + info.mtimeMs;
  if (previous?.stamp === stamp) return previous;
  const turns = [];
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; } // Last line can still be growing.
      const content = row?.content;
      if (typeof content !== 'string' || !Number.isSafeInteger(row.step_index)) continue;
      const id = 'step-' + row.step_index;
      let role, text;
      if (row.type === 'USER_INPUT') {
        role = 'user';
        const end = content.lastIndexOf('\n</USER_REQUEST>');
        const prefix = '<USER_REQUEST>\n';
        text = content.startsWith(prefix) && end >= 0 ? content.slice(prefix.length, end) : content;
      } else if (row.type === 'SYSTEM_MESSAGE') {
        const marker = ' content=' + phonePrefix;
        const start = content.indexOf(marker);
        const end = content.lastIndexOf('\n</SYSTEM_MESSAGE>');
        if (start < 0 || end < start) continue;
        role = 'user';
        text = content.slice(start + marker.length, end);
      } else if (row.type === 'PLANNER_RESPONSE') {
        role = 'assistant';
        text = content;
      } else continue;
      if (role === 'user' || !turns.length) turns.push({ id, status: 'completed', messages: [] });
      turns.at(-1).messages.push({ id, role, text, timestamp: Date.parse(row.created_at) || null });
    }
  } finally { lines.close(); input.destroy(); }
  return { stamp, turns };
}

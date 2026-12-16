import { createHash } from 'node:crypto';
import { createReadStream, rmSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { phoneImageHeader, phonePrefix } from './agy-desktop.mjs';
import { prepareMessageContent } from './images.mjs';
import { wslSharePattern } from './wsl.mjs';

let sqlite;
const activeStatuses = new Set(['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_CANCELING', 'CASCADE_RUN_STATUS_BUSY']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const snapshotRoot = join(tmpdir(), 'sanrelay-agy-db-' + process.pid);
const snapshots = new Map();
let exitCleanupRegistered = false;

function registerSnapshotCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    try { rmSync(snapshotRoot, { recursive: true, force: true }); } catch {}
  });
}

async function copyIfPresent(src, dst) {
  try {
    await copyFile(src, dst);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      await rm(dst, { force: true }).catch(() => {});
      return false;
    }
    throw error;
  }
}

async function snapshotDatabase(file) {
  let state = snapshots.get(file);
  if (!state) {
    const key = createHash('sha256').update(file).digest('hex').slice(0, 16);
    const dir = join(snapshotRoot, key);
    state = { dir, dbPath: join(dir, 'conversation_summaries.db'), stamp: '' };
    snapshots.set(file, state);
  }
  state.updating ??= (async () => {
    const [dbStat, walStat] = await Promise.all([
      stat(file),
      stat(file + '-wal').catch(() => null),
    ]);
    const stamp = `${dbStat.size}:${dbStat.mtimeMs}:${walStat?.size ?? 0}:${walStat?.mtimeMs ?? 0}`;
    if (state.stamp === stamp) return state.dbPath;
    registerSnapshotCleanup();
    await mkdir(state.dir, { recursive: true });
    await copyFile(file, state.dbPath);
    await Promise.all([
      copyIfPresent(file + '-wal', state.dbPath + '-wal'),
      copyIfPresent(file + '-shm', state.dbPath + '-shm'),
    ]);
    state.stamp = stamp;
    return state.dbPath;
  })().finally(() => { state.updating = undefined; });
  return state.updating;
}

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
  const queryDb = (target) => {
    const db = new DatabaseSync(target, { readOnly: true });
    try { return db.prepare(query).all(...params); } finally { db.close(); }
  };
  if (!wslSharePattern.test(directory)) {
    try {
      return queryDb(file);
    } catch (error) {
      if (error?.code !== 'ERR_SQLITE_ERROR') throw error;
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const snapshot = await snapshotDatabase(file);
    try {
      return queryDb(snapshot);
    } catch (error) {
      if (attempt === 0 && error?.code === 'ERR_SQLITE_ERROR') {
        const entry = snapshots.get(file);
        if (entry) entry.stamp = '';
        continue;
      }
      throw error;
    }
  }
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

export async function desktopSummary(directory, id) {
  try {
    const [row] = await readSummaries(directory, `
      SELECT status, not_fully_idle, killed, workspace_uris FROM conversation_summaries WHERE conversation_id = ?
    `, id) ?? [];
    return row && { active: active(row), workspaces: row.workspace_uris };
  } catch { return undefined; }
}

export async function desktopActivity(directory, id) {
  return (await desktopSummary(directory, id))?.active;
}

const storedImagePattern = /(?:^|[\\/])([a-f0-9]{64}\.(?:jpeg|png|webp|gif))$/i;

function extractPhoneImages(raw) {
  const marker = '\n\n' + phoneImageHeader + '\n';
  let splitAt = raw.lastIndexOf(marker);
  let headerOffset = marker.length;
  if (splitAt < 0 && raw.startsWith(phoneImageHeader + '\n')) {
    splitAt = 0;
    headerOffset = phoneImageHeader.length + 1;
  }
  if (splitAt < 0) return { text: raw, images: undefined };
  const lines = raw.slice(splitAt + headerOffset).split(/\r?\n/).filter(Boolean);
  if (!lines.length) return { text: raw, images: undefined };
  const images = [];
  for (const line of lines) {
    if (!line.startsWith('- ')) return { text: raw, images: undefined };
    const match = storedImagePattern.exec(line.slice(2).trim());
    if (!match) return { text: raw, images: undefined };
    images.push('/api/images/' + match[1].toLowerCase());
  }
  return { text: raw.slice(0, splitAt), images };
}

function turnsHaveValidLocalImages(turns, imageStore) {
  if (!imageStore?.hasLocal) return true;
  for (const turn of turns) {
    for (const message of turn.messages ?? []) {
      for (const src of message.images ?? []) {
        if (!imageStore.hasLocal(src)) return false;
      }
      for (const src of Object.values(message.imageSources ?? {})) {
        if (!imageStore.hasLocal(src)) return false;
      }
    }
  }
  return true;
}

async function readFullTranscriptMap(fullFile) {
  const map = new Map();
  const info = await stat(fullFile).catch(() => null);
  if (!info?.isFile()) return map;
  const input = createReadStream(fullFile, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (Number.isSafeInteger(row?.step_index)) map.set(row.step_index, row);
    }
  } finally { lines.close(); input.destroy(); }
  return map;
}

function extractMediaImages(row, rawContent, imageStore, bases) {
  if (!imageStore) return [];
  const images = [];
  const seen = new Set();
  const add = (src) => {
    if (src && !seen.has(src)) {
      seen.add(src);
      images.push(src);
    }
  };
  for (const item of Array.isArray(row?.media) ? row.media : []) {
    if (!item || typeof item !== 'object') continue;
    const inlineData = item.data ?? item.inline_data?.data;
    if (typeof inlineData === 'string' && inlineData) {
      const mime = item.mime_type || item.mimeType || item.inline_data?.mime_type || 'image/png';
      add(imageStore.preview?.('data:' + mime + ';base64,' + inlineData));
    }
    const uri = item.uri ?? item.path;
    if (typeof uri === 'string' && uri) {
      add(imageStore.referenceLocal?.(uri, undefined, bases));
    }
  }
  if (typeof rawContent === 'string' && rawContent.includes('The user has uploaded')) {
    const metaMatch = /The user has uploaded \d+ image\(s\):\r?\n((?:- [^\r\n]+\r?\n?)+)/i.exec(rawContent);
    if (metaMatch) {
      for (const line of metaMatch[1].split(/\r?\n/)) {
        if (!line.startsWith('- ')) continue;
        add(imageStore.referenceLocal?.(line.slice(2).trim(), undefined, bases));
      }
    }
  }
  return images;
}

function extractGeneratedImage(content, row, imageStore, bases) {
  if (!imageStore) return [];
  const images = [];
  const seen = new Set();
  const add = (src) => {
    if (src && !seen.has(src)) {
      seen.add(src);
      images.push(src);
    }
  };
  for (const src of extractMediaImages(row, content, imageStore, bases)) add(src);
  if (typeof content === 'string') {
    const match = /Generated image is saved at\s+([^\r\n]+?)(?:\r?\n|$)/i.exec(content);
    if (match) {
      const rawPath = match[1].trim();
      const resolved = imageStore.referenceLocal?.(rawPath, undefined, bases) ??
        imageStore.referenceLocal?.(rawPath.replace(/\.+$/, ''), undefined, bases);
      add(resolved);
    }
  }
  return images;
}

function deduplicateTurnMessages(messages) {
  const embedded = new Set();
  for (const msg of messages) {
    if (msg._generated) continue;
    for (const src of msg.images ?? []) embedded.add(src);
    for (const src of Object.values(msg.imageSources ?? {})) embedded.add(src);
  }
  return messages
    .filter((msg) => !msg._generated || !msg.images?.every((src) => embedded.has(src)))
    .map(({ _generated: _, ...msg }) => msg);
}

// Antigravity publishes completed steps in its sidecar transcript. Only user
// requests, paired-phone notifications, visible model answers, and generated images belong in chat.
export async function desktopHistory(file, previous, { imageStore, bases = [] } = {}) {
  const info = await stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return { turns: [] };
  const stamp = info.size + ':' + info.mtimeMs;
  if (previous?.stamp === stamp && turnsHaveValidLocalImages(previous.turns, imageStore)) return previous;

  const brainDir = dirname(dirname(dirname(file)));
  const allBases = [...new Set([...bases, brainDir].filter(Boolean))];
  const fullFile = join(dirname(file), 'transcript_full.jsonl');
  let fullMapPromise;
  const getFullMap = () => (fullMapPromise ??= readFullTranscriptMap(fullFile).catch(() => new Map()));

  const rawRows = [];
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; } // Last line can still be growing.
      if (typeof row?.content !== 'string' || !Number.isSafeInteger(row.step_index)) continue;
      if (!['USER_INPUT', 'SYSTEM_MESSAGE', 'PLANNER_RESPONSE', 'GENERATE_IMAGE'].includes(row.type)) continue;
      rawRows.push(row);
    }
  } finally { lines.close(); input.destroy(); }

  const turns = [];
  for (let row of rawRows) {
    const truncated = Array.isArray(row.truncated_fields) &&
      (row.truncated_fields.includes('media') || row.truncated_fields.includes('content'));
    if (truncated) {
      const fullRow = (await getFullMap()).get(row.step_index);
      if (fullRow && typeof fullRow.content === 'string') row = fullRow;
    }
    const content = row.content;
    const id = 'step-' + row.step_index;
    const timestamp = Date.parse(row.created_at) || null;
    if (row.type === 'USER_INPUT' || row.type === 'SYSTEM_MESSAGE') {
      let text;
      if (row.type === 'USER_INPUT') {
        const end = content.lastIndexOf('\n</USER_REQUEST>');
        const prefix = '<USER_REQUEST>\n';
        text = content.startsWith(prefix) && end >= 0 ? content.slice(prefix.length, end) : content;
      } else {
        const marker = ' content=' + phonePrefix;
        const start = content.indexOf(marker);
        const end = content.lastIndexOf('\n</SYSTEM_MESSAGE>');
        if (start < 0 || end < start) continue;
        text = content.slice(start + marker.length, end);
      }
      const parsed = extractPhoneImages(text);
      const mediaImages = row.type === 'USER_INPUT' ? extractMediaImages(row, content, imageStore, allBases) : [];
      const mergedImages = [...new Set([...(parsed.images ?? []), ...mediaImages])];
      const prepared = prepareMessageContent(parsed.text, imageStore, { bases: allBases });
      turns.push({ id, status: 'completed', messages: [] });
      turns.at(-1).messages.push({
        id,
        role: 'user',
        text: prepared.text,
        ...(mergedImages.length ? { images: mergedImages } : {}),
        ...(prepared.imageSources ? { imageSources: prepared.imageSources } : {}),
        timestamp,
      });
      continue;
    }
    if (row.type === 'GENERATE_IMAGE') {
      const images = extractGeneratedImage(content, row, imageStore, allBases);
      if (!images.length) continue;
      if (!turns.length) turns.push({ id, status: 'completed', messages: [] });
      turns.at(-1).messages.push({ id, role: 'assistant', text: '', images, _generated: true, timestamp });
      continue;
    }
    if (row.type === 'PLANNER_RESPONSE') {
      const prepared = prepareMessageContent(content, imageStore, { bases: allBases });
      if (!turns.length) turns.push({ id, status: 'completed', messages: [] });
      turns.at(-1).messages.push({
        id,
        role: 'assistant',
        text: prepared.text,
        ...(prepared.imageSources ? { imageSources: prepared.imageSources } : {}),
        timestamp,
      });
    }
  }
  for (const turn of turns) turn.messages = deduplicateTurnMessages(turn.messages);
  return { stamp, turns };
}

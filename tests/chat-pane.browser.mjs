// Optional: make Playwright available and set CHROME_PATH if not using bundled Chromium.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { setWebHeaders } from '../lib/access.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const assets = new Set(['theme.js', 'app.js', 'index.html', 'styles.css', 'icons.svg', 'chat-pane.mjs',
  'message-markdown.mjs', 'codex.png', 'codex-link.png', 'antigravity.png', 'markdown-it.mjs']);
const threads = ['First', 'Second', 'Desktop'].map((title, i) => ({
  id: (i === 2 ? 'agy-' : '') + randomUUID(), title, desktop: i === 2, cwd: process.cwd(), status: 'idle', updatedAt: 100,
}));
const id = threads[0].id;
const streams = new Map();
const emit = (event, body) => streams.get(id).write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`);
const errors = [];
let pending, stopped, created, snapshot = null;
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  setWebHeaders(res);
  const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  const file = pathname.slice(1) || 'index.html';
  if (assets.has(file)) {
    const type = file.endsWith('js') ? 'text/javascript' : file.endsWith('html') ? 'text/html'
      : file.endsWith('css') ? 'text/css' : file.endsWith('svg') ? 'image/svg+xml' : 'image/png';
    const path = file === 'markdown-it.mjs' ? 'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs' : 'web/' + file;
    return res.writeHead(200, { 'Content-Type': type }).end(await readFile(path));
  }
  if (pathname === '/api/events') {
    const key = searchParams.get('id');
    streams.set(key, res);
    res.on('close', () => { if (streams.get(key) === res) streams.delete(key); });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    return res.write(`event: run\ndata: ${JSON.stringify(key === id ? snapshot : null)}\n\n`);
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const payload = raw && JSON.parse(raw);
  if (pathname === '/api/desktop') return json({ state: 'idle', connected: true });
  if (pathname === '/api/presence') return json({ computerName: 'Test' });
  if (pathname === '/api/threads') return json({ workspace: process.cwd(), threads: threads.slice(0, 2) });
  if (pathname === '/api/projects/antigravity') return json({ desktop: { connected: true, multiProject: true },
    projects: [{ name: 'Multi', id: 'multi', roots: ['/one', '/two'] }] });
  if (pathname === '/api/threads/antigravity') {
    if (req.method === 'GET') return json({ workspace: process.cwd(), threads: threads.slice(2) });
    created = payload;
    return json({ thread: threads[2] }, 201);
  }
  if (pathname === `/api/threads/${id}/send`) { pending = { json, payload }; return; }
  if (pathname === `/api/threads/${id}/stop`) { stopped = payload; return json({ error: 'changed' }, 409); }
  const thread = threads.find(t => pathname === '/api/threads/' + t.id);
  return thread ? json({ thread, turns: [], cursor: null }) : json({ error: 'unknown' }, 404);
});
async function until(check) {
  for (let i = 0; i < 150; i++) { if (check()) return; await delay(20); }
  throw new Error('Timed out waiting for fixture');
}
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  const open = async () => { await page.click('#codex-threads button'); await until(() => streams.has(id)); };
  await open();
  await page.fill('#codex-message', 'text draft');
  await page.setInputFiles('#codex-image-picker', 'web/codex.png');
  await page.waitForSelector('#codex-attachment-preview img');
  await page.click('#codex-send');
  await until(() => pending);
  assert.equal(pending.payload.images.length, 1);
  await page.click('#codex-back');
  await until(() => !streams.has(id));
  pending.json({ error: 'fixture failed' }, 503);
  pending = null;
  await open();
  await page.getByText('fixture failed', { exact: true }).waitFor();
  assert.equal(await page.inputValue('#codex-message'), 'text draft');
  assert.equal(await page.locator('#codex-attachment-preview img').count(), 1);
  // Re-enter while the request is still pending, then edit a new draft before it fails.
  await page.click('#codex-send');
  await until(() => pending);
  await page.click('#codex-back');
  await until(() => !streams.has(id));
  await open();
  await page.fill('#codex-message', 'new draft');
  pending.json({ error: 'conflict' }, 409);
  pending = null;
  await page.getByText('conflict', { exact: true }).waitFor();
  assert.equal(await page.inputValue('#codex-message'), 'new draft');
  assert.equal(await page.locator('#codex-attachment-preview img').count(), 1);
  await page.fill('#codex-message', 'start A');
  await page.click('#codex-send');
  await until(() => pending);
  assert.equal(pending.payload.images.length, 1);
  const run = key => ({ key, status: 'inProgress', turnId: randomUUID(), messages: [{ id: key, role: 'assistant', text: 'result ' + key }] });
  const a = run('A'), b = run('B');
  emit('run', a);
  await page.getByText('result A', { exact: true }).waitFor();
  emit('run', { ...a, status: 'completed' });
  emit('run', b);
  await page.getByText('result B', { exact: true }).waitFor();
  pending.json({ run: a }, 202);
  await page.waitForFunction(() => document.getElementById('codex-message').value === '');
  emit('run-patch', { key: 'B', fields: { status: 'completed' }, updates: [{ id: 'B', role: 'assistant', append: ' finished' }] });
  await page.getByText('result B finished', { exact: true }).waitFor();
  assert.equal(await page.getAttribute('#codex-send', 'aria-label'), '发送');
  assert.equal(await page.isVisible('#codex-stop'), false);
  assert.equal(await page.locator('#codex-attachment-preview img').count(), 0);
  const c = run('C');
  emit('run', c);
  snapshot = run('D');
  await page.click('#codex-stop');
  await page.getByText('result D', { exact: true }).waitFor();
  assert.deepEqual(stopped, { expectedRunKey: c.key, turnId: c.turnId });
  snapshot = run('E');
  emit('run-patch', { key: 'E', fields: {}, updates: [] });
  await page.getByText('result E', { exact: true }).waitFor();
  await page.click('[data-agent="antigravity"]');
  await page.click('#antigravity-list-new');
  const project = page.locator('#antigravity-project');
  const custom = page.locator('#antigravity-workspace-custom');
  const workspace = page.locator('#antigravity-workspace');
  await project.selectOption('outside-of-project');
  assert.equal(await workspace.isVisible(), false);
  await project.selectOption('');
  await workspace.selectOption('__custom__');
  await custom.fill('/test');
  assert.equal(await custom.isVisible(), true);
  await project.selectOption('multi');
  assert.equal(await workspace.isDisabled(), true);
  assert.equal(await custom.isDisabled(), true);
  assert.equal(await custom.isVisible(), false);
  await page.click('#antigravity-new-create');
  await until(() => created);
  assert.deepEqual(created, { projectId: 'multi' });
  assert.deepEqual(errors, []);
  console.log('PASS: mobile drafts, delayed ACK, SSE recovery, stop target, desktop and CLI directory controls');
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}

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
const listThreads = [...threads.slice(0, 2), ...Array.from({ length: 19 }, (_, i) => ({
  id: randomUUID(), title: `List ${i}`, cwd: '/archive', updatedAt: 99 - i, status: 'idle',
}))];
listThreads[1].cwd = 'C:\\Users\\Admin\\Documents\\Codex\\2026-12-16\\new-chat';
Object.assign(listThreads[2], { projectId: 'mixed', cwd: '/worktree', status: 'active' });
listThreads[3].cwd = 'd:/WORK/second/';
listThreads[4].cwd = 'D:\\one\\shared';
listThreads[5].cwd = 'D:\\two\\shared';
listThreads[6].cwd = '';
const cli = { ...threads[2], id: 'agy-' + randomUUID(), title: 'Command', desktop: false, source: 'cli' };
let moreRequests = 0;
const streams = new Map();
const emit = (event, body) => streams.get(id).write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`);
const errors = [];
let pending, stopped, created, snapshot = null;
let copyHistory, historyFailure, delayedHistory;
let claims = 0, confirmations = 0;
const original = '**保留格式**\n\n```js\n  const a = 1;\n```';
const earlyTurn = { id: 'early', messages: [{ id: 'early-1', role: 'user', text: '第一条' }] };
const midTurn = { id: 'mid', messages: [{ id: 'mid-1', role: 'assistant', text: '第二条' }] };
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  setWebHeaders(res);
  const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  const file = pathname.slice(1) || 'index.html';
  if (file === 'pair' || file === 'pair.js') {
    const type = file === 'pair' ? 'text/html' : 'text/javascript';
    return res.writeHead(200, { 'Content-Type': type }).end(await readFile(file === 'pair' ? 'relay/pair.html' : 'relay/pair.js'));
  }
  if (pathname === '/claim') return ++claims === 1 ? json({ error: 'offline' }, 503) : json({ code: '123456' }, 202);
  if (pathname === '/pair/complete') return ++confirmations === 1 ? json({}, 401) : json({ ok: true });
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
  if (pathname === '/api/projects') return json({ projects: [
    { id: 'mixed', name: 'Mixed', roots: ['D:\\work\\second', '/different'] },
    { id: 'shared-one', name: 'D:\\one\\shared', roots: ['D:\\one\\shared'] },
    { id: 'shared-two', name: 'D:\\two\\shared', roots: ['D:\\two\\shared'] },
  ] });
  if (pathname === '/api/threads') {
    const workspace = process.cwd();
    if (searchParams.has('archived')) return json({ workspace, threads: [threads[1]] });
    if (searchParams.get('cursor') === 'more + 2') {
      moreRequests++;
      // Overlap a row to simulate a conversation moving between page requests.
      return json({ workspace, threads: listThreads.slice(19), nextCursor: null });
    }
    const limit = Number(searchParams.get('limit'));
    return json({ workspace, threads: listThreads.slice(0, limit), nextCursor: limit < listThreads.length ? 'more + 2' : null });
  }
  if (pathname === '/api/projects/antigravity') return json({ desktop: { connected: true, multiProject: true },
    projects: [{ name: 'Multi', id: 'multi', roots: ['/one', '/two'] }] });
  if (pathname === '/api/threads/antigravity') {
    if (req.method === 'GET') return json({ workspace: process.cwd(),
      threads: [searchParams.get('source') === 'cli' ? cli : threads[2]] });
    created = payload;
    return json({ thread: threads[2] }, 201);
  }
  if (pathname === `/api/threads/${id}/send`) { pending = { json, payload }; return; }
  if (pathname === `/api/threads/${id}/stop`) { stopped = payload; return json({ error: 'changed' }, 409); }
  const thread = [...listThreads, threads[2], cli].find(t => pathname === '/api/threads/' + t.id);
  if (thread === threads[0] && copyHistory) {
    const cursor = searchParams.get('cursor');
    if (cursor === 'page 2') {
      if (historyFailure === 'delay') { delayedHistory = json; return; }
      if (historyFailure === 'error') return json({ error: 'fixture history error' }, 503);
      return json({ thread, turns: [midTurn, copyHistory], cursor: historyFailure === 'loop' ? cursor : 'page 1' });
    }
    if (cursor === 'page 1') return json({ thread, turns: [earlyTurn, midTurn], cursor: null });
    return json({ thread, turns: [copyHistory], cursor: 'page 2' });
  }
  if (thread === threads[2]) return json({ thread, turns: [midTurn], cursor: null });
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
  // Exercise both clipboard paths without writing the OS clipboard.
  await page.addInitScript(() => {
    window.copies = [];
    Object.defineProperty(navigator, 'clipboard', { get() {
      if (window.copyMode === 'http') return undefined;
      return { writeText: async text => {
        if (window.copyMode === 'denied') throw new Error('denied');
        window.copies.push(text);
      } };
    } });
    document.execCommand = command => {
      const field = document.activeElement;
      if (command !== 'copy' || window.copyMode !== 'http' || !field.readOnly) return false;
      window.copies.push(field.value.slice(field.selectionStart, field.selectionEnd));
      return true;
    };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  const row = key => page.locator(`#codex-threads .thread[data-thread-id="${key}"]`);
  const open = async (key = id) => { await row(key).click(); await until(() => streams.has(key)); };
  const view = async mode => {
    await page.click('#codex-list-view');
    await page.click(`#codex-view-dialog [data-mode="${mode}"]`);
    assert.equal(await page.isVisible('#codex-view-dialog'), false);
    assert.equal(await page.getAttribute('#codex-view-dialog [aria-pressed="true"]', 'data-mode'), mode);
    if (mode !== 'archived') await page.waitForSelector(`#codex-thread-rows[data-mode="${mode}"]`);
  };
  const groups = page.locator('#codex-threads .thread-group');
  const mixed = groups.filter({ hasText: 'Mixed' });
  await mixed.waitFor();
  assert.equal(await groups.first().locator('.group-name').textContent(), 'Mixed');
  assert.equal(await mixed.locator('.group-count').textContent(), '2');
  assert.deepEqual(await groups.locator('.group-name small').allTextContents(), ['D:\\one\\shared', 'D:\\two\\shared']);
  assert.equal(await groups.getByText('new-chat', { exact: true }).count(), 0);
  assert.equal(await groups.last().locator('.group-name').textContent(), '未分组');
  assert.equal(await groups.last().locator('.group-count').textContent(), '16');
  assert.equal(await groups.last().locator(`[data-thread-id="${listThreads[1].id}"]`).count(), 1);
  assert.equal(await groups.last().locator(`[data-thread-id="${listThreads[6].id}"]`).count(), 1);
  for (const width of [320, 701, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 768 });
    assert.equal(await page.isVisible('#codex-list-sources'), false);
    assert.equal(await page.isVisible('#codex-list-view span'), true);
    assert.equal(await page.textContent('#codex-list-view span'), '按项目');
    assert.deepEqual(await page.locator('.list-tools:visible, .threads:visible')
      .evaluateAll(nodes => nodes.filter(n => n.scrollWidth > n.clientWidth).map(n => n.className)), [], `overflow at ${width}`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await mixed.locator('.group-heading').click();
  await page.reload();
  await mixed.waitFor();
  assert.equal(await mixed.locator('.group-heading').getAttribute('aria-expanded'), 'false');
  assert.equal(await mixed.locator('.thread-running').isVisible(), true);
  assert.equal(await mixed.locator('.thread-running').textContent(), '1 条执行中');
  await mixed.locator('.group-heading').click();
  await page.click('#codex-more-threads');
  const last = listThreads.at(-1).id;
  await row(last).waitFor();
  assert.equal(await groups.locator('.thread').count(), 21);
  assert.equal(await page.isVisible('#codex-more-threads'), false);
  await page.click('#codex-refresh');
  await until(() => moreRequests >= 2);
  await open(last);
  await page.fill('#codex-message', 'draft');
  await page.click('#codex-back');
  await until(() => moreRequests >= 3);
  await row(last).waitFor();
  const active = listThreads[2].id;
  await open(active);
  await page.fill('#codex-message', 'follow-up');
  await page.click('#codex-back');
  await view('status');
  assert.deepEqual(await groups.locator('.group-name').allTextContents(), ['执行中', '有草稿', '空闲']);
  assert.deepEqual(await groups.locator('.group-count').allTextContents(), ['1', '1', '19']);
  assert.equal(await row(active).locator('.thread-draft').textContent(), '草稿');
  assert.equal(await groups.nth(1).locator('.thread').getAttribute('data-thread-id'), last);
  await view('recent');
  assert.equal(await page.locator('#codex-threads .thread').count(), 20);
  assert.equal(await row(last).count(), 0);
  await view('status');
  await page.reload();
  await page.waitForSelector('#codex-thread-rows[data-mode="status"] .thread');
  assert.equal(await page.locator('#pane-codex .list-tools').getByText('归档').count(), 0);
  assert.equal(await page.locator('#codex-view-dialog [data-mode]').last().textContent(), '归档');
  await view('archived');
  await row(threads[1].id).waitFor();
  assert.equal(await page.textContent('#codex-list-view span'), '归档');
  assert.equal(await page.locator('#codex-threads .thread').count(), 1);
  assert.equal(await groups.count(), 0);
  await page.reload();
  await row(threads[1].id).waitFor();
  assert.equal(await page.textContent('#codex-list-view span'), '归档');
  await open(threads[1].id);
  assert.equal(await page.isVisible('#codex-archived-note'), true);
  assert.equal(await page.isVisible('#codex-composer'), false);
  await page.click('#codex-back');
  await page.click('#codex-list-view');
  assert.equal(await page.locator('#codex-archived:focus').count(), 1);
  await page.keyboard.press('Escape');
  await view('status');
  await page.waitForSelector('#codex-thread-rows[data-mode="status"] .thread');
  await view('archived');
  await row(threads[1].id).waitFor();
  await view('project');
  await mixed.waitFor();
  await view('status');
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
  await page.setViewportSize({ width: 320, height: 340 });
  const transcript = page.locator('#codex-transcript');
  assert.equal(await page.textContent('#codex-chat-error'), 'changed');
  assert.ok((await transcript.boundingBox()).height >= 135);
  await page.click('#codex-back');
  await until(() => !streams.has(id));
  await page.setViewportSize({ width: 390, height: 844 });
  copyHistory = { id: snapshot.turnId, status: 'inProgress', messages: [
    { id: 'prompt', role: 'user', text: original, images: ['unavailable'] },
    { id: 'E', role: 'assistant', text: 'stale text' },
  ] };
  await open();
  await page.waitForSelector('#codex-older');
  emit('run-patch', { key: 'E', fields: { fileAccess: 'workspaceWrite' },
    updates: [{ id: 'E', role: 'assistant', append: ' live' }] });
  await page.getByText('result E live', { exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 340 });
  await page.waitForFunction(() => {
    const node = document.getElementById('codex-transcript');
    return node.scrollHeight - node.scrollTop - node.clientHeight <= 1;
  });
  assert.ok((await transcript.boundingBox()).height >= 160);
  assert.ok((await page.locator('#codex-stop').boundingBox()).height >= 44);
  const copies = () => page.evaluate(() => window.copies);
  await page.click('#codex-messages .user .copy-message');
  await page.getByText('已复制', { exact: true }).waitFor();
  assert.deepEqual(await copies(), [original]);
  await page.click('#codex-actions');
  await page.click('#codex-copy-thread');
  await page.getByText('已复制整段对话').waitFor();
  const conversation = '我：\n第一条\n\nCodex：\n第二条\n\n我：\n[图片]\n' + original + '\n\nCodex：\nresult E live';
  assert.deepEqual(await copies(), [original, conversation]);
  assert.equal(await page.locator('#codex-messages .message').count(), 2);
  for (const mode of ['error', 'loop']) {
    historyFailure = mode;
    await page.click('#codex-copy-thread');
    await page.waitForSelector('#codex-copy-error');
    assert.match(await page.textContent('#codex-copy-error'), /未复制/);
  }
  historyFailure = 'delay';
  await page.click('#codex-copy-thread');
  await until(() => delayedHistory);
  await page.click('#codex-manage-close');
  await page.click('#codex-back');
  delayedHistory({ turns: [midTurn], cursor: null });
  await page.click('#desktop-controls');
  await page.selectOption('#settings-limit', '50');
  assert.equal(await page.inputValue('#codex-recent-limit'), '50');
  await page.click('.settings-close');
  await page.setViewportSize({ width: 390, height: 844 });
  historyFailure = null;
  await open();
  assert.equal(await page.isVisible('#agent-switch'), false);
  await page.click('#codex-back');
  await page.click('[data-agent="antigravity"]');
  assert.deepEqual(await copies(), [original, conversation]);
  assert.equal(await page.inputValue('#antigravity-recent-limit'), '20');
  await page.waitForSelector('#antigravity-thread-rows[data-mode="project"] .thread');
  await page.click('#antigravity-list-view');
  assert.deepEqual(await page.locator('#antigravity-view-dialog [data-mode]').allTextContents(), ['最近', '按项目', '按状态']);
  await page.keyboard.press('Escape');
  await page.click('#antigravity-cli-source');
  await page.locator('#antigravity-threads').getByText('Command').waitFor();
  await page.click('#antigravity-desktop-source');
  await page.locator('#antigravity-threads').getByText('Desktop').waitFor();
  await page.click('#antigravity-list-new');
  const project = page.locator('#antigravity-project');
  const custom = page.locator('#antigravity-workspace-custom');
  const workspace = page.locator('#antigravity-workspace');
  await project.selectOption('outside-of-project');
  assert.equal(await workspace.isVisible(), false);
  await project.selectOption('');
  await workspace.selectOption('/two');
  assert.equal(await page.textContent('#antigravity-workspace-path'), '/two');
  await workspace.selectOption('__custom__');
  assert.equal(await page.isVisible('#antigravity-workspace-path'), false);
  await custom.fill('/test');
  assert.equal(await custom.isVisible(), true);
  await project.selectOption('multi');
  assert.equal(await workspace.isDisabled(), true);
  assert.equal(await custom.isDisabled(), true);
  assert.equal(await custom.isVisible(), false);
  await page.click('#antigravity-new-create');
  await until(() => created);
  assert.deepEqual(created, { projectId: 'multi' });
  await page.evaluate(() => { window.copyMode = 'http'; });
  await page.click('#antigravity-messages .copy-message');
  await page.click('#antigravity-actions');
  assert.equal(await page.isVisible('#antigravity-archive-action'), false);
  assert.equal(await page.isVisible('#antigravity-name'), false);
  await page.click('#antigravity-copy-thread');
  await page.getByText('已复制整段对话').waitFor();
  assert.deepEqual((await copies()).slice(2), ['第二条', 'Antigravity：\n第二条']);
  await page.evaluate(() => { window.copyMode = 'denied'; });
  await page.click('#antigravity-copy-thread');
  const manual = page.locator('#antigravity-copy-content');
  await manual.waitFor();
  assert.equal(await manual.inputValue(), 'Antigravity：\n第二条');
  assert.equal(await manual.evaluate(node => node.selectionEnd - node.selectionStart === node.value.length), true);
  await page.keyboard.press('Escape');
  await page.click('#antigravity-manage-close');
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 768 });
    assert.equal(await page.isVisible('#agent-switch'), false);
    assert.equal(await page.isVisible('#codex-thread-rows'), width > 700);
    assert.equal(await page.isVisible('#antigravity-transcript'), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  await page.setViewportSize({ width: 320, height: 568 });
  const origin = new URL(page.url()).origin;
  const reader = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  historyFailure = null;
  await reader.goto(origin);
  await reader.locator('#codex-threads .thread[data-thread-id="' + id + '"]').click();
  await reader.locator('#codex-older').waitFor();
  const pullDown = () => reader.locator('#codex-transcript').evaluate(node => {
    node.scrollTop = 0;
    const touch = y => new Touch({ identifier: 1, target: node, clientX: 100, clientY: y });
    node.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(100)] }));
    node.dispatchEvent(new TouchEvent('touchend', { changedTouches: [touch(200)] }));
  });
  await reader.evaluate(() => { window.originalDocument = true; });
  for (const cursor of ['page 2', 'page 1']) {
    await Promise.all([reader.waitForResponse(r => new URL(r.url()).searchParams.get('cursor') === cursor), pullDown()]);
    await reader.waitForFunction(() => !document.querySelector('#codex-older').disabled);
  }
  await reader.locator('#codex-older').waitFor({ state: 'hidden' });
  await reader.setViewportSize({ width: 320, height: 340 });
  await reader.locator('#codex-transcript').evaluate(node => { node.scrollTop = 0; });
  await reader.getByRole('button', { name: '返回底部' }).click();
  await reader.locator('#codex-jump-bottom').waitFor({ state: 'hidden' });
  assert.ok(await reader.locator('#codex-transcript').evaluate(node =>
    node.scrollHeight - node.clientHeight - node.scrollTop <= 1));

  assert.equal(await reader.evaluate(() => window.originalDocument), true);
  await Promise.all([reader.waitForNavigation(), pullDown()]);
  assert.equal(await reader.evaluate(() => window.originalDocument), undefined);
  await reader.close();
  await page.goto(origin + '/pair#' + '0'.repeat(48));
  await page.getByRole('button', { name: '重试' }).click();
  await page.getByText('123456').waitFor();
  assert.equal(page.url(), origin + '/pair');
  assert.equal(await page.locator('a').count(), 0);
  await until(() => confirmations === 1);
  assert.equal(await page.isVisible('#waiting'), true);
  await page.waitForURL(origin + '/');
  assert.equal(claims, 2);
  assert.equal(confirmations, 2);
  assert.deepEqual(errors, []);
  console.log('PASS: list views, grouping, pagination, drafts, SSE, stop, copying, clipboard fallbacks, settings, directories, responsive panes and remote pairing');
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}

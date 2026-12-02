import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { Antigravity } from '../lib/antigravity.mjs';
import { AgyAcp } from '../lib/agy-acp.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { phonePrefix, serveDesktopBridge, takePhoneInput } from '../lib/agy-desktop.mjs';

class Agent extends EventEmitter {
  id = randomUUID();
  loads = 0;
  requests = [];
  async call(method, params) {
    this.requests.push({ method, params });
    if (method === 'session/list') return { sessions: [{ sessionId: this.id, title: '历史会话', cwd: process.cwd() }] };
    if (method === 'session/new') return { sessionId: this.id };
    if (method === 'session/load') {
      this.loads++;
      await tick();
      for (let i = 0; i < 8; i++) {
        this.chunk('user', 'question ' + i);
        this.chunk('agent', 'answer ');
        this.chunk('agent', String(i));
      }
      return {};
    }
    if (method === 'session/prompt') return new Promise(resolve => { this.finish = resolve; });
    assert.fail('Unexpected request ' + method);
  }
  notify(method, params) { this.requests.push({ method, params }); }
  chunk(role, text) {
    this.emit('update', { sessionId: this.id, update: { sessionUpdate: role + '_message_chunk', content: { type: 'text', text } } });
  }
  permission(reply) {
    this.emit('permission', { sessionId: this.id, toolCall: { title: '读取文件', rawInput: { path: 'README.md' } },
      options: [{ optionId: 'once', name: '允许一次' }, { optionId: 'deny', name: '拒绝' }] }, reply);
  }
  close() {}
}

async function profileStore(root, profile) {
  const directory = join(root.path, profile);
  await mkdir(join(directory, 'conversations'), { recursive: true });
  const db = new DatabaseSync(join(directory, 'conversation_summaries.db'));
  root.databases.push(db);
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT,
    status TEXT, not_fully_idle NUMERIC, killed NUMERIC, app_data_dir TEXT, step_count INTEGER,
    parent_conversation_id TEXT
  )`);
  const upsert = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  return {
    directory,
    async save(id, { title = '历史会话', cwd = pathToFileURL(process.cwd()).href, updatedAt = '2026-11-01',
      status = '', active = 0, killed = 0, owner = profile, steps = 2, parent = '', hasFile = true } = {}) {
      upsert.run(id, title, JSON.stringify(cwd ? [cwd] : []), updatedAt, status, active, killed, join(root.path, owner), steps, parent);
      if (hasFile) await writeFile(join(directory, 'conversations', id + '.db'), '');
    },
    async transcript(id, steps) {
      const logs = join(directory, 'brain', id, '.system_generated', 'logs');
      await mkdir(logs, { recursive: true });
      await writeFile(join(logs, 'transcript.jsonl'), steps.map(row => JSON.stringify(row)).join('\n'));
    },
  };
}

async function profiles(t) {
  const root = { path: await mkdtemp(join(tmpdir(), 'clink-agy-profiles-')), databases: [] };
  t.after(async () => {
    for (const db of root.databases) db.close();
    await rm(root.path, { recursive: true, force: true });
  });
  return root;
}

test('offline CLI history paging and authorized original-ID continuation', async (t) => {
  const agent = new Agent();
  const root = await profiles(t);
  const cli = await profileStore(root, 'antigravity-cli');
  const { id } = agent;
  await cli.save(id);
  await cli.transcript(id, Array.from({ length: 8 }, (_, i) => [
    { step_index: 2 * i, type: 'USER_INPUT', content: 'question ' + i },
    { step_index: 2 * i + 1, type: 'PLANNER_RESPONSE', content: 'answer ' + i },
  ]).flat());
  const guards = [];
  const backend = new Antigravity(process.cwd(), {}, {
    clients: agent, projectsDir: root.path, desktopDir: join(root.path, 'antigravity'),
    permitNetwork: async ({ scope }) => { guards.push(scope); },
  });
  t.after(() => backend.close());
  assert.equal((await backend.list(10)).threads[0].id, 'agy-' + id);
  const [page, latest] = await Promise.all([backend.read(id, null, false), backend.read(id, null, true)]);
  assert.equal(agent.loads, 0);
  assert.deepEqual(agent.requests, []);
  assert.deepEqual(guards, []);
  assert.equal(page.turns.length, 6);
  assert.equal(latest.turns[0].messages[1].text, 'answer 7');
  assert.equal((await backend.read(id, page.cursor)).turns.length, 2);
  const { run } = await backend.send(id, 'hello', [{ url: 'data:image/png;base64,AAAA', src: '/api/images/test.png' }]);
  assert.equal(agent.loads, 1);
  assert.deepEqual(guards, ['cli']);
  const prompt = agent.requests.at(-1);
  assert.deepEqual(prompt.params, { sessionId: id, prompt: [{ type: 'text', text: 'hello' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }] });
  await assert.rejects(backend.send(id, 'duplicate', []), { status: 409 });
  agent.chunk('agent', 'par');
  const snapshot = backend.run(id);
  agent.chunk('agent', 'tial');
  assert.equal(snapshot.messages.at(-1).text, 'par');
  assert.equal(backend.run(id).messages.at(-1).text, 'partial');
  agent.finish({ stopReason: 'end_turn' });
  await tick();
  const saved = await backend.read(id, null, true);
  assert.equal(saved.turns[0].id, run.turnId);
  assert.equal(saved.turns[0].status, 'completed');
  assert.equal(saved.turns[0].messages.length, 2);
});

test('permission decisions are tied to the current session and request, stop cancels outstanding choices', async (t) => {
  const agent = new Agent();
  const backend = new Antigravity(process.cwd(), {}, { clients: agent });
  t.after(() => backend.close());
  const { id } = agent;
  const replies = [];
  await backend.create();
  agent.permission(reply => replies.push(reply));
  assert.deepEqual(replies.pop(), { outcome: 'cancelled' });
  await backend.send(id, 'hi', []);
  agent.permission(reply => replies.push(reply));
  const { key, detail } = backend.run(id).permission;
  assert.match(detail, /README\.md/);
  assert.throws(() => backend.decide(randomUUID(), key, 'once'), { status: 409 });
  assert.throws(() => backend.decide(id, key, 'bogus'), { status: 400 });
  assert.equal(replies.length, 0);
  backend.decide(id, key, 'deny');
  assert.deepEqual(replies.pop(), { outcome: 'selected', optionId: 'deny' });
  assert.throws(() => backend.decide(id, key, 'once'), { status: 409 });
  agent.permission(reply => replies.push(reply));
  backend.interrupt(id);
  assert.deepEqual(agent.requests.at(-1), { method: 'session/cancel', params: { sessionId: id } });
  assert.deepEqual(replies.pop(), { outcome: 'cancelled' });
  assert.equal(backend.run(id).permission, null);
  agent.finish({ stopReason: 'cancelled' });
  await tick();
  assert.equal(backend.run(id).status, 'interrupted');
});

test('local profiles ignore mirrors and nested rows and report legacy history without connecting', async (t) => {
  const root = await profiles(t);
  const cli = new Agent();
  const desktop = new Agent();
  desktop.profile = 'antigravity';
  const desktopStore = await profileStore(root, desktop.profile);
  const cliStore = await profileStore(root, 'antigravity-cli');
  const ideStore = await profileStore(root, 'antigravity-ide');
  const legacy = randomUUID(), nested = randomUUID(), mirror = randomUUID(), empty = randomUUID();
  await desktopStore.save(desktop.id, { title: 'desktop' });
  await cliStore.save(desktop.id, { owner: 'antigravity', title: 'wrong mirror', updatedAt: '2026-11-02' });
  await desktopStore.save(nested, { parent: desktop.id });
  await desktopStore.save(mirror, { hasFile: false });
  await cliStore.save(cli.id, { title: 'cli' });
  await ideStore.save(legacy, { title: 'legacy log' });
  await ideStore.transcript(legacy, []);
  await ideStore.save(empty, { title: 'empty', steps: 0 });
  const backend = new Antigravity(process.cwd(), {}, { clients: [cli, desktop], projectsDir: root.path, desktopDir: desktopStore.directory });
  t.after(() => backend.close());
  const { threads } = await backend.list(10);
  assert.deepEqual(threads.map(({ title }) => title), ['desktop', 'cli', 'legacy log', 'empty']);
  assert.equal(threads[0].cwd, process.cwd());
  assert.equal(threads[0].desktop, true);
  await assert.rejects(backend.read(legacy), { status: 409, code: 'agy_history_unavailable' });
  await assert.rejects(backend.read(cli.id), { status: 409, code: 'agy_history_unavailable' });
  assert.deepEqual((await backend.read(empty)).turns, []);
  assert.deepEqual(cli.requests, []);
  assert.deepEqual(desktop.requests, []);
});

test('missing CLI reports an actionable error and can be retried', async (t) => {
  const previous = process.env.CODEX_LINK_AGY_EXECUTABLE;
  process.env.CODEX_LINK_AGY_EXECUTABLE = join(process.cwd(), 'missing-agy-' + randomUUID());
  const client = new AgyAcp(process.cwd());
  t.after(() => {
    client.close();
    if (previous === undefined) delete process.env.CODEX_LINK_AGY_EXECUTABLE;
    else process.env.CODEX_LINK_AGY_EXECUTABLE = previous;
  });
  for (let i = 0; i < 2; i++) await assert.rejects(client.call('session/list', {}), { status: 503, message: /安装/ });
});

test('desktop activity updates the list without opening the session and is ranked before the limit', async t => {
  const root = await profiles(t);
  const desktop = await profileStore(root, 'antigravity');
  const agent = new Agent();
  const recent = randomUUID();
  const cwd = process.cwd();
  await desktop.save(recent, { updatedAt: '2026-11-02' });
  await desktop.save(agent.id);
  const backend = new Antigravity(cwd, {}, { clients: agent, projectsDir: root.path, desktopDir: desktop.directory });
  t.after(() => backend.close());
  const firstRow = async () => (await backend.list(1)).threads.map(({ id, status }) => [id, status]);
  assert.deepEqual(await firstRow(), [['agy-' + recent, 'idle']]);
  await desktop.save(agent.id, { status: 'CASCADE_RUN_STATUS_RUNNING', active: 1 });
  assert.deepEqual(await firstRow(), [['agy-' + agent.id, 'active']]);
  await desktop.save(agent.id, { status: 'CASCADE_RUN_STATUS_IDLE', active: 1 });
  assert.deepEqual(await firstRow(), [['agy-' + agent.id, 'active']]);
  await desktop.save(agent.id, { status: 'CASCADE_RUN_STATUS_CANCELING' });
  assert.deepEqual(await firstRow(), [['agy-' + agent.id, 'active']]);
  await desktop.save(agent.id, { status: 'CASCADE_RUN_STATUS_RUNNING', active: 1, killed: 1 });
  assert.deepEqual(await firstRow(), [['agy-' + recent, 'idle']]);
  await desktop.save(agent.id, { status: 'CASCADE_RUN_STATUS_IDLE' });
  assert.deepEqual(await firstRow(), [['agy-' + recent, 'idle']]);
  assert.deepEqual(agent.requests, []);
});

test('native desktop receives both turns on the same ID and reopens from disk after a host restart', async t => {
  const root = await profiles(t);
  const desktopStore = await profileStore(root, 'antigravity');
  const cli = new Agent(), desktop = new Agent();
  desktop.profile = 'antigravity';
  const first = randomUUID(), second = randomUUID();
  const cwd = process.cwd();
  for (const [id, name] of [[first, 'Alpha'], [second, 'Beta']]) {
    await writeFile(join(root.path, id + '.json'), JSON.stringify({ id, name, projectResources: {
      resources: [{ gitFolder: { folderUri: pathToFileURL(cwd).href } }],
    } }));
  }
  const calls = [];
  const guards = [];
  const desktopSession = async (...args) => { calls.push(args); return desktop.id; };
  const backend = new Antigravity(cwd, {}, {
    clients: [cli, desktop], projectsDir: root.path, desktop: desktopSession, desktopDir: desktopStore.directory,
    boundProject: async () => second, permitNetwork: async ({ scope }) => { guards.push(scope); },
  });
  t.after(() => backend.close());
  assert.deepEqual((await backend.projects()).map(p => p.name), ['Beta']);
  await assert.rejects(backend.create(cwd, first, 'wrong project'), { status: 409 });
  await assert.rejects(backend.create(cwd, randomUUID()), { status: 409 });
  await assert.rejects(backend.create(cwd, second), { status: 400 });
  const created = await backend.create(cwd, second, 'hello');
  assert.equal(created.id, 'agy-' + desktop.id);
  assert.deepEqual(calls, [['create', second, 'hello']]);
  await assert.rejects(backend.send(desktop.id, 'early duplicate'), { status: 409 });
  assert.deepEqual(guards, ['desktop']);
  await desktopStore.save(desktop.id);
  const steps = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'first answer' },
  ];
  const persist = () => desktopStore.transcript(desktop.id, steps);
  await persist();
  assert.equal((await backend.read(desktop.id)).turns[0].messages[0].text, 'hello');
  await backend.send(desktop.id, 'follow-up');
  assert.deepEqual(calls.at(-1), ['message', desktop.id, 'follow-up']);
  await desktopStore.save(desktop.id, { status: 'CASCADE_RUN_STATUS_RUNNING', active: 1 });
  steps.push({ step_index: 2, type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=system content=' + phonePrefix + 'follow-up\n</SYSTEM_MESSAGE>' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: 'second answer' });
  await persist();
  await backend.follow(desktop.id);
  assert.equal(backend.run(desktop.id).messages.at(-1).text, 'second answer');
  assert.equal(backend.run(desktop.id).status, 'inProgress');
  const desktopStatus = async () => (await backend.list(10)).threads.find(thread => thread.id === 'agy-' + desktop.id)?.status;
  assert.equal(await desktopStatus(), 'active');
  await desktopStore.save(desktop.id, { status: 'CASCADE_RUN_STATUS_IDLE' });
  assert.equal(await desktopStatus(), 'idle');
  assert.equal(backend.run(desktop.id).status, 'completed');
  await backend.send(desktop.id, 'native user input');
  steps.push({ step_index: 4, type: 'USER_INPUT', content: '<USER_REQUEST>\nnative user input\n</USER_REQUEST>' },
    { step_index: 5, type: 'SYSTEM_MESSAGE', content: '请处理本轮从配对手机发来的用户消息。' },
    { step_index: 6, type: 'PLANNER_RESPONSE', content: 'third answer' });
  await persist();
  await backend.follow(desktop.id);
  assert.deepEqual(backend.run(desktop.id).messages.map(message => message.text), ['native user input', 'third answer']);
  assert.throws(() => backend.interrupt(desktop.id), { status: 409 });
  assert.deepEqual(desktop.requests, []);
  assert.deepEqual(cli.requests, []);
  assert.deepEqual(guards, ['desktop', 'desktop', 'desktop']);
  const reopened = new Antigravity(cwd, {}, {
    clients: desktop, projectsDir: root.path, desktop: desktopSession, desktopDir: desktopStore.directory, boundProject: async () => second,
  });
  t.after(() => reopened.close());
  const restored = await reopened.read(desktop.id);
  assert.equal(restored.thread.desktop, true);
  assert.equal(restored.turns[1].messages[0].text, 'follow-up');
});

test('guard refusal leaves local browser working and starts no upstream', async t => {
  const root = await profiles(t);
  const cwd = process.cwd();
  const cli = new Agent(), desktop = new Agent();
  desktop.profile = 'antigravity';
  const desktopStore = await profileStore(root, desktop.profile);
  const cliStore = await profileStore(root, 'antigravity-cli');
  await desktopStore.save(desktop.id);
  await cliStore.save(cli.id);
  const first = { step_index: 0, type: 'USER_INPUT', content: 'hello' };
  await desktopStore.transcript(desktop.id, [first]);
  await cliStore.transcript(cli.id, [first]);
  const project = randomUUID();
  await writeFile(join(root.path, project + '.json'), JSON.stringify({ id: project, name: 'Project' }));
  const scopes = [];
  const failure = Object.assign(new Error('proxy unavailable'), { status: 503, code: 'agy_proxy_unavailable' });
  const backend = new Antigravity(cwd, {}, {
    clients: [cli, desktop], projectsDir: root.path, desktop: async () => assert.fail('desktop upstream started'),
    desktopDir: desktopStore.directory, boundProject: async () => project,
    permitNetwork: async ({ scope }) => { scopes.push(scope); throw failure; },
  });
  t.after(() => backend.close());
  assert.equal((await backend.list(10)).threads.length, 2);
  assert.equal((await backend.read(desktop.id)).turns.length, 1);
  assert.equal((await backend.read(cli.id)).turns.length, 1);
  assert.deepEqual(scopes, []);
  await assert.rejects(backend.send(desktop.id, 'no'), error => error === failure);
  await assert.rejects(backend.send(cli.id, 'no'), error => error === failure);
  await assert.rejects(backend.create(cwd, project, 'no'), error => error === failure);
  await assert.rejects(backend.create(cwd), error => error === failure);
  assert.deepEqual(scopes, ['desktop', 'cli', 'desktop', 'cli']);
  assert.deepEqual(cli.requests, []);
  assert.deepEqual(desktop.requests, []);
});

test('desktop sidecar uses agentapi and refuses requests outside its configured project', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clink-agy-ipc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID(), projectId = randomUUID();
  const dir = join(root, 'sidecars', 'codex-link-desktop');
  await mkdir(dir, { recursive: true });
  const config = projectId => writeFile(join(root, 'config.json'), JSON.stringify({
    sidecars: { 'codex-link-desktop': { enabled: true, projectId } },
  }));
  await config(projectId);
  const received = [];
  const connectionFile = join(dir, 'connection.json');
  const hook = (conversationId, invocationNum = 0) => takePhoneInput({
    hookEventName: 'PreInvocation', conversationId, invocationNum,
  }, connectionFile);
  const bridge = await serveDesktopBridge(dir, async (...args) => {
    received.push(args);
    if (args[0] === 'send-message') {
      assert.equal(args[2], id);
      assert.deepEqual(await hook(randomUUID()), {});
      assert.deepEqual(await hook(id, 1), {});
      assert.deepEqual(await hook(id), { injectSteps: [{ userMessage: '手机\n下一条' }] });
      assert.deepEqual(await hook(id), {});
    }
    return JSON.stringify({ conversationId: id });
  });
  t.after(() => new Promise(resolve => bridge.close(resolve)));
  const { socketPath, key } = JSON.parse(await readFile(connectionFile, 'utf8'));
  function post(path, token, payload) {
    return new Promise((resolve, reject) => {
      const r = request({ socketPath, path, method: 'POST', headers: { 'X-Codex-Link-Key': token } }, res => {
        let data = ''; res.on('data', chunk => { data += chunk; }); res.on('end', () => resolve([res.statusCode, data]));
      });
      r.on('error', reject); r.end(JSON.stringify(payload));
    });
  }
  assert.deepEqual(await post('/create', 'wrong', { id: projectId }), [403, '']);
  assert.deepEqual(await post('/delete', key, { id }), [404, '']);
  assert.deepEqual(await post('/status', key, { id }), [404, '']);
  assert.deepEqual(await post('/create', key, { id: projectId }), [400, '']);
  assert.deepEqual(await post('/create', key, { id, title: 'wrong project' }), [409, '']);
  assert.deepEqual(await post('/create', key, { id: projectId, title: '--首条消息' }), [200, id]);
  await config(id);
  assert.deepEqual(await post('/create', key, { id: projectId, title: 'stale binding' }), [409, '']);
  assert.deepEqual(await post('/create', key, { id, title: 'changed binding' }), [409, '']);
  assert.deepEqual(await post('/message', key, { id, title: 'next' }), [409, '']);
  await config(projectId);
  assert.deepEqual(await post('/user-input', 'wrong', { id }), [403, '']);
  assert.deepEqual(await post('/message', key, { id, title: 'next' }), [424, '']);
  await writeFile(join(root, 'hooks.json'), JSON.stringify({ 'codex-link-phone-input': {} }));
  assert.deepEqual(await post('/message', key, { id, title: '手机\n下一条' }), [200, id]);
  assert.deepEqual(received, [
    ['new-conversation', '--title=--首条消息', '--', '--首条消息'],
    ['send-message', '--title=配对手机', id, '请处理本轮从配对手机发来的用户消息。'],
  ]);
});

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
import sharp from 'sharp';
import { desktopBridgeStatus, outsideProjectId, phoneImageHeader, phonePrefix, serveDesktopBridge, takePhoneInput } from '../lib/agy-desktop.mjs';
import { desktopControl } from '../lib/desktop-control.mjs';
import { ImageStore } from '../lib/images.mjs';
import { runtimeFile, writeState } from '../lib/service-control.mjs';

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

test('ACP selects an advertised configuration before sending the prompt', async t => {
  const agent = new Agent();
  const root = await profiles(t);
  const config = value => ({ configOptions: [{ id: 'engine', category: 'model', type: 'select',
    currentValue: value, options: [{ value: 'fast', name: 'Fast' }, { value: 'deep', name: 'Deep' }] }] });
  const original = agent.call.bind(agent);
  agent.call = async (method, params) => {
    if (method === 'session/new') return { sessionId: agent.id, ...config('fast') };
    if (method === 'session/set_config_option') {
      assert.deepEqual(params, { sessionId: agent.id, configId: 'engine', value: 'deep' });
      agent.requests.push({ method });
      return config('deep');
    }
    return original(method, params);
  };
  const backend = new Antigravity(process.cwd(), {}, { clients: agent, desktopDir: join(root.path, 'antigravity') });
  t.after(() => backend.close());
  await backend.create();
  const catalog = await backend.models(agent.id);
  assert.equal(catalog.current, 'fast');
  assert.equal(catalog.currentReasoningEffort, null);
  assert.deepEqual(catalog.models[0].supportedReasoningEfforts, []);
  await assert.rejects(backend.send(agent.id, 'unsupported', [], undefined, undefined, 'high'), { status: 400 });
  await assert.rejects(backend.send(agent.id, 'bad', [], 'missing'), { status: 400 });
  assert.equal((await backend.send(agent.id, 'hello', [], 'deep')).modelApplied, true);
  assert.deepEqual(agent.requests.map(call => call.method), ['session/set_config_option', 'session/prompt']);
  agent.finish({ stopReason: 'end_turn' });
});

test('ACP applies the target model’s advertised thought level before prompting', async t => {
  const root = await profiles(t);
  const agent = new Agent();
  const levels = { neon: ['high', 'xhigh'], carbon: ['low', 'medium', 'ultra'], 'carbon-pro': ['max'] };
  let model = 'neon', level = 'high', acceptLevel = false;
  const config = () => ({
    configOptions: [
      { id: 'engine', category: 'model', type: 'select', currentValue: model,
        options: Object.keys(levels).map(value => ({ value })) },
      { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: level,
        options: levels[model].map(value => ({ value })) },
    ],
    models: { currentModelId: model + '-' + level, availableModels: Object.entries(levels).flatMap(
      ([name, options]) => options.map(option => ({ modelId: name + '-' + option }))) },
  });
  const original = agent.call.bind(agent);
  agent.call = async (method, params) => {
    if (method === 'session/new') return { sessionId: agent.id, ...config() };
    if (method === 'session/set_config_option') {
      agent.requests.push({ method, params });
      if (params.configId === 'engine') {
        model = params.value;
        level = levels[model][0];
      } else {
        assert.equal(params.configId, 'thought_level');
        assert.ok(levels[model].includes(params.value));
        if (acceptLevel) level = params.value;
      }
      return { configOptions: config().configOptions };
    }
    return original(method, params);
  };
  const backend = new Antigravity(process.cwd(), {}, { clients: agent, desktopDir: join(root.path, 'antigravity') });
  t.after(() => backend.close());
  await backend.create();
  const catalog = await backend.models(agent.id);
  assert.equal(catalog.currentReasoningEffort, 'high');
  assert.deepEqual(catalog.models.map(option => [option.id, option.supportedReasoningEfforts]), Object.entries(levels));

  // An unconfirmed change must leave the prompt unsent, even if the model change succeeded.
  await assert.rejects(backend.send(agent.id, 'wait', [], 'carbon', undefined, 'medium'), { status: 409 });
  assert.deepEqual(agent.requests.map(({ method, params }) => [method, params.configId, params.value]), [
    ['session/set_config_option', 'engine', 'carbon'], ['session/set_config_option', 'thought_level', 'medium'],
  ]);
  const afterSwitch = await backend.models(agent.id);
  assert.equal(afterSwitch.current, 'carbon');
  assert.equal(afterSwitch.currentReasoningEffort, 'low');
  assert.deepEqual(afterSwitch.models.find(option => option.id === 'neon').supportedReasoningEfforts, levels.neon);
  await assert.rejects(backend.send(agent.id, 'stale level', [], undefined, undefined, 'xhigh'), { status: 400 });
  acceptLevel = true;
  const result = await backend.send(agent.id, 'retry', [], undefined, undefined, 'medium');
  assert.equal(result.reasoningEffortApplied, true);
  assert.equal(result.modelApplied, false);
  assert.equal(agent.requests.at(-2).params.value, 'medium');
  assert.equal(agent.requests.at(-1).method, 'session/prompt');
  agent.finish({ stopReason: 'end_turn' });
});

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
  const viewed = backend.run(id);
  assert.throws(() => backend.interrupt(id), { status: 409 });
  assert.throws(() => backend.interrupt(id, 'stale', viewed.turnId), { status: 409 });
  assert.equal(agent.requests.some(request => request.method === 'session/cancel'), false);
  backend.interrupt(id, viewed.key, viewed.turnId);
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
  assert.deepEqual(threads.map(({ source }) => source), ['desktop', 'cli', 'ide', 'ide']);
  assert.equal(threads[0].cwd, process.cwd());
  assert.equal(threads[0].desktop, true);
  await cliStore.save(desktop.id, { title: 'newer CLI copy', updatedAt: '2026-11-03' });
  assert.deepEqual((await backend.list(1, 'desktop')).threads.map(t => t.id), ['agy-' + desktop.id]);
  assert.deepEqual((await backend.list(1, 'cli')).threads.map(t => t.id), ['agy-' + cli.id]);
  assert.deepEqual((await backend.list(10, 'cli')).threads.map(t => t.source), ['cli', 'ide', 'ide']);
  const firstPage = await backend.list(2, 'cli', '');
  assert.deepEqual(firstPage.threads.map(t => t.title), ['cli', 'legacy log']);
  assert.equal(firstPage.nextCursor, '2');
  const lastPage = await backend.list(2, 'cli', firstPage.nextCursor);
  assert.deepEqual(lastPage.threads.map(t => t.title), ['empty']);
  assert.equal(lastPage.nextCursor, null);
  await assert.rejects(backend.list(2, 'cli', '-1'), { status: 400 });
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
  const sidecarInternal = randomUUID();
  await writeFile(join(root.path, sidecarInternal + '.json'), JSON.stringify({
    id: sidecarInternal, name: 'swarm/swarm_board', sidecar: { sidecarId: 'swarm/swarm_board' },
  }));
  await writeFile(join(root.path, 'default-cli-project.json'), JSON.stringify({
    id: 'default-cli-project', name: 'CLI Project',
  }));
  const calls = [];
  const guards = [];
  const desktopSession = async (...args) => { calls.push(args); return desktop.id; };
  const backend = new Antigravity(cwd, {}, {
    clients: [cli, desktop], projectsDir: root.path, desktop: desktopSession, desktopDir: desktopStore.directory,
    boundProject: async () => second, permitNetwork: async ({ scope }) => { guards.push(scope); },
  });
  t.after(() => backend.close());
  assert.deepEqual((await backend.projects()).map(p => [p.name, p.bound]), [['Beta', true], ['Alpha', false]]);
  await assert.rejects(backend.create(cwd, randomUUID(), 'unknown project'), { status: 409 });
  await assert.rejects(backend.create(cwd, second), { status: 400 });
  await assert.rejects(backend.create(cwd, outsideProjectId), { status: 400 });
  assert.deepEqual(calls, []);
  const emptyDesktop = await backend.create(undefined, second);
  assert.equal(emptyDesktop.cwd, '');
  assert.equal(emptyDesktop.projectId, second);
  assert.equal(emptyDesktop.id, 'agy-' + desktop.id);
  assert.equal(emptyDesktop.source, 'desktop');
  assert.equal(emptyDesktop.title, '新会话');
  assert.deepEqual((await backend.read(desktop.id)).turns, []);
  await assert.rejects(backend.send(desktop.id, 'unsupported', [], undefined, undefined, 'high'), { status: 400 });
  await backend.send(desktop.id, 'hello');
  assert.deepEqual(calls, [['create', second, ''], ['message', desktop.id, 'hello']]);
  await assert.rejects(backend.send(desktop.id, 'early duplicate'), { status: 409 });
  assert.deepEqual(guards, ['desktop', 'desktop']);
  await desktopStore.save(desktop.id);
  const steps = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'first answer' },
  ];
  const persist = () => desktopStore.transcript(desktop.id, steps);
  await persist();
  const confirmed = await backend.read(desktop.id);
  assert.equal(confirmed.thread.cwd, cwd);
  assert.equal((await backend.list(10, 'desktop')).threads.find(row => row.id === emptyDesktop.id).projectId, second);
  assert.equal(confirmed.turns[0].messages[0].text, 'hello');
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
  await assert.rejects(backend.send(desktop.id, 'stale', [], undefined, 'step-0'), { status: 409 });
  await backend.send(desktop.id, 'supplement', [], undefined, backend.run(desktop.id).turnId);
  assert.deepEqual(calls.at(-1), ['message', desktop.id, 'supplement']);
  steps.push({ step_index: 4, type: 'USER_INPUT', content: 'supplement' });
  await persist();
  await backend.follow(desktop.id);
  assert.deepEqual(backend.run(desktop.id).messages.map(message => message.text), ['supplement']);
  await desktopStore.save(desktop.id, { status: 'CASCADE_RUN_STATUS_IDLE' });
  assert.equal(await desktopStatus(), 'idle');
  assert.equal(backend.run(desktop.id).status, 'completed');
  await backend.send(desktop.id, 'native user input');
  steps.push({ step_index: 5, type: 'USER_INPUT', content: '<USER_REQUEST>\nnative user input\n</USER_REQUEST>' },
    { step_index: 6, type: 'SYSTEM_MESSAGE', content: '请处理本轮从配对手机发来的用户消息。' },
    { step_index: 7, type: 'PLANNER_RESPONSE', content: 'third answer' });
  await persist();
  await backend.follow(desktop.id);
  assert.deepEqual(backend.run(desktop.id).messages.map(message => message.text), ['native user input', 'third answer']);
  assert.throws(() => backend.interrupt(desktop.id), { status: 409 });
  assert.deepEqual(desktop.requests, []);
  assert.deepEqual(cli.requests, []);
  assert.deepEqual(guards, ['desktop', 'desktop', 'desktop', 'desktop', 'desktop']);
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
  await assert.rejects(backend.create(undefined, project, 'no'), error => error === failure);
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
  const bridge = await serveDesktopBridge(dir, async (...args) => {
    received.push(args);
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
  assert.deepEqual(await post('/shutdown', 'wrong', {}), [403, '']);
  assert.deepEqual(await post('/delete', key, { id }), [404, '']);
  assert.deepEqual(await post('/status', key, { id }), [404, '']);
  assert.deepEqual(await post('/create', key, { id: projectId }), [400, '']);
  assert.deepEqual(await post('/create', key, { id, title: 'wrong project' }), [409, '']);
  assert.deepEqual(await post('/create', key, { id: outsideProjectId, title: 'no multi' }), [409, '']);
  assert.deepEqual(await post('/create', key, { id: projectId, title: '--首条消息' }), [200, id]);
  assert.deepEqual(await post('/create', key, { id: projectId, title: 'chosen', model: 'pro' }), [200, id]);
  assert.deepEqual(await post('/create', key, { id: projectId, title: 'bad', model: '--other' }), [400, '']);
  await config(id);
  assert.deepEqual(await post('/create', key, { id: projectId, title: 'stale binding' }), [409, '']);
  assert.deepEqual(await post('/create', key, { id, title: 'changed binding' }), [409, '']);
  assert.deepEqual(await post('/message', key, { id, title: 'next' }), [409, '']);
  await config(projectId);
  assert.deepEqual(await post('/message', key, { id, title: '' }), [400, '']);
  assert.deepEqual(await post('/message', key, { id, title: '手机\n下一条' }), [200, id]);
  assert.deepEqual(received, [
    ['new-conversation', '--title=--首条消息', '--', '--首条消息'],
    ['new-conversation', '--model=pro', '--title=chosen', '--', 'chosen'],
    ['send-message', '--as-user', '--', id, '手机\n下一条'],
  ]);
});

test('CLI sessions accept custom directories and multi-project desktop bridge creates in any desktop project', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clink-agy-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const customDir = join(root, 'custom-dir');
  await mkdir(customDir, { recursive: true });
  const cli = new Agent();
  const ungroupedDesktopId = randomUUID();
  const desktopCalls = [];
  const backend = new Antigravity(process.cwd(), {}, {
    clients: cli, projectsDir: join(root, 'projects'), desktopDir: join(root, 'antigravity'),
    desktop: async (...args) => { desktopCalls.push(args); return ungroupedDesktopId; },
  });
  t.after(() => backend.close());
  const customThread = await backend.create(`"${customDir}"`);
  assert.equal(customThread.cwd, customDir);
  assert.equal(cli.requests.at(-1).params.cwd, customDir);
  await assert.rejects(backend.create('relative/path'), { status: 400 });
  await assert.rejects(backend.create(join(root, 'does-not-exist')), { status: 400 });
  const ungroupedThread = await backend.create(undefined, outsideProjectId);
  assert.equal(ungroupedThread.id, 'agy-' + ungroupedDesktopId);
  assert.equal(ungroupedThread.cwd, '');
  assert.equal(ungroupedThread.source, 'desktop');
  assert.equal(ungroupedThread.desktop, true);
  assert.deepEqual(desktopCalls, [['create', outsideProjectId, '']]);

  const boundId = randomUUID(), otherId = randomUUID(), createdId = randomUUID();
  const sidecarDir = join(root, 'sidecars', 'codex-link-desktop');
  const projectsDir = join(root, 'projects');
  await mkdir(sidecarDir, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(join(root, 'config.json'), JSON.stringify({
    sidecars: { 'codex-link-desktop': { enabled: true, projectId: boundId } },
  }));
  await writeFile(join(projectsDir, otherId + '.json'), JSON.stringify({ id: otherId, name: 'Other Project' }));
  const createdCalls = [];
  const bridge = await serveDesktopBridge(sidecarDir, async () => assert.fail('unexpected agentApi call'), async (payload) => {
    createdCalls.push(payload);
    return createdId;
  });
  t.after(() => new Promise(resolve => bridge.close(resolve)));
  const conn = JSON.parse(await readFile(join(sidecarDir, 'connection.json'), 'utf8'));
  assert.equal(conn.multiProject, true);
  assert.deepEqual(await desktopBridgeStatus(join(sidecarDir, 'connection.json'), join(root, 'config.json')),
    { boundProjectId: boundId, connected: true, multiProject: true });
  function post(path, payload) {
    return new Promise((resolve, reject) => {
      const r = request({ socketPath: conn.socketPath, path, method: 'POST', headers: { 'X-Codex-Link-Key': conn.key } }, res => {
        let data = ''; res.on('data', chunk => { data += chunk; }); res.on('end', () => resolve([res.statusCode, data]));
      });
      r.on('error', reject); r.end(JSON.stringify(payload));
    });
  }
  assert.deepEqual(await post('/create', { id: otherId, title: 'hello other', model: 'flash' }), [200, createdId]);
  assert.deepEqual(await post('/create', { id: otherId }), [200, createdId]);
  assert.deepEqual(await post('/create', { id: outsideProjectId, model: 'pro' }), [200, createdId]);
  assert.deepEqual(await post('/create', { id: randomUUID(), title: 'unknown project' }), [409, '']);
  assert.deepEqual(createdCalls, [
    { projectId: otherId, title: 'hello other', model: 'flash' },
    { projectId: otherId, title: '', model: undefined },
    { projectId: undefined, title: '', model: 'pro' },
  ]);
  await new Promise(resolve => bridge.close(resolve));
  assert.deepEqual(await desktopBridgeStatus(join(sidecarDir, 'connection.json'), join(root, 'config.json')),
    { boundProjectId: boundId, connected: false, multiProject: false });
});

test('desktopControl exposes independent Antigravity start and restart jobs', async t => {
  const port = 58000 + Math.floor(Math.random() * 5000);
  const cleanupFiles = [
    runtimeFile('desktop-action', port),
    runtimeFile('desktop-result', port),
    runtimeFile('agy-desktop-action', port),
    runtimeFile('agy-desktop-result', port),
  ];
  t.after(async () => {
    for (const file of cleanupFiles) await rm(file, { force: true });
  });
  const launched = [];
  const control = desktopControl(port, '127.0.0.1', (...args) => launched.push(args));
  assert.deepEqual(control('GET', '/api/desktop/antigravity'), [200, { state: 'idle' }]);
  const [status, job] = control('POST', '/api/desktop/antigravity/start');
  assert.equal(status, 202);
  assert.equal(job.state, 'running');
  assert.equal(job.action, 'start');
  assert.equal(launched.length, 1);
  assert.deepEqual(launched[0].slice(2), ['start', job.id, 'antigravity']);
  assert.equal(control('GET', '/api/desktop/antigravity')[1].state, 'running');
  writeState(runtimeFile('agy-desktop-result', port), { id: job.id, code: 0 });
  const [, done] = control('GET', '/api/desktop/antigravity');
  assert.equal(done.state, 'done');
  assert.match(done.message, /Antigravity/);
  const [restartStatus, restartJob] = control('POST', '/api/desktop/antigravity/restart');
  assert.equal(restartStatus, 202);
  assert.equal(restartJob.action, 'restart');
  assert.deepEqual(launched[1].slice(2), ['restart', restartJob.id, 'antigravity']);
});

test('desktop sessions store uploaded images locally and parse them back from transcript', async t => {
  const root = await profiles(t);
  const desktopStore = await profileStore(root, 'antigravity');
  const imageStore = new ImageStore(join(root.path, 'images'));
  const pngBuffer = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const stored = imageStore.store('data:image/png;base64,' + pngBuffer.toString('base64'));
  assert.ok(stored?.path);
  assert.equal(imageStore.filePath(stored.src), stored.path);

  const id = randomUUID();
  await desktopStore.save(id, { title: '新会话', steps: 0 });
  const calls = [];
  const backend = new Antigravity(process.cwd(), imageStore, {
    clients: [], projectsDir: root.path, desktopDir: desktopStore.directory,
    desktop: async (...args) => { calls.push(args); return id; },
  });
  t.after(() => backend.close());

  await backend.send(id, '', [stored]);
  assert.equal(calls[0][0], 'message');
  assert.equal(calls[0][1], id);
  assert.equal(calls[0][2], phoneImageHeader + '\n- ' + stored.path);
  assert.deepEqual(backend.run(id).messages[0].images, [stored.src]);
  assert.equal(backend.run(id).messages[0].text, '');

  const steps = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n' + calls[0][2] + '\n</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'saw image' },
  ];
  await desktopStore.transcript(id, steps);
  await backend.follow(id);
  const firstRead = await backend.read(id);
  assert.equal(firstRead.turns[0].messages[0].text, '');
  assert.deepEqual(firstRead.turns[0].messages[0].images, [stored.src]);

  await backend.send(id, '看图', [stored]);
  assert.equal(calls[1][2], '看图\n\n' + phoneImageHeader + '\n- ' + stored.path);
  steps.push(
    { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\n' + calls[1][2] + '\n</USER_REQUEST>' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: 'got caption and image' },
  );
  await desktopStore.transcript(id, steps);
  await backend.follow(id);
  const secondRead = await backend.read(id);
  assert.equal(secondRead.turns[1].messages[0].text, '看图');
  assert.deepEqual(secondRead.turns[1].messages[0].images, [stored.src]);
});

test('extracts Antigravity USER_INPUT.media, truncated transcript_full, GENERATE_IMAGE, PLANNER_RESPONSE links, and ACP image chunks', async t => {
  const root = await profiles(t);
  const desktopStore = await profileStore(root, 'antigravity');
  const cli = new Agent();
  const imageStore = new ImageStore(join(root.path, 'images'));
  const id = randomUUID();
  const ws1 = join(root.path, 'ws1');
  const ws2 = join(root.path, 'ws2');
  await mkdir(ws1, { recursive: true });
  await mkdir(ws2, { recursive: true });

  const jpegBytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const pngBytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } }).png().toBuffer();
  const uploadedDir = join(desktopStore.directory, 'brain', id, '.user_uploaded');
  await mkdir(uploadedDir, { recursive: true });
  const uploadedJpg = join(uploadedDir, 'media_1.jpg');
  const genStandalone = join(desktopStore.directory, 'brain', id, 'gen_standalone.png');
  const genEmbedded = join(desktopStore.directory, 'brain', id, 'gen_embedded.png');
  const ws2Image = join(ws2, 'second-root.png');
  await writeFile(uploadedJpg, jpegBytes);
  await writeFile(genStandalone, pngBytes);
  await writeFile(genEmbedded, pngBytes);
  await writeFile(ws2Image, pngBytes);

  const encodedWs2 = process.platform === 'win32'
    ? 'file:///' + ws2[0].toLowerCase() + '%3A' + ws2.slice(2).replaceAll('\\', '%5C')
    : pathToFileURL(ws2).href;
  const upsertWorkspaces = JSON.stringify([pathToFileURL(ws1).href, encodedWs2]);
  await desktopStore.save(id, { title: '多图会话', cwd: pathToFileURL(ws1).href });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(desktopStore.directory, 'conversation_summaries.db'));
  db.prepare('UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?').run(upsertWorkspaces, id);
  db.close();

  const fullSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n看这张上传图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ' + uploadedJpg + '\n</ADDITIONAL_METADATA>',
      media: [{ mime_type: 'image/png', uri: uploadedJpg }],
    },
    {
      step_index: 1,
      type: 'GENERATE_IMAGE',
      content: 'Generated image is saved at ' + genStandalone + '.\n\nDo not output the path.',
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      content: '这是说明和图：\n\n![ws2](second-root.png)',
    },
    {
      step_index: 3,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n再画一张\n</USER_REQUEST>',
    },
    {
      step_index: 4,
      type: 'GENERATE_IMAGE',
      content: 'Generated image is saved at ' + genEmbedded + '.',
    },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      content: '已嵌入：[gen_embedded.png](' + pathToFileURL(genEmbedded).href + ') 和 ![win](' + genStandalone + ')',
    },
  ];
  const compactSteps = fullSteps.map((row) => row.step_index === 0
    ? { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n看这张上传图\n</USER_REQUEST>', truncated_fields: ['media', 'content'] }
    : row);
  await desktopStore.transcript(id, compactSteps);
  await writeFile(
    join(desktopStore.directory, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'),
    fullSteps.map((row) => JSON.stringify(row)).join('\n'),
  );

  const backend = new Antigravity(ws1, imageStore, { clients: [cli], projectsDir: root.path, desktopDir: desktopStore.directory });
  t.after(() => backend.close());
  const read = await backend.read(id);
  assert.equal(read.turns.length, 2);
  assert.match(read.turns[0].messages[0].images[0], /^\/api\/images\/[a-f0-9]{64}\.jpeg$/);
  // Turn 0 has user + standalone GENERATE_IMAGE + PLANNER_RESPONSE (with ws2 relative image).
  assert.equal(read.turns[0].messages.length, 3);
  assert.match(read.turns[0].messages[1].images[0], /^\/api\/images\/[a-f0-9]{64}\.png$/);
  assert.match(read.turns[0].messages[2].imageSources['second-root.png'], /^\/api\/images\/[a-f0-9]{64}\.png$/);

  // Turn 1 deduplicates step 4 GENERATE_IMAGE because step 5 PLANNER_RESPONSE embeds it.
  assert.equal(read.turns[1].messages.length, 2);
  assert.equal(Object.keys(read.turns[1].messages[1].imageSources).length, 2);

  // ACP CLI streaming with Markdown image & mismatched MIME image chunk.
  const created = await backend.create(ws1);
  const acpId = created.id.slice(4);
  await backend.send(acpId, 'hi', []);
  cli.chunk('agent', '看 ![图](' + ws2Image + ')');
  cli.emit('update', {
    sessionId: acpId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: jpegBytes.toString('base64') } },
  });
  const acpMsg = backend.run(acpId).messages.at(-1);
  assert.match(Object.values(acpMsg.imageSources)[0], /^\/api\/images\/[a-f0-9]{64}\.png$/);
  assert.match(acpMsg.images[0], /^\/api\/images\/[a-f0-9]{64}\.jpeg$/);
  cli.finish({ stopReason: 'end_turn' });
});

const transcriptRows = (...pairs) => pairs.flatMap(([question, answer], i) => [
  { step_index: 2 * i, type: 'USER_INPUT', content: question },
  ...(answer ? [{ step_index: 2 * i + 1, type: 'PLANNER_RESPONSE', content: answer }] : []),
]);

test('desktop history notifies once for fast idle turns and late final answers', async t => {
  const root = await profiles(t);
  const desktop = await profileStore(root, 'antigravity');
  const id = randomUUID();
  const backend = new Antigravity(process.cwd(), {}, { clients: [], desktopDir: desktop.directory });
  t.after(() => backend.close());
  const save = status => desktop.save(id, { status: 'CASCADE_RUN_STATUS_' + status });
  const initial = ['start', 'answer'], quick = ['fast', 'done'];
  await save('IDLE');
  await desktop.transcript(id, transcriptRows(initial));
  await backend.read(id);
  const events = [];
  backend.on('historyChanged', key => events.push(key));
  await desktop.transcript(id, transcriptRows(initial, quick));
  await backend.follow(id);
  await backend.follow(id);
  assert.deepEqual(events, ['agy-' + id]);
  await save('RUNNING');
  await desktop.transcript(id, transcriptRows(initial, quick, ['next']));
  await backend.follow(id);
  await save('IDLE');
  await backend.follow(id);
  events.length = 0;
  await desktop.transcript(id, transcriptRows(initial, quick, ['next', 'late']));
  await backend.follow(id);
  await backend.follow(id);
  assert.deepEqual(events, ['agy-' + id]);
  assert.equal(backend.run(id).messages.at(-1).text, 'late');
});

test('loaded CLI follows external history without losing or duplicating unflushed ACP turns', async t => {
  const root = await profiles(t);
  const cli = await profileStore(root, 'antigravity-cli');
  const agent = new Agent(), { id } = agent;
  const call = agent.call.bind(agent);
  agent.call = async (method, params) => {
    if (method === 'session/load') {
      agent.loads++;
      return { models: { currentModelId: 'one', availableModels: [{ modelId: 'one' }] } };
    }
    if (method !== 'session/close') return call(method, params);
  };
  const backend = new Antigravity(process.cwd(), {}, { clients: agent, desktopDir: join(root.path, 'antigravity') });
  t.after(() => backend.close());
  const old = ['repeat', 'old'], other = ['other', 'new'];
  await cli.save(id, { status: 'CASCADE_RUN_STATUS_IDLE' });
  await cli.transcript(id, transcriptRows(old));
  await backend.read(id);
  await backend.models(id);
  const events = [];
  backend.on('historyChanged', key => events.push(key));
  await cli.transcript(id, transcriptRows(old, other));
  await backend.follow(id);
  const texts = async () => (await backend.read(id)).turns.flatMap(turn => turn.messages.map(msg => msg.text));
  assert.deepEqual(await texts(), [...old, ...other]);
  assert.deepEqual(events, ['agy-' + id]);
  await backend.send(id, 'repeat');
  assert.equal(agent.loads, 2);
  agent.chunk('agent', 'local');
  agent.finish({ stopReason: 'end_turn' });
  await tick();
  for (const suffix of [[], [['repeat']], [['repeat', 'loc']], [['repeat', 'local']]]) {
    await cli.transcript(id, transcriptRows(old, other, ...suffix));
    assert.deepEqual(await texts(), [...old, ...other, 'repeat', 'local']);
  }
});

test('CLI creation applies the requested permission mode before returning the draft', async t => {
  const root = await profiles(t);
  const agent = new Agent();
  const applied = [];
  agent.call = async (method, params) => {
    if (method === 'session/new') return { sessionId: agent.id, modes: {
      currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'accept-edits' }],
    } };
    assert.equal(method, 'session/set_mode');
    applied.push(params);
  };
  const backend = new Antigravity(process.cwd(), {}, { clients: agent, desktopDir: join(root.path, 'antigravity') });
  t.after(() => backend.close());
  await backend.create(undefined, undefined, undefined, undefined, 'accept-edits');
  assert.deepEqual(applied, [{ sessionId: agent.id, modeId: 'accept-edits' }]);
  await assert.rejects(backend.create(undefined, undefined, undefined, undefined, 'plan'), { status: 400 });
});

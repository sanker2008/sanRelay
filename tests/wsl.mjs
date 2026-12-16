import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { Antigravity } from '../lib/antigravity.mjs';
import { desktopSummary, localCatalog } from '../lib/agy-history.mjs';
import { RpcError } from '../lib/codex.mjs';
import { CodexRouter, Conversations } from '../lib/conversations.mjs';
import { ImageStore } from '../lib/images.mjs';
import { discoverWslDistros, hostToWslPath, listWslState, WslManager, wslToHostPath } from '../lib/wsl.mjs';
import { WslCodex } from '../lib/wsl-codex.mjs';

test('wslToHostPath and hostToWslPath translate Linux, /mnt, file URLs and UNC shares', () => {
  assert.equal(wslToHostPath('/home/san/app', 'Ubuntu-22.04'), '\\\\wsl.localhost\\Ubuntu-22.04\\home\\san\\app');
  assert.equal(wslToHostPath('file:///var/www/html/m248', 'Ubuntu-22.04'), '\\\\wsl.localhost\\Ubuntu-22.04\\var\\www\\html\\m248');
  assert.equal(wslToHostPath('/mnt/d/dev/Codex-Link', 'Ubuntu-22.04'), 'D:\\dev\\Codex-Link');
  assert.equal(wslToHostPath('file:///mnt/c/Users/Admin', 'Ubuntu-22.04'), 'C:\\Users\\Admin');

  assert.equal(hostToWslPath('\\\\wsl.localhost\\Ubuntu-22.04\\var\\www\\html', 'Ubuntu-22.04'), '/var/www/html');
  assert.equal(hostToWslPath('\\\\wsl$\\ubuntu-22.04\\home\\san\\', 'Ubuntu-22.04'), '/home/san');
  assert.equal(hostToWslPath('\\\\wsl.localhost\\Other\\home\\san', 'Ubuntu-22.04'), undefined);
  assert.equal(hostToWslPath('D:\\dev\\Codex-Link', 'Ubuntu-22.04'), '/mnt/d/dev/Codex-Link');
  assert.equal(hostToWslPath('"/home/san/my-app/"', 'Ubuntu-22.04'), '/home/san/my-app');
});

test('discoverWslDistros parses UTF-16LE distro lists and probes CLI paths', async () => {
  const calls = [];
  const distros = await discoverWslDistros({
    runCommand: async (args) => {
      calls.push(args);
      if (args[0] === '--list') return '\uFEFF' + 'Ubuntu-22.04\r\n'.split('').join('\x00');
      if (args[1] === 'Ubuntu-22.04') {
        return '/home/san\n/home/san/.npm-global/bin/codex\n---\n/home/san/.local/bin/agy\n';
      }
      throw new Error('unexpected');
    },
  });
  assert.equal(distros.length, 1);
  assert.deepEqual(distros[0], {
    distro: 'Ubuntu-22.04',
    home: '/home/san',
    uncRoot: '\\\\wsl.localhost\\Ubuntu-22.04',
    uncHome: '\\\\wsl.localhost\\Ubuntu-22.04\\home\\san',
    codexPath: '/home/san/.npm-global/bin/codex',
    agyPath: '/home/san/.local/bin/agy',
  });
  assert.deepEqual(calls[0], ['--list', '--quiet']);
});

test('WslCodex speaks stdio JSON-RPC over wsl.exe and handles approvals and close', async () => {
  const spawned = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let killed = false;
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    kill() { killed = true; this.emit('close', 0); },
  });
  let buffer = '';
  stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } }) + '\n');
      } else if (msg.method === 'thread/list') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'wsl-1' }] } }) + '\n');
      }
    }
  });

  const client = new WslCodex('Ubuntu-22.04', '/usr/local/bin/codex', '/home/san', {
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      return fakeChild;
    },
  });
  const list = await client.call('thread/list', {});
  assert.deepEqual(list.data, [{ id: 'wsl-1' }]);
  assert.equal(spawned[0].cmd, 'wsl.exe');
  assert.deepEqual(spawned[0].args, [
    '-d', 'Ubuntu-22.04', '--cd', '/home/san', '--',
    '/usr/local/bin/codex', '-c', 'thread_unload_delay_secs=15', 'app-server', '--stdio',
  ]);

  let approvalDecision;
  client.on('fileApproval', (params, reply, claim) => {
    claim();
    reply('accept');
    approvalDecision = params.itemId;
  });
  stdout.write(JSON.stringify({
    jsonrpc: '2.0', id: 99, method: 'item/fileChange/requestApproval',
    params: { threadId: 'wsl-1', turnId: 't1', itemId: 'edit-1' },
  }) + '\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(approvalDecision, 'edit-1');

  client.close();
  assert.equal(killed, true);
});

test('CodexRouter merges host and WSL threads, pages cleanly, and routes actions and creation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-link-wsl-router-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostDir = join(root, 'host-ws');
  const wslUncHome = join(root, 'wsl-home');
  const wslProjDir = join(wslUncHome, 'project');
  await mkdir(hostDir, { recursive: true });
  await mkdir(wslProjDir, { recursive: true });

  const makeMockCodex = (items, proj = []) => {
    const client = new EventEmitter();
    client.calls = [];
    client.close = () => {};
    client.call = async (method, params) => {
      client.calls.push({ method, params });
      if (method === 'thread/list') {
        const start = params.cursor ? Number(params.cursor) : 0;
        const end = start + params.limit;
        return { data: items.slice(start, end), nextCursor: end < items.length ? String(end) : null };
      }
      if (method === 'project/list') return { data: proj, nextCursor: null };
      if (method === 'project/read') {
        const found = proj.find(p => p.id === params.projectId);
        if (!found) throw Object.assign(new Error('unknown project'), { method });
        return { project: found };
      }
      if (method === 'thread/read') {
        const found = items.find(i => i.id === params.threadId);
        if (!found) throw new RpcError(method, 'not found');
        return { thread: found };
      }
      if (method === 'thread/turns/list') return { data: [] };
      if (method === 'thread/start') {
        const thread = { id: 'new-wsl-thread', cwd: params.cwd, updatedAt: 999, status: { type: 'idle' } };
        items.unshift(thread);
        return { thread };
      }
      if (method === 'thread/name/set') return {};
      return {};
    };
    return client;
  };

  const hostThreads = [
    { id: 'h-1', cwd: hostDir, updatedAt: 100, status: { type: 'idle' } },
    { id: 'h-2', cwd: hostDir, updatedAt: 80, status: { type: 'idle' } },
    { id: 'h-3', cwd: hostDir, updatedAt: 60, status: { type: 'idle' } },
  ];
  const wslThreads = [
    { id: 'w-1', cwd: '/home/san/project', updatedAt: 90, status: { type: 'idle' } },
    { id: 'w-2', cwd: '/home/san/project', updatedAt: 70, status: { type: 'idle' } },
    { id: 'w-3', cwd: '/home/san/project', updatedAt: 50, status: { type: 'idle' } },
  ];

  const hostClient = makeMockCodex(hostThreads);
  const wslClient = makeMockCodex(wslThreads, [{ id: 'p1', name: 'WSL App', roots: [{ path: '/home/san/project' }] }]);
  const imageStore = new ImageStore(join(root, 'cache'));
  const hostConversations = new Conversations(hostClient, hostDir, imageStore);

  const router = new CodexRouter({
    host: hostConversations,
    imageStore,
    wslProvider: async () => [{
      distro: 'Ubuntu-22.04',
      home: '/home/san',
      uncRoot: root,
      uncHome: wslUncHome,
      codexPath: '/usr/local/bin/codex',
      agyPath: null,
    }],
    createWslClient: () => wslClient,
  });
  t.after(() => router.close());

  const page1 = await router.list(false, 2, '');
  assert.deepEqual(page1.threads.map(th => [th.id, th.wsl ?? null]), [['h-1', null], ['w-1', 'Ubuntu-22.04']]);
  assert.ok(page1.nextCursor);

  const page2 = await router.list(false, 2, page1.nextCursor);
  assert.deepEqual(page2.threads.map(th => th.id), ['h-2', 'w-2']);
  assert.ok(page2.nextCursor);

  const page3 = await router.list(false, 2, page2.nextCursor);
  assert.deepEqual(page3.threads.map(th => th.id), ['h-3', 'w-3']);
  assert.equal(page3.nextCursor, null);

  const projects = await router.projects();
  assert.equal(projects[0].id, 'wsl:Ubuntu-22.04:p1');
  assert.equal(projects[0].wsl, 'Ubuntu-22.04');

  // Uncached read probes and finds WSL thread.
  const freshRouter = new CodexRouter({
    host: new Conversations(makeMockCodex([]), hostDir, imageStore),
    imageStore,
    wslProvider: async () => [{
      distro: 'Ubuntu-22.04',
      home: '/home/san',
      uncRoot: root,
      uncHome: wslUncHome,
      codexPath: '/usr/local/bin/codex',
    }],
    createWslClient: () => wslClient,
  });
  t.after(() => freshRouter.close());
  const readWsl = await freshRouter.read('w-1');
  assert.equal(readWsl.thread.wsl, 'Ubuntu-22.04');
  assert.equal(readWsl.thread.cwd, '/home/san/project');

  // Create thread in WSL distro when host is absent (--agy-only scenario).
  const wslOnlyRouter = new CodexRouter({
    host: null,
    imageStore,
    wslProvider: async () => [{
      distro: 'Ubuntu-22.04',
      home: '/home/san',
      uncRoot: root,
      uncHome: wslUncHome,
      codexPath: '/usr/local/bin/codex',
    }],
    createWslClient: () => wslClient,
  });
  t.after(() => wslOnlyRouter.close());
  assert.equal(await wslOnlyRouter.hasAny(), true);

  // Convert local test dir via /mnt/<drive> so stat() succeeds on Windows.
  const mntProj = process.platform === 'win32'
    ? '/mnt/' + wslProjDir[0].toLowerCase() + wslProjDir.slice(2).replaceAll('\\', '/')
    : wslProjDir;
  const created = await wslOnlyRouter.create(mntProj, 'wsl:Ubuntu-22.04');
  assert.equal(created.wsl, 'Ubuntu-22.04');
  assert.equal(created.cwd, mntProj);
});

test('ImageStore resolves WSL POSIX absolute and relative paths while blocking traversal', async (t) => {
  if (process.platform !== 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'codex-link-wsl-img-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const imgBytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'cyan' } }).png().toBuffer();
  const relFile = join(root, 'chart.png');
  await writeFile(relFile, imgBytes);
  const store = new ImageStore(join(root, 'cache'));

  // Simulate a WSL share base path alongside a native base.
  const fakeWslCwd = '\\\\wsl.localhost\\Ubuntu-22.04\\var\\www\\html';
  assert.equal(store.referenceLocal('../secret.png', undefined, [root, fakeWslCwd]), undefined);
  assert.match(store.referenceLocal('chart.png', undefined, [root, fakeWslCwd]), /^\/api\/images\/[a-f0-9]{64}\.png$/);
  const mntPath = '/mnt/' + relFile[0].toLowerCase() + relFile.slice(2).replaceAll('\\', '/');
  assert.match(store.referenceLocal(mntPath, undefined, [root, fakeWslCwd]), /^\/api\/images\/[a-f0-9]{64}\.png$/);
});

test('localCatalog and desktopSummary read WAL databases safely via snapshot fallback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-link-wsl-sqlite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profileDir = join(root, 'antigravity-cli');
  await mkdir(join(profileDir, 'conversations'), { recursive: true });
  const id = '11111111-1111-4111-8111-111111111111';
  await writeFile(join(profileDir, 'conversations', id + '.pb'), '');
  const db = new DatabaseSync(join(profileDir, 'conversation_summaries.db'));
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT,
    status TEXT, not_fully_idle NUMERIC, killed NUMERIC, app_data_dir TEXT, step_count INTEGER,
    parent_conversation_id TEXT
  )`);
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, 'WSL Session', '["file:///var/www/html/m248"]', '2026-12-16 10:00:00',
    'CASCADE_RUN_STATUS_RUNNING', 1, 0, 'antigravity-cli', 12, '',
  );
  // Keep db open in WAL mode while reading.
  const rows = await localCatalog(profileDir, 'antigravity-cli');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'WSL Session');
  assert.equal(rows[0].active, true);
  const summary = await desktopSummary(profileDir, id);
  assert.equal(summary.active, true);
  db.close();
});

test('Antigravity discovers WSL sessions, reads transcripts, and routes WSL CLI creation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-link-wsl-agy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostDesktopDir = join(root, 'win', 'antigravity');
  const wslHome = join(root, 'wsl', 'home', 'san');
  const wslGemini = join(wslHome, '.gemini');
  const wslDesktop = join(wslGemini, 'antigravity');
  const wslCli = join(wslGemini, 'antigravity-cli');
  const wslProjects = join(wslGemini, 'config', 'projects');
  await mkdir(join(hostDesktopDir, 'conversations'), { recursive: true });
  await mkdir(join(wslDesktop, 'conversations'), { recursive: true });
  await mkdir(join(wslCli, 'conversations'), { recursive: true });
  await mkdir(wslProjects, { recursive: true });

  const deskId = '22222222-2222-4222-8222-222222222222';
  const cliId = '33333333-3333-4333-8333-333333333333';
  const newCliId = '44444444-4444-4444-8444-444444444444';

  const setupDb = async (dir, id, profile, title, uri) => {
    await writeFile(join(dir, 'conversations', id + '.pb'), '');
    const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
    db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT,
      status TEXT, not_fully_idle NUMERIC, killed NUMERIC, app_data_dir TEXT, step_count INTEGER,
      parent_conversation_id TEXT
    )`);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, title, JSON.stringify([uri]), '2026-12-16 10:00:00',
      'CASCADE_RUN_STATUS_IDLE', 0, 0, profile, 2, '',
    );
    db.close();
    const logs = join(dir, 'brain', id, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nhi from wsl\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello wsl' }),
    ].join('\n'));
  };

  await setupDb(wslDesktop, deskId, 'antigravity', 'WSL Remote IDE', 'file:///var/www/html/m248');
  await setupDb(wslCli, cliId, 'antigravity-cli', 'WSL CLI Chat', pathToFileURL(wslHome).href);
  await writeFile(join(wslProjects, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json'), JSON.stringify({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'm248',
    projectResources: { resources: [{ folderUri: 'file:///var/www/html/m248' }] },
  }));

  const fakeWslClient = new EventEmitter();
  fakeWslClient.profile = 'wsl:Ubuntu-22.04:antigravity-cli';
  fakeWslClient.calls = [];
  fakeWslClient.close = () => {};
  fakeWslClient.call = async (method, params) => {
    fakeWslClient.calls.push({ method, params });
    if (method === 'session/new') return { sessionId: newCliId };
    if (method === 'session/load') return {};
    if (method === 'session/prompt') return { stopReason: 'end_turn' };
    return {};
  };

  const backend = new Antigravity(process.cwd(), new ImageStore(join(root, 'imgcache')), {
    clients: [fakeWslClient],
    desktopDir: hostDesktopDir,
    projectsDir: join(root, 'win', 'projects'),
    wsl: async () => [{
      distro: 'Ubuntu-22.04',
      home: '/home/san',
      uncRoot: root,
      uncHome: wslHome,
      codexPath: null,
      agyPath: '/home/san/.local/bin/agy',
    }],
  });
  t.after(() => backend.close());

  const all = await backend.list(10, null);
  assert.equal(all.threads.length, 2);
  const wslDeskRow = all.threads.find(item => item.id === 'agy-' + deskId);
  assert.equal(wslDeskRow.wsl, 'Ubuntu-22.04');
  assert.equal(wslDeskRow.desktop, true);
  assert.equal(wslDeskRow.cwd, '/var/www/html/m248');

  const deskRead = await backend.read(deskId);
  assert.equal(deskRead.turns.length, 1);
  assert.equal(deskRead.turns[0].messages[1].text, 'hello wsl');
  await assert.rejects(backend.send(deskId, 'cannot send to remote ide'), { status: 409, message: /WSL/ });

  const wslDistros = await backend.wslDistros();
  assert.equal(wslDistros.length, 1);
  assert.ok(wslDistros[0].roots.includes('/var/www/html/m248'));
  assert.ok(wslDistros[0].roots.includes('/home/san'));

  const mntHome = process.platform === 'win32'
    ? '/mnt/' + wslHome[0].toLowerCase() + wslHome.slice(2).replaceAll('\\', '/')
    : wslHome;
  const created = await backend.create(mntHome, 'wsl:Ubuntu-22.04');
  assert.equal(created.wsl, 'Ubuntu-22.04');
  assert.equal(created.cwd, mntHome);
  assert.equal(fakeWslClient.calls.at(-1).method, 'session/new');
});

test('WslManager avoids waking stopped WSL, wakes on toggle, and persists disabled state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-link-wsl-mgr-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateFile = join(root, 'wsl-8765.json');
  const utf16 = (text) => '\uFEFF' + text.split('').join('\x00');

  let running = false;
  const commands = [];
  const runCommand = async (args) => {
    commands.push(args);
    if (args[0] === '--list' && args[1] === '--quiet') {
      return utf16('docker-desktop\r\nUbuntu-22.04\r\ndocker-desktop-data\r\n');
    }
    if (args[0] === '--list' && args[1] === '--running') {
      return running ? utf16('Ubuntu-22.04\r\n') : '';
    }
    if (args[0] === '-d' && args[1] === 'Ubuntu-22.04') {
      running = true;
      return '/home/san\n/usr/local/bin/codex\n---\n/home/san/.local/bin/agy\n';
    }
    throw new Error('unexpected command');
  };

  const state = await listWslState({ runCommand });
  assert.deepEqual(state, { installed: ['Ubuntu-22.04'], running: [] });

  let disabledCalls = 0;
  const manager = new WslManager({
    stateFile,
    runCommand,
    onDisable: () => { disabledCalls++; },
  });

  // Stopped WSL must not trigger probe (-d Ubuntu-22.04)
  assert.deepEqual(await manager.getActiveDistros(), []);
  assert.equal(commands.some(args => args[0] === '-d'), false);
  const initial = await manager.status();
  assert.deepEqual(initial, {
    available: true,
    enabled: false,
    active: false,
    waking: false,
    wakingDistros: [],
    installed: ['Ubuntu-22.04'],
    running: [],
    error: null,
  });

  // Turning on wakes WSL and moves to active
  const waking = await manager.setEnabled(true);
  assert.equal(waking.enabled, true);
  assert.equal(waking.waking, true);
  assert.deepEqual(waking.wakingDistros, ['Ubuntu-22.04']);
  for (let i = 0; i < 40; i++) {
    const current = await manager.status();
    if (!current.waking) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const active = await manager.status();
  assert.equal(active.waking, false);
  assert.equal(active.active, true);
  assert.equal(active.enabled, true);
  assert.equal((await manager.getActiveDistros()).length, 1);

  // Turning off calls onDisable and hides active distros even while WSL is still running
  const turnedOff = await manager.setEnabled(false);
  assert.equal(disabledCalls, 1);
  assert.equal(turnedOff.enabled, false);
  assert.equal(turnedOff.active, false);
  assert.deepEqual(await manager.getActiveDistros(), []);

  // Persisted disabled preference survives restart
  const restarted = new WslManager({ stateFile, runCommand });
  assert.equal((await restarted.status()).enabled, false);
  assert.deepEqual(await restarted.getActiveDistros(), []);
});

test('CodexRouter.closeWsl and Antigravity.closeWsl disconnect WSL clients cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-link-wsl-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let codexClosed = 0;
  let agyClosed = 0;
  const imageStore = new ImageStore(join(root, 'cache'));

  const wslClient = Object.assign(new EventEmitter(), {
    call: async (method) => method === 'thread/list' ? { data: [{ id: 'w1', cwd: '/home/san', updatedAt: 1 }] } : {},
    close() { codexClosed++; },
  });
  let wslEnabled = true;
  const router = new CodexRouter({
    host: null,
    imageStore,
    wslProvider: async () => wslEnabled ? [{
      distro: 'Ubuntu-22.04', home: '/home/san', uncRoot: root, uncHome: root, codexPath: '/usr/local/bin/codex',
    }] : [],
    createWslClient: () => wslClient,
  });
  t.after(() => router.close());
  assert.equal((await router.list(false, 10)).threads.length, 1);
  wslEnabled = false;
  router.closeWsl();
  assert.equal(codexClosed, 1);
  assert.equal(await router.hasAny(), false);

  const hostDir = join(root, 'win-agy');
  await mkdir(join(hostDir, 'conversations'), { recursive: true });
  const agyClient = Object.assign(new EventEmitter(), {
    profile: 'wsl:Ubuntu-22.04:antigravity-cli',
    call: async () => ({ sessionId: '55555555-5555-4555-8555-555555555555' }),
    close() { agyClosed++; },
  });
  const agy = new Antigravity(process.cwd(), imageStore, {
    clients: [agyClient],
    desktopDir: hostDir,
    projectsDir: join(root, 'win-proj'),
    wsl: async () => wslEnabled ? [{
      distro: 'Ubuntu-22.04', home: '/home/san', uncRoot: root, uncHome: root, agyPath: '/home/san/.local/bin/agy',
    }] : [],
  });
  t.after(() => agy.close());
  wslEnabled = true;
  await agy.list(10);
  wslEnabled = false;
  agy.closeWsl();
  assert.equal(agyClosed, 1);
  assert.deepEqual(await agy.wslDistros(), []);
});

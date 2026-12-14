import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';
import sharp from 'sharp';
import { WebSocketServer } from 'ws';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, readdir, rmdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeFile, serviceSocket, writeState } from '../lib/service-control.mjs';
import { desktopControl } from '../lib/desktop-control.mjs';
import { startDevice } from '../lib/device.mjs';
import { readPairingInvite } from '../lib/access.mjs';

const exampleInvite = randomBytes(24).toString('hex');
assert.equal(readPairingInvite(Buffer.from(JSON.stringify({ invite: exampleInvite }))), exampleInvite);
for (const invalid of ['', 'null', '{}', '{"invite":42}']) assert.equal(readPairingInvite(invalid), null);

const ids = [0, 1].map(() => randomBytes(8).toString('hex'));
let origin = process.argv.includes('--timeouts') ? undefined : process.env.CLINK_TEST_ORIGIN,
  relay;
const devices = [];
const original = await sharp(randomBytes(2048 * 2048 * 3), { raw: { width: 2048, height: 2048, channels: 3 } }).png().toBuffer();
const thumbnail = await sharp(original).resize(320).webp().toBuffer();
const imagePath = 'api/images/' + 'a'.repeat(64) + '.png';
async function until(check) {
  for (let i = 0; i < 60; i++) {
    try {
      const value = await check();
      if (value) return value;
    } catch {}
    await delay(200);
  }
  throw Error('Timed out waiting for relay or device');
}
async function makeDevice(id) {
  const cancelled = new Set();
  const local = createServer((req, res) => {
    if (req.url.includes('partial') || req.url.endsWith('/silent')) res.on('close', () => cancelled.add(req.url));
    if (req.url === '/api/threads/silent') return;
    if (req.url === '/api/threads/partial' || req.url === '/api/images/partial.png') {
      res.writeHead(200, { 'Content-Type': req.url.endsWith('.png') ? 'image/png' : 'application/json' });
      res.write('{');
      return;
    }
    if (req.url === '/api/events?keepalive') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ready\n\n');
      const timer = setInterval(() => res.write('data: heartbeat\n\n'), 15000);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ready\n\n');
    } else if (req.url === '/' + imagePath || req.url === '/' + imagePath + '?thumbnail=1') {
      const small = req.url.endsWith('?thumbnail=1');
      res.writeHead(200, { 'Content-Type': small ? 'image/webp' : 'image/png' }).end(small ? thumbnail : original);
    } else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }));
  });
  const socketPath = serviceSocket(id);
  await new Promise((resolve) => local.listen(socketPath, resolve));
  let launches = 0;
  const start = () => startDevice({ port: id, host: '127.0.0.1:8765', socketPath, gatewayToken: 'test',
    origin, control: desktopControl(id, '127.0.0.1', () => launches++) });
  const d = { id, local, cancelled, stop: start() };
  devices.push(d);
  async function manager(path = '/status', body, expected = 200) {
    const { url } = JSON.parse(await readFile(runtimeFile('manager', id)));
    const u = new URL(url);
    const res = await fetch(new URL(path, u), {
      method: path === '/status' ? 'GET' : 'POST',
      body,
      headers: {
        Authorization: 'Bearer ' + u.hash.slice(1),
        origin: u.origin,
      },
    });
    assert.equal(res.status, expected);
    return res.json();
  }
  async function withWriteFailure(check) {
    const key = createHash('sha256').update(origin).digest('hex').slice(0, 16);
    const temporary = runtimeFile('device-' + key, id) + '.' + process.pid + '.tmp';
    await mkdir(temporary);
    try { await check(); } finally { await rmdir(temporary); }
  }
  await until(() => manager());
  await manager('/enable');
  await until(async () => (await manager()).online);
  const invite = await manager('/invite');
  const url = new URL(invite.url);
  const base = new URL('./', url);
  const claim = (inviteUrl = url, currentCookie = '') =>
    fetch(new URL('claim', base), {
      method: 'POST',
      headers: { origin, cookie: currentCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ invite: inviteUrl.hash.slice(1) }),
    });
  const response = await claim();
  assert.equal(response.status, 202);
  const candidate = response.headers.get('set-cookie').split(';')[0];
  assert.match(candidate.split('=')[0], /-pending$/);
  let cookie = candidate;
  const finish = credentials => fetch(new URL('pair/complete', base), {
    method: 'POST', headers: { origin, cookie: credentials },
  });
  assert.equal((await claim()).status, 403);
  const get = (path, other = cookie) => fetch(new URL(path, base), { headers: { cookie: other } });
  assert.equal((await get('api/threads')).status, 401);
  const command = action => fetch(new URL('api/desktop/' + action, base), {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal((await command('restart')).status, 401);
  const { code } = await response.json();
  await withWriteFailure(async () => {
    await manager('/approve/' + code, undefined, 500);
    assert.equal((await manager()).phones.length, 0);
    assert.equal((await finish(candidate)).status, 401);
  });
  const approved = await manager('/approve/' + code);
  assert.equal(approved.phones[0].lastSeenAt, null);
  const renamed = await manager('/rename/' + approved.phones[0].id, '备用手机');
  assert.equal(renamed.phones[0].name, '备用手机');
  assert.equal(renamed.phones[0].lastSeenAt, null);
  const firstContact = Date.now();
  const completed = await finish(candidate);
  assert.equal(completed.status, 200);
  const [active, cleared] = completed.headers.getSetCookie();
  cookie = active.split(';')[0];
  assert.match(cleared, /-pending=;.*Max-Age=0/);
  assert.equal((await (await get('api/threads')).json()).id, id);
  const seen = (await manager()).phones[0].lastSeenAt;
  assert.ok(seen >= firstContact && seen <= Date.now());
  const secondInvite = await manager('/invite');
  const second = await claim(new URL(secondInvite.url), cookie);
  assert.equal(second.status, 202);
  const secondCandidate = second.headers.get('set-cookie').split(';')[0];
  assert.equal(secondCandidate.split('=')[0], candidate.split('=')[0]);
  const both = cookie + '; ' + secondCandidate;
  assert.equal((await finish(both)).status, 401);
  assert.equal((await get('api/threads', both)).status, 200);
  await manager('/invite'); // Supersede the unfinished pairing.
  assert.equal((await get('api/threads', both)).status, 200);
  await withWriteFailure(async () => {
    await manager('/disable', undefined, 500);
    assert.equal((await manager()).enabled, true);
    await manager('/revoke/' + approved.phones[0].id, undefined, 500);
    assert.equal((await manager()).phones.length, 1);
    assert.equal((await get('api/threads')).status, 200);
  });
  for (const action of ['start', 'restart']) {
    const [one, two] = await Promise.all([command(action), command(action)]);
    assert.equal(one.status, 202);
    const job = await one.json();
    assert.equal(job.action, action);
    assert.equal((await two.json()).id, job.id);
    writeState(runtimeFile('desktop-result', id), { id: job.id, code: action === 'start' ? 0 : 25 });
    assert.equal((await (await get('api/desktop')).json()).state, action === 'start' ? 'done' : 'error');
    if (action === 'start') {
      writeState(runtimeFile('web', id), { pid: 123, ready: true });
      for (const [pid, desktop, connected] of [[123, 1, true], [123, 0, false], [124, 1, false]]) {
        writeState(runtimeFile('desktop', id), { pid, desktop });
        const status = await (await get('api/desktop')).json();
        assert.equal(status.connected, connected);
        assert.match(status.message, connected ? /共享 Codex 已连接/ : /尚未连接/);
      }
    }
  }
  assert.equal(launches, 2);
  Object.assign(d, { manager, get, cookie, phone: approved.phones[0].id, start });
  return d;
}
// Optional real-time checks. Do not shorten production timers or contact a configured relay.
async function checkTimeouts(device) {
  const probeId = randomBytes(8).toString('hex');
  ids.push(probeId);
  const silent = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(silent, 'listening');
  let opens = 0;
  silent.on('connection', peer => { opens++; peer.ping(); });
  const stop = startDevice({ origin: 'http://127.0.0.1:' + silent.address().port, port: probeId });
  try {
    const manager = await until(async () => new URL(JSON.parse(await readFile(runtimeFile('manager', probeId))).url));
    const manage = async path => (await fetch(new URL(path, manager), {
      method: path === '/status' ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + manager.hash.slice(1), origin: manager.origin },
    })).json();
    const connected = once(silent, 'connection');
    await manage('/enable');
    const disconnected = once((await connected)[0], 'close');
    await until(async () => (await manage('/status')).online);
    const stream = await device.get('api/events?keepalive');
    const reader = stream.body.getReader();
    await reader.read();
    const partial = async path => {
      const response = await device.get(path);
      assert.equal(response.status, 200);
      await assert.rejects(response.arrayBuffer());
    };
    const timeout = (ms, message) => delay(ms, null, { ref: false }).then(() => assert.fail(message));
    const heartbeats = async () => {
      const start = Date.now();
      while (Date.now() - start < 65_000) {
        const result = await reader.read();
        assert.equal(result.done, false);
        assert.match(new TextDecoder().decode(result.value), /heartbeat/);
      }
    };
    const reconnect = async () => {
      await disconnected;
      await until(async () => !(await manage('/status')).online);
      await until(async () => opens === 2 && (await manage('/status')).online);
    };
    await Promise.race([timeout(90_000, 'heartbeat or reconnect timeout'), Promise.all([
      heartbeats(), reconnect(),
      Promise.race([timeout(58_000, 'idle response never closed'), Promise.all([
        partial('api/threads/partial'), partial('api/images/partial.png'),
        device.get('api/threads/silent').then(response => assert.equal(response.status, 504)),
      ])]),
    ])]);
    assert.equal(device.cancelled.size, 3, 'relay must cancel all three stalled upstream requests');
    assert.equal((await device.manager()).online, true);
    await reader.cancel();
    assert.equal((await device.get('api/threads')).status, 200);
    console.log('PASS: silent and partial JSON/image deadlines, SSE heartbeats, silent socket reconnect');
  } finally {
    stop();
    for (const socket of silent.clients) socket.terminate();
    silent.close();
  }
}
try {
  if (!origin) {
    const reservation = createServer();
    await new Promise((r) => reservation.listen(0, '127.0.0.1', r));
    const port = reservation.address().port;
    await new Promise((r) => reservation.close(r));
    origin = 'http://127.0.0.1:' + port;
    relay = spawn(process.execPath, ['relay/server.mjs'], {
      env: {
        ...process.env,
        PORT: String(port),
        CLINK_COOKIE_KEY: randomBytes(32).toString('hex'),
        CLINK_PUBLIC_ORIGIN: origin,
      },
      stdio: 'inherit',
    });
  }
  await until(async () => (await fetch(origin + '/link/' + '0'.repeat(32) + '/')).ok);
  const a = await makeDevice(ids[0]),
    b = await makeDevice(ids[1]);
  if (process.argv.includes('--timeouts')) {
    assert.ok(relay, 'timeout tests require a local relay');
    await checkTimeouts(a);
  }
  const paneModule = await readFile(new URL('../web/chat-pane.mjs', import.meta.url), 'utf8');
  async function checkPaneModule(get) {
    const response = await get('chat-pane.mjs');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
    assert.equal(await response.text(), paneModule);
  }
  async function checkImages(get) {
    const response = await get(imagePath);
    assert.equal(response.status, 200);
    await delay(300); // A mobile reader may stall before consuming a large original.
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(original));
    const preview = await get(imagePath + '?thumbnail=1');
    assert.equal(preview.headers.get('content-type'), 'image/webp');
    assert.ok(Buffer.from(await preview.arrayBuffer()).equals(thumbnail));
  }
  assert.equal((await a.get(imagePath, '')).status, 401);
  await checkImages(a.get);
  await checkPaneModule(a.get);
  const lan = Object.values(networkInterfaces()).flat().find(n => n.family === 'IPv4' &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address))?.address ?? '127.0.0.1';
  const reservation = createServer();
  await new Promise(resolve => reservation.listen(0, lan, resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const gateway = fork(new URL('../lib/web-gateway.mjs', import.meta.url), [lan, String(port), serviceSocket(a.id)],
    { env: { ...process.env, CODEX_LINK_GATEWAY_TOKEN: 'test' } });
  try {
    await until(async () => (await fetch('http://' + lan + ':' + port + '/')).ok);
    const get = path => fetch('http://' + lan + ':' + port + '/' + path);
    await checkImages(get);
    await checkPaneModule(get);
  } finally {
    const done = once(gateway, 'exit');
    gateway.disconnect();
    await done;
  }
  console.log('PASS: LAN gateway and paired relay delivered identical large PNG and WebP thumbnail bytes');
  const forged = b.cookie.split('=')[0] + '=' + a.cookie.split('=')[1];
  assert.equal((await b.get('api/threads', forged)).status, 401);
  const stream = await a.get('api/events');
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /ready/);
  await a.manager('/revoke/' + a.phone);
  const ended = await Promise.race([
    reader.read().then(
      (v) => v.done,
      () => true,
    ),
    delay(3000).then(() => false),
  ]);
  assert.equal(ended, true, 'revocation must close an open stream');
  await until(async () => (await a.get('api/threads')).status === 401);
  assert.equal((await (await b.get('api/threads')).json()).id, b.id);
  const savedSeen = (await b.manager('/disable')).phones[0].lastSeenAt;
  await until(async () => (await b.get('api/threads')).status === 503);
  b.stop();
  b.stop = b.start();
  await until(() => b.manager());
  await b.manager('/enable');
  const savedPhone = (await b.manager()).phones[0];
  assert.equal(savedPhone.name, '备用手机');
  assert.equal(savedPhone.lastSeenAt, savedSeen);
  assert.equal((await b.manager('/rename/' + b.phone, '')).phones[0].name, '');
  await until(async () => (await b.get('api/threads')).status === 200);
  console.log(
    'PASS: two devices, single-use invitations, explicit approval, tenant isolation, SSE revocation, restart',
  );
} finally {
  for (const d of devices) {
    d.stop();
    d.local.closeAllConnections();
    d.local.close();
  }
  relay?.kill();
  const dir = new URL('../.runtime/', import.meta.url);
  for (const file of await readdir(dir))
    if (ids.some((id) => file.endsWith('-' + id + '.json')))
      await rm(new URL(file, dir), { force: true });
}

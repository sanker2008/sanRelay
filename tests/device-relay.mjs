import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import { readFile, rm, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeFile, serviceSocket, writeState } from '../lib/service-control.mjs';
import { desktopControl } from '../lib/desktop-control.mjs';
import { startDevice } from '../lib/device.mjs';

const ids = [0, 1].map(() => randomBytes(8).toString('hex'));
let origin = process.env.CLINK_TEST_ORIGIN,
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
  const local = createServer((req, res) => {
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
  const d = { id, local, stop: start() };
  devices.push(d);
  async function manager(path = '/status') {
    const { url } = JSON.parse(await readFile(runtimeFile('manager', id)));
    const u = new URL(url);
    const res = await fetch(new URL(path, u), {
      method: path === '/status' ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + u.hash.slice(1),
        origin: u.origin,
      },
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  await until(() => manager());
  await manager('/enable');
  await until(async () => (await manager()).online);
  const invite = await manager('/invite');
  const url = new URL(invite.url);
  const base = new URL('./', url);
  const claim = () =>
    fetch(new URL('claim', base), {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ invite: url.hash.slice(1) }),
    });
  const response = await claim();
  assert.equal(response.status, 202);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  assert.equal((await claim()).status, 403);
  const get = (path, other = cookie) => fetch(new URL(path, base), { headers: { cookie: other } });
  assert.equal((await get('api/threads')).status, 401);
  const command = action => fetch(new URL('api/desktop/' + action, base), {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal((await command('restart')).status, 401);
  const { code } = await response.json();
  const approved = await manager('/approve/' + code);
  assert.equal((await (await get('api/threads')).json()).id, id);
  for (const action of ['start', 'restart']) {
    const [one, two] = await Promise.all([command(action), command(action)]);
    assert.equal(one.status, 202);
    const job = await one.json();
    assert.equal(job.action, action);
    assert.equal((await two.json()).id, job.id);
    writeState(runtimeFile('desktop-result', id), { id: job.id, code: action === 'start' ? 0 : 25 });
    assert.equal((await (await get('api/desktop')).json()).state, action === 'start' ? 'done' : 'error');
  }
  assert.equal(launches, 2);
  Object.assign(d, { manager, get, cookie, phone: approved.phones[0].id, start });
  return d;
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
    await checkImages(path => fetch('http://' + lan + ':' + port + '/' + path));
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
  await b.manager('/disable');
  await until(async () => (await b.get('api/threads')).status === 503);
  b.stop();
  b.stop = b.start();
  await until(() => b.manager());
  await b.manager('/enable');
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

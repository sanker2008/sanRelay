import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TailListener, acceptsTailRequest, isTailAddress, tailAddress } from '../lib/tailscale.mjs';

test('only overlay peers and an identified Tailscale adapter qualify', async () => {
  for (const ip of ['100.64.0.1', '100.127.255.254']) assert.equal(isTailAddress(ip), true);
  for (const ip of ['100.63.255.255', '100.128.0.0', '192.168.1.1', '127.0.0.1', undefined]) {
    assert.equal(isTailAddress(ip), false);
  }
  const ethernet = [{ internal: false, address: '100.64.1.2' }];
  assert.equal(await tailAddress({ Ethernet: ethernet }), null);
  assert.equal(await tailAddress({ tailscale0: ethernet }), '100.64.1.2');
});

test('Tailscale checks the socket peer, Host and POST origin before proxying', () => {
  const host = '100.64.0.5:8765';
  const req = { method: 'POST', socket: { localAddress: '100.64.0.5', remoteAddress: '100.64.0.6' },
    headers: { host, origin: 'http://' + host } };
  assert.equal(acceptsTailRequest(req, 8765), true);
  for (const override of [{ origin: undefined }, { origin: 'http://localhost' }, { host: 'localhost' }]) {
    assert.equal(acceptsTailRequest({ ...req, headers: { ...req.headers, ...override } }, 8765), false);
  }
  req.socket.remoteAddress = '192.168.1.1';
  assert.equal(acceptsTailRequest(req, 8765), false);
});

test('enabled preference survives restarts and an offline adapter becomes usable again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'link-overlay-'));
  let address = null;
  const make = () => new TailListener(join(dir, 'setting.json'), 0,
    (_req, res) => res.end('paired gateway'), () => address);
  let listener = make();
  t.after(async () => { await listener.close(); await rm(dir, { recursive: true, force: true }); });
  assert.equal(listener.status().enabled, false);
  await writeFile(listener.file, '{"enabled":true}');
  const waiting = await listener.refresh();
  assert.equal(waiting.enabled, true);
  assert.equal(waiting.url, '');
  assert.ok(waiting.message);
  await listener.close();
  listener = make();
  address = '127.0.0.1';
  const ready = await listener.refresh();
  assert.equal(await (await fetch(ready.url)).text(), 'paired gateway');
  address = null;
  assert.equal((await listener.refresh()).url, '');
  await rm(listener.file);
  assert.equal((await listener.refresh()).enabled, false);
  assert.equal(make().status().enabled, false);
});

test('reports the applied preference revision only after closing the old listener', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'link-overlay-switch-'));
  const states = [];
  const listener = new TailListener(join(dir, 'setting.json'), 0, (_req, res) => res.end('ok'),
    () => '127.0.0.1', (status, revision) => states.push({ ...status, revision }));
  t.after(async () => { await listener.close(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(listener.file, '{"enabled":true,"revision":"on"}');
  const { url } = await listener.refresh();
  assert.equal(await (await fetch(url)).text(), 'ok');
  assert.equal(states.at(-1).revision, 'on');
  await writeFile(listener.file, '{"enabled":false,"revision":"off"}');
  await listener.refresh();
  assert.deepEqual(states.at(-1), { enabled: false, revision: 'off', url: '', message: '' });
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1500) }));
  for (const invalid of ['{"enabled":"true"}', '{', 'null']) {
    await writeFile(listener.file, invalid);
    assert.equal((await listener.refresh()).enabled, false);
  }
  await listener.close();
  await writeFile(listener.file, '{"enabled":true}');
  assert.equal((await listener.refresh()).enabled, false);
});

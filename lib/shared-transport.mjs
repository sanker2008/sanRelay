import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as reservePort } from 'node:net';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const loopback = '127.0.0.1';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function websocket(port, token) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://' + loopback + ':' + port + '/rpc', {
      headers: { Authorization: 'Bearer ' + token },
    });
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('App Server WebSocket timed out'));
    }, 750);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(socket); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('App Server is not ready')); }, { once: true });
  });
}

export class SharedTransport {
  #file;
  #refreshPairing;
  #tokenFile;
  #token = randomBytes(32).toString('hex');
  #path = '/connect/' + randomBytes(24).toString('hex');
  #worker;
  #relay;
  #socket;
  #url;
  #streams = new Set();
  #desktop = new Set();
  #closed = false;

  constructor(file, refreshPairing) {
    this.#file = file;
    this.#refreshPairing = refreshPairing;
    this.#tokenFile = file + '.' + process.pid + '.token';
  }

  async open(executable, workspace) {
    const reservation = reservePort();
    const port = await listen(reservation);
    await new Promise((resolve) => reservation.close(resolve));
    if (this.#closed) throw new Error('App Server stopped');

    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(this.#tokenFile, this.#token, { mode: 0o600 });
    this.#worker = fork(new URL('./app-server-worker.mjs', import.meta.url),
      [executable, workspace, String(port), this.#tokenFile], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
      });
    let exited = false;
    this.#worker.once('error', () => { exited = true; });
    this.#worker.once('exit', () => { exited = true; });

    for (let attempt = 0; attempt < 32 && !this.#closed && !exited; attempt++) {
      this.#socket = await websocket(port, this.#token).catch(() => undefined);
      if (this.#socket) break;
      await delay(170);
    }
    if (!this.#socket || this.#closed) throw new Error('Could not start the shared App Server');
    this.#relay = createServer((request, response) => {
      if (request.method !== 'POST' || request.url !== this.#path + '/refresh-pairing' ||
          request.headers.host !== loopback + ':' + this.#relay.address().port ||
          request.headers.origin !== undefined) {
        response.writeHead(404).end();
        return;
      }
      try {
        this.#refreshPairing();
        response.writeHead(204).end();
      } catch (error) {
        console.error('更新配对码失败 ' + (error.code ?? error.name));
        response.writeHead(500).end();
      }
    });
    this.#relay.on('upgrade', (request, client, head) => this.#upgrade(request, client, head, port));
    const relayPort = await listen(this.#relay);
    this.#url = 'ws://' + loopback + ':' + relayPort + this.#path;
    this.#publish();
    return this.#socket;
  }

  close() {
    this.#closed = true;
    this.#socket?.close();
    for (const socket of this.#streams) socket.destroy();
    this.#relay?.close();
    if (this.#worker?.connected) this.#worker.disconnect();
    try {
      rmSync(this.#tokenFile, { force: true });
      if (this.#url) rmSync(this.#file, { force: true });
    } catch { /* The next service activation replaces stale metadata. */ }
  }

  #publish() {
    if (this.#closed || !this.#url) return;
    const temporary = this.#file + '.' + process.pid + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify({
        url: this.#url, pid: process.pid, desktop: this.#desktop.size,
        pairingRefreshUrl: this.#url.replace(/^ws:/, 'http:') + '/refresh-pairing',
      }), { mode: 0o600 });
      renameSync(temporary, this.#file);
    } catch (error) {
      console.error('桌面连接信息写入失败 ' + (error.code ?? error.name));
    }
  }

  #upgrade(request, client, head, port) {
    if (request.method !== 'GET' || request.url !== this.#path ||
        request.headers.origin !== undefined || request.headers.upgrade?.toLowerCase() !== 'websocket') {
      client.destroy();
      return;
    }
    const backend = connect(port, loopback);
    this.#streams.add(client);
    this.#streams.add(backend);
    client.on('error', () => backend.destroy());
    backend.on('error', () => client.destroy());
    client.on('close', () => {
      this.#streams.delete(client);
      backend.destroy();
      if (this.#desktop.delete(client)) this.#publish();
    });
    backend.on('close', () => {
      this.#streams.delete(backend);
      client.destroy();
    });
    backend.once('connect', () => {
      const headers = Object.entries(request.headers)
        .filter(([name]) => name !== 'host' && name !== 'authorization')
        .map(([name, value]) => name + ': ' + value);
      backend.write([
        'GET /rpc HTTP/1.1', 'Host: ' + loopback + ':' + port,
        'Authorization: Bearer ' + this.#token, ...headers, '', '',
      ].join('\r\n'));
      if (head.length) backend.write(head);
      client.pipe(backend);
      backend.pipe(client);
    });
    backend.once('data', (chunk) => {
      if (/^HTTP\/1\.1 101\b/.test(chunk.toString('ascii', 0, 22))) {
        this.#desktop.add(client);
        this.#publish();
      }
    });
  }
}

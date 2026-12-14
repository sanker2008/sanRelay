import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';


const run = promisify(execFile);

export function isTailAddress(ip) {
  if (!isIPv4(ip)) return false;
  const [first, second] = ip.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

export function acceptsTailRequest(req, port) {
  const host = req.socket.localAddress + ':' + port;
  return isTailAddress(req.socket.remoteAddress) && req.headers.host === host &&
    (req.method !== 'POST' || req.headers.origin === 'http://' + host);
}

export async function tailAddress(interfaces = networkInterfaces()) {
  const macTunnels = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || !isTailAddress(entry.address)) continue;
      if (/^tailscale(?:\d+)?$/i.test(name)) return entry.address;
      if (process.platform === 'darwin' && /^utun\d+$/.test(name)) macTunnels.push(entry.address);
    }
  }
  if (macTunnels.length) {
    for (const cli of ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale']) {
      try {
        const { stdout } = await run(cli, ['ip', '-4'], { timeout: 3000 });
        if (macTunnels.includes(stdout.trim())) return stdout.trim();
      } catch { /* Try the other macOS distribution. */ }
    }
  }
  return null;
}

// Only the extra socket is replaced when the overlay appears or disappears.
export class TailListener {
  #enabled = false;
  #closed = false;
  #server;
  #timer;
  #pending = Promise.resolve();
  #message = '';
  constructor(file, port, handler, discover = tailAddress, publish = () => {}) {
    this.file = file;
    this.port = port;
    this.handler = handler;
    this.discover = discover;
    this.publish = publish;
  }

  status() {
    const bound = this.#server?.address();
    return { enabled: this.#enabled, url: bound ? 'http://' + bound.address + ':' + bound.port + '/' : '', message: this.#message };
  }

  refresh() {
    const operation = this.#pending.then(async () => {
      if (this.#closed) return this.status();
      let preference;
      try { preference = JSON.parse(readFileSync(this.file, 'utf8')); } catch { /* Fail closed. */ }
      this.#enabled = preference?.enabled === true;
      const revision = typeof preference?.revision === 'string' ? preference.revision : null;
      clearTimeout(this.#timer);
      this.#message = '';
      try {
        const address = this.#enabled && await this.discover();
        if (this.#server && this.#server.address()?.address !== address) this.#closeSocket();
        if (address && !this.#server) {
          const server = createServer({ requestTimeout: 30000, headersTimeout: 15000 }, this.handler);
          const ready = once(server, 'listening');
          server.listen({ host: address, port: this.port, exclusive: true });
          await ready;
          this.#server = server;
        }
        if (this.#enabled && !address) this.#message = '等待电脑连接 Tailscale。手机和电脑需加入同一 Tailscale 网络。';
      } catch {
        this.#closeSocket();
        this.#message = '无法监听 Tailscale 地址，请检查客户端连接和端口占用。';
      }
      const status = this.status();
      if (!this.#closed) {
        let retry = this.#enabled ? 15_000 : 0;
        if (this.publish(status, revision) === false) retry = 1000;
        if (retry) this.#timer = setTimeout(() => this.refresh(), retry).unref();
      }
      return status;
    });
    this.#pending = operation.catch(() => {});
    return operation;
  }

  #closeSocket() {
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = undefined;
  }

  async close() {
    this.#closed = true;
    await this.#pending;
    this.#enabled = false;
    clearTimeout(this.#timer);
    this.#closeSocket();
  }
}

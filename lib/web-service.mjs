import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { runtimeFile, serviceSocket, writeState } from './service-control.mjs';

export class WebService extends EventEmitter {
  #port;
  #token;
  #address;
  #lastAddress;
  #child;
  #retry;
  #stateRetry;
  #failures = 0;
  #ready = false;
  #closed = false;

  constructor(port, token) {
    super();
    this.#port = port;
    this.#token = token;
  }

  get enabled() { return Boolean(this.#address); }

  start(address) {
    if (this.#address) return;
    this.#lastAddress = this.#address = address;
    this.#failures = 0;
    if (!this.#child) this.#launch();
  }

  stop() {
    this.#address = undefined;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#ready = false;
    this.#publish();
    this.#child?.kill();
  }

  close() {
    this.#closed = true;
    this.stop();
  }

  #launch() {
    if (this.#closed || !this.#address) return;
    const child = fork(new URL('./web-gateway.mjs', import.meta.url),
      [this.#address, String(this.#port), serviceSocket(this.#port)], {
        env: { ...process.env, CODEX_LINK_GATEWAY_TOKEN: this.#token },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
      });
    this.#child = child;
    this.#publish();
    let onlineAt;
    child.on('message', (message) => {
      if (message !== 'listening' || child !== this.#child || !this.#address) return;
      this.#ready = true;
      onlineAt = Date.now();
      this.#publish();
    });
    child.once('error', (error) => console.error('网页进程启动失败 ' + (error.code ?? error.name)));
    child.once('close', () => {
      if (child !== this.#child) return;
      this.#child = undefined;
      this.#ready = false;
      this.#publish();
      if (!this.#address || this.#closed) return;
      if (onlineAt && Date.now() - onlineAt >= 15_000) this.#failures = 0;
      const delay = Math.min(1000 * 2 ** this.#failures++, 8000);
      this.#retry = setTimeout(() => {
        this.#retry = undefined;
        if (!this.#child) this.#launch();
      }, delay);
    });
  }

  #publish() {
    const snapshot = {
      pid: process.pid, gatewayPid: this.#child?.pid ?? null, address: this.#address ?? null,
      lastAddress: this.#lastAddress, enabled: this.enabled, ready: this.#ready,
    };
    clearTimeout(this.#stateRetry);
    this.#saveSnapshot(snapshot);
    this.emit('status', snapshot);
  }

  #saveSnapshot(snapshot, attempt = 0) {
    try {
      writeState(runtimeFile('web', this.#port), snapshot);
    } catch (error) {
      if (!this.#closed && attempt < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
        this.#stateRetry = setTimeout(() => this.#saveSnapshot(snapshot, attempt + 1), 100).unref();
      } else {
        console.error('网页状态写入失败 ' + (error.code ?? error.name));
      }
    }
  }
}

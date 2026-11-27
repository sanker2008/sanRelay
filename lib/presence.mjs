import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hostname } from 'node:os';
import { readFile } from 'node:fs/promises';

export async function computerDisplayName(file = new URL('../.runtime/settings.json', import.meta.url)) {
  try {
    const { computerName } = JSON.parse(await readFile(file, 'utf8'));
    if (typeof computerName === 'string' && computerName.trim()) return computerName.trim().slice(0, 64);
  } catch { /* Existing installations can have no settings file. */ }
  return hostname();
}

export class Presence {
  #file;
  #address;
  #views = new Map();
  #timer;
  #failed = false;

  constructor(file, address) {
    this.#file = file;
    this.#address = address;
  }

  start() {
    this.#publish();
    this.#timer = setInterval(() => this.#publish(), 4_000).unref();
  }

  touch(session, viewId, sequence, online) {
    const key = session + ':' + viewId;
    const previous = this.#views.get(key);
    if (previous && previous.sequence >= sequence) return;
    this.#views.set(key, { session, sequence, online, seenAt: Date.now() });
    if (Boolean(previous?.online) !== online) this.#publish();
  }

  close() {
    clearInterval(this.#timer);
    this.#views.clear();
    this.#publish();
  }

  #publish() {
    const now = Date.now();
    const online = new Set();
    for (const [key, view] of this.#views) {
      if (now - view.seenAt >= 18_000) this.#views.delete(key);
      else if (view.online) online.add(view.session);
    }
    const temporary = this.#file + '.' + process.pid + '.tmp';
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(temporary, JSON.stringify({
        pid: process.pid, address: this.#address, online: online.size, updatedAt: now,
      }));
      renameSync(temporary, this.#file);
      this.#failed = false;
    } catch (error) {
      if (!this.#failed) console.error('连接状态写入失败 ' + (error.code ?? error.name));
      this.#failed = true;
    }
  }
}

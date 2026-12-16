import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { HttpError } from './conversations.mjs';

function agyExecutable() {
  if (process.env.CODEX_LINK_AGY_EXECUTABLE) return process.env.CODEX_LINK_AGY_EXECUTABLE;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const installed = join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    if (existsSync(installed)) return installed;
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

export class AgyAcp extends EventEmitter {
  #cwd;
  #dataDir;
  #wsl;
  #profileKey;
  #child;
  #ready;
  #next = 0;
  #pending = new Map();

  constructor(cwd, dataDir, { wsl = null, profileKey } = {}) {
    super();
    this.#cwd = cwd;
    this.#dataDir = dataDir;
    this.#wsl = wsl;
    this.#profileKey = profileKey ?? dataDir;
  }

  get profile() { return this.#profileKey; }

  connect() {
    if (this.#ready) return this.#ready;
    const acpArgs = this.#dataDir ? ['acp', '--app-data-dir', this.#dataDir] : ['acp'];
    const child = this.#wsl
      ? spawn('wsl.exe', [
          '-d', this.#wsl.distro,
          ...(this.#wsl.linuxCwd ? ['--cd', this.#wsl.linuxCwd] : []),
          '--', this.#wsl.executable || 'agy', ...acpArgs,
        ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
      : spawn(agyExecutable(), acpArgs, {
          cwd: this.#cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        });
    this.#child = child;
    const failed = (error) => {
      if (this.#child !== child) return;
      const missingMessage = this.#wsl
        ? '找不到 WSL (' + this.#wsl.distro + ') 中的 agy。请在 WSL 中安装并登录 Antigravity CLI。'
        : '找不到 agy。请在电脑上安装并登录 Antigravity CLI。';
      this.close(error?.code === 'ENOENT' ? new HttpError(503, missingMessage) : undefined);
    };
    child.once('error', failed);
    child.once('close', failed);
    child.stdin.on('error', failed);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (child !== this.#child) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message !== 'object') return;
      if (message.method && message.id != null) {
        const reply = (response) => {
          if (child === this.#child && child.stdin.writable) this.#write({ id: message.id, ...response });
        };
        if (message.method === 'session/request_permission') {
          this.emit('permission', message.params, (outcome) => reply({ result: { outcome } }));
        } else {
          reply({ error: { code: -32601, message: 'Unsupported client method' } });
        }
      } else if (message.method === 'session/update') {
        this.emit('update', message.params);
      } else if (message.id != null) {
        const job = this.#pending.get(message.id);
        if (!job) return;
        this.#pending.delete(message.id);
        clearTimeout(job.timer);
        if (!message.error) job.resolve(message.result);
        else {
          const detail = String(message.error.message || '').slice(0, 450);
          const code = job.method === 'session/load' && /^Session not found\b/i.test(detail)
            ? 'agy_session_not_found' : undefined;
          job.reject(new HttpError(502, 'Antigravity ' + job.method + ' 失败。' + detail, code));
        }
      }
    });
    this.#ready = this.#request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'codex-link', version: '0.1.0' },
    }).then((info) => {
      if (info?.protocolVersion !== 1) throw new HttpError(502, 'Antigravity ACP 协议版本不兼容。');
      return info.agentCapabilities;
    }).catch((error) => {
      if (child === this.#child) this.close(error);
      throw error;
    });
    return this.#ready;
  }

  async call(method, params) {
    await this.connect();
    return this.#request(method, params);
  }

  notify(method, params) { this.#write({ method, params }); }

  #write(message) {
    if (!this.#child?.stdin.writable) throw new HttpError(503, 'Antigravity 已断开。');
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.#next;
      // A prompt can legitimately wait for a long task or for the phone's approval.
      const timer = method === 'session/prompt' ? undefined : setTimeout(() => {
        this.#pending.delete(id);
        reject(new HttpError(504, 'Antigravity 响应超时，请检查电脑上的 agy 后重试。'));
      }, 40_000);
      this.#pending.set(id, { method, resolve, reject, timer });
      try { this.#write({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  close(error = new HttpError(503, 'Antigravity 连接已断开，请重新读取会话。')) {
    const child = this.#child;
    if (!child) return;
    this.#child = this.#ready = undefined;
    for (const job of this.#pending.values()) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    this.#pending.clear();
    child.stdin.end();
    child.kill();
    this.emit('disconnect', error);
  }
}

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { RpcError } from './codex.mjs';

export class WslCodex extends EventEmitter {
  #distro;
  #executable;
  #workspace;
  #spawnProcess;
  #child;
  #ready;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  constructor(distro, executable = 'codex', workspace, { spawnProcess = spawn } = {}) {
    super();
    this.#distro = distro;
    this.#executable = executable;
    this.#workspace = workspace;
    this.#spawnProcess = spawnProcess;
  }

  get distro() { return this.#distro; }

  async connect() {
    if (this.#closed) throw new RpcError('initialize', '服务已停止。');
    if (this.#ready) return this.#ready;
    const args = [
      '-d', this.#distro,
      ...(this.#workspace ? ['--cd', this.#workspace] : []),
      '--', this.#executable,
      '-c', 'thread_unload_delay_secs=15',
      'app-server', '--stdio',
    ];
    const child = this.#spawnProcess('wsl.exe', args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.#child = child;
    const onDisconnect = () => this.#disconnected(child);
    child.once('error', onDisconnect);
    child.once('close', onDisconnect);
    child.stdin.on('error', onDisconnect);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => this.#receive(child, line));

    this.#ready = (async () => {
      await this.#request(child, 'initialize', {
        clientInfo: { name: 'codex_link', title: 'sanRelay', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      if (this.#child !== child) throw new RpcError('initialize', 'WSL Codex App Server 已断开。');
      this.#write(child, { method: 'initialized' });
    })();

    try {
      await this.#ready;
    } catch (error) {
      this.#disconnected(child);
      throw error;
    }
  }

  async call(method, params) {
    await this.connect();
    return this.#request(this.#child, method, params);
  }

  close() {
    this.#closed = true;
    if (this.#child) this.#disconnected(this.#child);
  }

  #write(child, message) {
    if (this.#child !== child || !child?.stdin?.writable) {
      throw new RpcError('connection', 'WSL Codex App Server 未连接。');
    }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #request(child, method, params) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RpcError(method, 'Codex App Server 请求超时。'));
      }, 45_000);
      this.#pending.set(id, { method, resolve, reject, timer });
      try {
        this.#write(child, { id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #receive(child, line) {
    if (this.#child !== child) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.method && message.id !== undefined) {
      const { id, method, params } = message;
      if (method === 'item/fileChange/requestApproval') {
        let handled = false;
        this.emit('fileApproval', params, (decision) => {
          if (this.#child !== child) return;
          this.#write(child, { id, result: { decision } });
        }, () => { handled = true; }, id);
        if (handled) return;
      }
      const declines = {
        'item/commandExecution/requestApproval': { decision: 'decline' },
        'item/fileChange/requestApproval': { decision: 'decline' },
        'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
        'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null },
      };
      const result = Object.hasOwn(declines, method) ? declines[method] : null;
      try {
        this.#write(child, result
          ? { id, result }
          : { id, error: { code: -32601, message: 'sanRelay does not handle this interactive request' } });
      } catch {
        this.#disconnected(child);
      }
      if (params?.threadId) this.emit('interactive', params.threadId);
      return;
    }
    if (message.method) {
      this.emit('notification', message.method, message.params);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new RpcError(pending.method, message.error.message));
    else pending.resolve(message.result);
  }

  #disconnected(child) {
    if (this.#child !== child) return;
    this.#ready = undefined;
    this.#child = undefined;
    try { child.stdin?.end(); } catch {}
    try { child.kill(); } catch {}
    for (const { method, reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new RpcError(method, 'Codex App Server 已断开。'));
    }
    this.#pending.clear();
    this.emit('disconnect');
  }
}

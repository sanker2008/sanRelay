import { EventEmitter } from 'node:events';
import { SharedTransport } from './shared-transport.mjs';

export class RpcError extends Error {
  constructor(method, message) {
    super(message);
    this.method = method;
  }
}

export class Codex extends EventEmitter {
  #executable;
  #workspace;
  #transportFile;
  #refreshPairing;
  #transport;
  #socket;
  #ready;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  constructor(executable, workspace, transportFile, refreshPairing) {
    super();
    this.#executable = executable;
    this.#workspace = workspace;
    this.#transportFile = transportFile;
    this.#refreshPairing = refreshPairing;
  }

  async connect() {
    if (this.#closed) throw new RpcError('initialize', '服务已停止。');
    if (this.#ready) return this.#ready;
    const transport = new SharedTransport(this.#transportFile, this.#refreshPairing);
    this.#transport = transport;
    this.#ready = (async () => {
      const socket = await transport.open(this.#executable, this.#workspace);
      if (this.#transport !== transport) {
        socket.close();
        throw new RpcError('initialize', 'Codex App Server 已断开。');
      }
      this.#socket = socket;
      socket.addEventListener('message', ({ data }) => this.#receive(transport, data));
      socket.addEventListener('error', () => this.#disconnected(transport));
      socket.addEventListener('close', () => this.#disconnected(transport));
      await this.#request('initialize', {
        clientInfo: { name: 'codex_link', title: 'Codex Link', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      this.#write({ method: 'initialized' });
    })();
    try {
      await this.#ready;
    } catch (error) {
      this.#disconnected(transport);
      throw error;
    }
  }

  async call(method, params) {
    await this.connect();
    return this.#request(method, params);
  }

  close() {
    this.#closed = true;
    if (this.#transport) this.#disconnected(this.#transport);
  }

  #write(message) {
    if (this.#socket?.readyState !== WebSocket.OPEN) throw new RpcError('connection', 'Codex App Server 未连接。');
    this.#socket.send(JSON.stringify({ jsonrpc: '2.0', ...message }));
  }

  #request(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RpcError(method, 'Codex App Server 请求超时。'));
      }, 45_000);
      this.#pending.set(id, { method, resolve, reject, timer });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #receive(transport, line) {
    if (this.#transport !== transport) return;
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
          if (this.#transport !== transport) return;
          this.#write({ id, result: { decision } });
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
        this.#write(result
          ? { id, result }
          : { id, error: { code: -32601, message: 'Codex Link does not handle this interactive request' } });
      } catch {
        this.#disconnected(transport);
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

  #disconnected(transport) {
    if (this.#transport !== transport) return;
    this.#ready = undefined;
    this.#transport = undefined;
    this.#socket = undefined;
    transport.close();
    for (const { method, reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new RpcError(method, 'Codex App Server 已断开。'));
    }
    this.#pending.clear();
    this.emit('disconnect');
  }
}

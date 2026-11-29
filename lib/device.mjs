import { randomBytes, randomInt, createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { WebSocket } from 'ws';
import qrcode from 'qrcode-generator';
import { runtimeFile, writeState } from './service-control.mjs';

const hex = (n) => randomBytes(n).toString('hex');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const json = (res, status, data) =>
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
const lifetime = 30 * 86400000;

export function startDevice({ port, host, socketPath, gatewayToken, origin, control }) {
  const stateFile = runtimeFile('device-' + hash(origin).slice(0, 16), port),
    managerFile = runtimeFile('manager', port);
  let state;
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  state ??= { enabled: false, secret: null, phones: [] };
  const admin = hex(32),
    jobs = new Map();
  let ws,
    retry,
    stopped = false,
    invite,
    pending;
  function save() {
    writeState(stateFile, state);
  }
  function send(socket, message) {
    if (socket.readyState === 1) socket.send(JSON.stringify(message));
  }
  function answer(socket, key, status, data) {
    send(socket, {
      key,
      status,
      type: 'application/json',
      data: Buffer.from(JSON.stringify(data)).toString('base64'),
      end: true,
    });
  }
  function connect() {
    if (stopped || !state.enabled) return;
    const socket = new WebSocket(
      origin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/link/connect',
      {
        headers: { authorization: 'Bearer ' + state.secret },
        maxPayload: 18 * 1024 * 1024,
        handshakeTimeout: 10000,
        perMessageDeflate: false,
      },
    );
    ws = socket;
    socket.on('error', () => {});
    socket.on('close', () => {
      if (ws !== socket) return;
      for (const job of jobs.values()) job.call.destroy();
      jobs.clear();
      ws = null;
      if (state.enabled && !stopped) retry = setTimeout(connect, 3000 + randomInt(2000));
    });
    socket.on('message', (raw) => {
      try {
        const m = JSON.parse(raw);
        if (m.imageDrain) {
          jobs.get(m.imageDrain)?.reply?.resume();
          return;
        }
        if (m.cancel) {
          jobs.get(m.cancel)?.call.destroy();
          return;
        }
        if (!/^[a-f0-9]{24}$/.test(m.key) || !/^[a-f0-9]{64}$/.test(m.grant)) return;
        const key = hash(m.grant);
        if (m.path === '/claim' && m.method === 'POST') {
          const input = JSON.parse(Buffer.from(m.body, 'base64'));
          if (!invite || invite.expires < Date.now() || input.invite !== invite.token)
            return answer(socket, m.key, 403, { error: '二维码已使用或过期，请重新生成。' });
          invite = null;
          pending = { key, code: String(randomInt(100000, 1000000)), expires: Date.now() + 180000 };
          return answer(socket, m.key, 202, { code: pending.code });
        }
        const phone = state.phones.find((p) => p.key === key && p.expires > Date.now());
        if (!phone) return answer(socket, m.key, 401, { error: '请在电脑上扫码并允许这部手机。' });
        if (m.path === '/api/remote-status') return answer(socket, m.key, 200, { ok: true });
        if (control && (m.path === '/api/desktop' || m.path.startsWith('/api/desktop/'))) {
          try { return answer(socket, m.key, ...control(m.method, m.path)); }
          catch { return answer(socket, m.key, 503, { error: '电脑控制暂时不可用。' }); }
        }
        if (
          !['POST', 'GET'].includes(m.method) ||
          !/^\/api\/(threads|events|images|presence|projects)([/?]|$)/.test(m.path)
        )
          return answer(socket, m.key, 404, { error: '地址无效' });
        if (jobs.size >= 32) return answer(socket, m.key, 429, { error: '请求过多' });
        const call = request(
          {
            socketPath,
            path: m.path,
            method: m.method,
            headers: {
              host,
              origin: 'http://' + host,
              'content-type': 'application/json',
              'x-codex-link-peer': host.split(':')[0],
              'x-codex-link-gateway': gatewayToken,
              'x-codex-link-device-session': key,
              'x-codex-link-device-expiry': String(phone.expires),
            },
          },
          (reply) => {
            send(socket, { key: m.key, status: reply.statusCode, type: reply.headers['content-type'] });
            const paced = m.imageFlow && reply.headers['content-type']?.startsWith('image/');
            if (paced) jobs.get(m.key).reply = reply;
            let sent = 0;
            reply.on('data', (chunk) => {
              if (socket.bufferedAmount > 8 * 1024 * 1024) return socket.terminate();
              sent += chunk.length;
              const drain = paced && sent >= 96 * 1024;
              if (drain) {
                reply.pause();
                sent = 0;
              }
              send(socket, { key: m.key, data: chunk.toString('base64'), drain: drain || undefined });
            });
            reply.on('end', () => send(socket, { key: m.key, end: true }));
            reply.on('error', () => send(socket, { key: m.key, abort: true }));
          },
        );
        jobs.set(m.key, { call, key });
        call.on('close', () => jobs.delete(m.key));
        call.on('error', () => send(socket, { key: m.key, abort: true }));
        call.end(Buffer.from(m.body, 'base64'));
      } catch {
        socket.terminate();
      }
    });
  }
  if (state.enabled) connect();
  const manager = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
    );
    const base = 'http://127.0.0.1:' + manager.address().port;
    if (req.headers.host !== new URL(base).host) return json(res, 403, {});
    if (
      req.headers.authorization !== 'Bearer ' + admin ||
      (req.method === 'POST' && req.headers.origin !== base)
    )
      return json(res, 403, {});
    try {
      if (req.method === 'POST') {
        if (req.url === '/enable') {
          if (!state.enabled) {
            state.secret ??= hex(32);
            state.enabled = true;
            save();
            connect();
          }
        } else if (req.url === '/disable') {
          state.enabled = false;
          save();
          clearTimeout(retry);
          ws?.terminate();
          invite = pending = null;
        } else if (req.url === '/invite' && ws?.readyState === 1) {
          const token = hex(24);
          const url = origin + '/link/' + hash(state.secret).slice(0, 32) + '/pair#' + token;
          const code = qrcode(0, 'M');
          code.addData(url);
          code.make();
          invite = { token, url, expires: Date.now() + 180000, image: code.createDataURL(5) };
          pending = null;
        } else if (
          req.url.startsWith('/approve/') &&
          pending &&
          pending.expires > Date.now() &&
          req.url === '/approve/' + pending.code
        ) {
          state.phones = state.phones.filter((p) => p.expires > Date.now());
          if (state.phones.length >= 32) return json(res, 409, { error: '请先移除旧手机' });
          state.phones.push({
            key: pending.key,
            id: hex(8),
            added: Date.now(),
            expires: Date.now() + lifetime,
          });
          save();
          pending = null;
        } else if (req.url.startsWith('/revoke/')) {
          const phone = state.phones.find((p) => '/revoke/' + p.id === req.url);
          if (!phone) return json(res, 404, {});
          state.phones = state.phones.filter((p) => p !== phone);
          save();
          for (const job of jobs.values()) if (job.key === phone.key) job.call.destroy();
        } else return json(res, 409, { error: '操作已过期或电脑尚未连上中继' });
      } else if (req.method !== 'GET' || req.url !== '/status') return json(res, 404, {});
      return json(res, 200, {
        enabled: state.enabled,
        online: ws?.readyState === 1,
        image: invite?.expires > Date.now() ? invite.image : null,
        url: invite?.expires > Date.now() ? invite.url : null,
        code: pending?.expires > Date.now() ? pending.code : null,
        phones: state.phones
          .filter((p) => p.expires > Date.now())
          .map(({ id, added }) => ({ id, added })),
      });
    } catch {
      return json(res, 500, { error: '本机远程配置操作失败' });
    }
  });
  manager.listen(0, '127.0.0.1', () =>
    writeState(managerFile, { url: 'http://127.0.0.1:' + manager.address().port + '/#' + admin }),
  );
  return () => {
    stopped = true;
    clearTimeout(retry);
    ws?.terminate();
    manager.close();
    manager.closeAllConnections();
    rmSync(managerFile, { force: true });
  };
}

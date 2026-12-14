import { randomBytes, randomInt, createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { WebSocket } from 'ws';
import qrcode from 'qrcode-generator';
import { readPairingInvite } from './access.mjs';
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
  function save(next) {
    writeState(stateFile, next);
    state = next;
  }
  function cancelJobs() {
    for (const job of jobs.values()) job.call.destroy();
    jobs.clear();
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
    // Relay pings every 30 s. Dead links need not deliver a TCP close event.
    let watchdog;
    const activity = () => {
      if (ws !== socket || stopped || !state.enabled) return;
      if (watchdog) watchdog.refresh();
      else watchdog = setTimeout(() => socket.terminate(), 65_000).unref();
    };
    socket.on('open', activity);
    socket.on('ping', activity);
    socket.on('message', activity);
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(watchdog);
      if (ws !== socket) return;
      cancelJobs();
      ws = null;
      if (state.enabled && !stopped) retry = setTimeout(connect, 3000 + randomInt(2000));
    });
    socket.on('message', (raw) => {
      if (ws !== socket || stopped || !state.enabled) return;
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
          const token = typeof m.body === 'string' && readPairingInvite(Buffer.from(m.body, 'base64'));
          if (!token) return answer(socket, m.key, 400, { error: '配对请求格式无效。' });
          if (!invite || invite.expires < Date.now() || token !== invite.token)
            return answer(socket, m.key, 403, { error: '二维码已使用或过期，请重新生成。' });
          invite = null;
          pending = { key, code: String(randomInt(100000, 1000000)), expires: Date.now() + 180000 };
          return answer(socket, m.key, 202, { code: pending.code });
        }
        const now = Date.now();
        const phone = state.phones.find((p) => p.key === key && p.expires > now);
        if (!phone) return answer(socket, m.key, 401, { error: '请在电脑上扫码并允许这部手机。' });
        // The panel displays minutes. Coalesce the phone's frequent presence heartbeats.
        if (Math.floor((phone.lastSeenAt ?? 0) / 60000) !== Math.floor(now / 60000)) {
          try { save({ ...state, phones: state.phones.map(p => p === phone ? { ...p, lastSeenAt: now } : p) }); }
          catch (error) { console.error('最近连接时间保存失败', error.code ?? error.name); }
        }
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
            const job = jobs.get(m.key);
            if (!job || call.destroyed) { reply.destroy(); return; }
            send(socket, { key: m.key, status: reply.statusCode, type: reply.headers['content-type'] });
            const paced = m.imageFlow && reply.headers['content-type']?.startsWith('image/');
            if (paced) job.reply = reply;
            let sent = 0;
            reply.on('data', (chunk) => {
              if (socket.bufferedAmount > 8 * 1024 * 1024) return socket.terminate();
              sent += chunk.length;
              const drain = paced && sent >= 256 * 1024;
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
  const manager = createServer(async (req, res) => {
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
            save({ ...state, secret: state.secret ?? hex(32), enabled: true });
            connect();
          }
        } else if (req.url === '/disable') {
          save({ ...state, enabled: false });
          clearTimeout(retry);
          cancelJobs();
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
          const phones = state.phones.filter((p) => p.expires > Date.now());
          if (phones.length >= 32) return json(res, 409, { error: '请先移除旧手机' });
          phones.push({
            key: pending.key,
            id: hex(8),
            added: Date.now(),
            expires: Date.now() + lifetime,
          });
          save({ ...state, phones });
          pending = null;
        } else if (req.url.startsWith('/rename/')) {
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 256) return json(res, 400, { error: '备注太长' });
            chunks.push(chunk);
          }
          const name = Buffer.concat(chunks).toString('utf8').trim();
          if (name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) return json(res, 400, { error: '备注无效' });
          const phone = state.phones.find(p => '/rename/' + p.id === req.url && p.expires > Date.now());
          if (!phone) return json(res, 404, {});
          save({ ...state, phones: state.phones.map(p => p === phone ? { ...p, name } : p) });
        } else if (req.url.startsWith('/revoke/')) {
          const phone = state.phones.find((p) => '/revoke/' + p.id === req.url);
          if (!phone) return json(res, 404, {});
          save({ ...state, phones: state.phones.filter((p) => p !== phone) });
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
          .map(({ id, added, name = '', lastSeenAt = null }) => ({ id, added, name, lastSeenAt })),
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
    cancelJobs();
    ws?.terminate();
    manager.close();
    manager.closeAllConnections();
    rmSync(managerFile, { force: true });
  };
}

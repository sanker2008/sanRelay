import { createServer } from 'node:http';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { readPairingInvite, setWebHeaders } from '../lib/access.mjs';

const sockets = new Map();
const pending = new Map();
let bufferedRequests = 0;
const prefix = '/link/';
const origin = new URL(process.env.CLINK_PUBLIC_ORIGIN).origin;
const signingKey = process.env.CLINK_COOKIE_KEY;
if (!/^[a-f0-9]{64}$/.test(signingKey || '')) throw Error('Missing relay cookie signing key');
const sign = (id, grant) =>
  createHmac('sha256', signingKey)
    .update(id + grant)
    .digest('hex');
const assets = new Map();
for (const [name, file, type] of [
  ['', 'web/index.html', 'text/html'],
  ['app.js', 'web/app.js', 'text/javascript'],
  ['chat-pane.mjs', 'web/chat-pane.mjs', 'text/javascript'],
  ['theme.js', 'web/theme.js', 'text/javascript'],
  ['message-markdown.mjs', 'web/message-markdown.mjs', 'text/javascript'],
  ['styles.css', 'web/styles.css', 'text/css'],
  ['icons.svg', 'web/icons.svg', 'image/svg+xml'],
  ['codex-link.png', 'web/codex-link.png', 'image/png'],
  ['codex.png', 'web/codex.png', 'image/png'],
  ['antigravity.png', 'web/antigravity.png', 'image/png'],
  ['manifest.webmanifest', 'relay/manifest.webmanifest', 'application/manifest+json'],
  ['sw.js', 'relay/sw.js', 'text/javascript'],
  ['pwa-192.png', 'relay/pwa-192.png', 'image/png'],
  ['pwa-512.png', 'relay/pwa-512.png', 'image/png'],
  [
    'markdown-it.mjs',
    'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs',
    'text/javascript',
  ],
  ['pair', 'relay/pair.html', 'text/html'],
  ['pair.js', 'relay/pair.js', 'text/javascript'],
]) {
  let data = await readFile(new URL('../' + file, import.meta.url));
  if (name === '') {
    data = data.toString('utf8').replace('</head>', [
      '  <link rel="manifest" href="./manifest.webmanifest">',
      '  <link rel="apple-touch-icon" href="./pwa-192.png">',
      '</head>',
    ].join('\n'));
  }
  assets.set(name, [data, type]);
}
const wsServer = new WebSocketServer({
  noServer: true,
  maxPayload: 256 * 1024,
  perMessageDeflate: false,
});
const hex = (n) => randomBytes(n).toString('hex');
const cookieOptions = '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=';
function readCookie(header, name) {
  return header?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}
const fail = (res, status, error) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error }));
};
const server = createServer({ requestTimeout: 30000 }, async (req, res) => {
  setWebHeaders(res);
  try {
    const match = /^\/link\/([a-f0-9]{32})\/([^?#]*)(\?[^#]*)?$/.exec(req.url);
    if (!match) return fail(res, 404, '地址无效');
    const [, id, path, query = ''] = match;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      if (path === 'manifest.webmanifest' && query) {
        const name = new URLSearchParams(query).get('name')?.trim().slice(0, 64);
        if (name) {
          const manifest = { ...JSON.parse(file), name, short_name: name };
          return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(JSON.stringify(manifest));
        }
      }
      return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(file);
    }
    const claim = path === 'claim' && req.method === 'POST';
    const complete = path === 'pair/complete' && req.method === 'POST';
    if (!claim && !complete && (!/^api\/[a-z0-9/-]+(?:\.(?:jpeg|png|webp|gif))?$/.test(path) || path === 'api/pair'))
      return fail(res, 404, '地址无效');
    if (
      !['POST', 'GET'].includes(req.method) ||
      (req.method === 'POST' && req.headers.origin !== origin)
    )
      return fail(res, 403, '来源无效');
    const cookieName = '__Host-clink-' + id;
    const pendingCookie = cookieName + '-pending';
    const candidate = readCookie(req.headers.cookie, pendingCookie);
    // Older pairing pages poll remote-status directly.
    const promote = complete || (path === 'api/remote-status' && req.method === 'GET' && Boolean(candidate));
    const credential = promote ? candidate : readCookie(req.headers.cookie, cookieName);
    const [saved, signature] = (credential || '').split('.');
    const grant = claim ? hex(32) : saved;
    if (!grant || !/^[a-f0-9]{64}$/.test(grant)) return fail(res, 401, '请在电脑上扫码配对');
    if (!claim && signature !== sign(promote ? 'pending:' + id : id, grant)) return fail(res, 401, '请重新配对');
    const ws = sockets.get(id);
    if (!ws) return fail(res, 503, '电脑离线，请启动 sanRelay');
    if (ws.jobs.size >= 32 || pending.size >= 512) return fail(res, 429, '请求过多');
    const key = hex(12);
    const job = { ws, res, claim, promote, cookieName, pendingCookie, grant, path };
    pending.set(key, job);
    ws.jobs.add(key);
    // Sliding deadline: heartbeats keep SSE alive; partial bodies must also make progress.
    job.timer = setTimeout(() => fail(res, 504, '电脑响应超时'), path === 'api/events' ? 60_000 : 50_000).unref();
    res.on('close', () => {
      clearTimeout(job.timer);
      pending.delete(key);
      ws.jobs.delete(key);
      if (ws.readyState === 1) ws.send(JSON.stringify({ cancel: key }));
    });
    const chunks = [];
    let length = 0;
    try {
      for await (const chunk of req) {
        if (length + chunk.length > (claim ? 1024 : 13 * 1024 * 1024)) return fail(res, 413, '请求过大');
        if (bufferedRequests + chunk.length > 24 * 1024 * 1024) return fail(res, 503, '中继繁忙');
        bufferedRequests += chunk.length;
        length += chunk.length;
        chunks.push(chunk);
      }
      if (ws.readyState !== 1 || res.destroyed) return fail(res, 503, '电脑已离线');
      if (ws.bufferedAmount > 1024 * 1024) return fail(res, 503, '电脑连接繁忙');
      const body = Buffer.concat(chunks);
      if (claim && !readPairingInvite(body)) return fail(res, 400, '配对请求格式无效。');
      ws.send(
        JSON.stringify({
          key,
          method: promote ? 'GET' : req.method,
          imageFlow: path.startsWith('api/images/') || undefined,
          path: promote ? '/api/remote-status' : '/' + path + query,
          grant,
          body: body.toString('base64'),
        }),
      );
    } finally {
      bufferedRequests -= length;
    }
  } catch {
    if (!res.destroyed) fail(res, 502, '中继连接中断');
  }
});
server.on('upgrade', (req, socket, head) => {
  const secret = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (req.url !== prefix + 'connect' || req.headers.origin || !secret || wsServer.clients.size >= 512)
    return socket.destroy();
  const id = createHash('sha256').update(secret).digest('hex').slice(0, 32);
  wsServer.handleUpgrade(req, socket, head, (ws) => {
    sockets.get(id)?.terminate();
    sockets.set(id, ws);
    ws.jobs = new Set();
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      if (sockets.get(id) === ws) sockets.delete(id);
      for (const key of ws.jobs) {
        const job = pending.get(key);
        if (job) fail(job.res, 503, '电脑已离线');
      }
    });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        const job = pending.get(msg.key);
        if (!job || job.ws !== ws) return;
        const { res, path } = job;
        if (res.destroyed || res.writableEnded) return;
        if (msg.abort) return res.destroy();
        if (msg.status) {
          const type = msg.type?.split(';')[0];
          const allowed =
            type === 'application/json' ||
            (path === 'api/events' && type === 'text/event-stream') ||
            (path.startsWith('api/images/') && ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type));
          if (
            !allowed ||
            !Number.isInteger(msg.status) ||
            msg.status < 200 ||
            msg.status > 599 ||
            res.headersSent
          )
            return ws.terminate();
          if (job.claim && msg.status === 202) {
            res.setHeader('Set-Cookie', job.pendingCookie + '=' + job.grant + '.' +
              sign('pending:' + id, job.grant) + cookieOptions + '300');
          } else if (job.promote && msg.status === 200) {
            res.setHeader('Set-Cookie', [
              job.cookieName + '=' + job.grant + '.' + sign(id, job.grant) + cookieOptions + '2592000',
              job.pendingCookie + '=' + cookieOptions + '0',
            ]);
          }
          job.timer.refresh();
          res.writeHead(msg.status, { 'Content-Type': type, 'X-Accel-Buffering': 'no' });
        }
        if (msg.data && res.headersSent) {
          job.timer.refresh();
          if (res.writableLength > 1024 * 1024) return res.destroy();
          res.write(Buffer.from(msg.data, 'base64'), msg.drain && path.startsWith('api/images/') ? () => {
            if (ws.readyState === 1 && !res.destroyed) ws.send(JSON.stringify({ imageDrain: msg.key }));
          } : undefined);
        }
        if (msg.end) res.end();
      } catch {
        ws.terminate();
      }
    });
  });
});
setInterval(() => {
  for (const ws of wsServer.clients) {
    if (!ws.alive) ws.terminate();
    else {
      ws.alive = false;
      ws.ping();
    }
  }
}, 30000).unref();
server.listen(Number(process.env.PORT || 18766), '127.0.0.1');

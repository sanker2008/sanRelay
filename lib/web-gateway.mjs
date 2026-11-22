import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { acceptsGzip, selectListener, setWebHeaders } from './access.mjs';

const [address, port, socketPath] = process.argv.slice(2);
const token = process.env.CODEX_LINK_GATEWAY_TOKEN;
if (!socketPath || !token || !process.connected) throw new Error('请使用 Codex Link 启动网页服务。');
const listener = selectListener(address);
const host = address + ':' + port;
const compress = promisify(gzip);
const assets = new Map(await Promise.all([
  ['/', 'web/index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'web/app.js', 'text/javascript; charset=utf-8'],
  ['/markdown-it.mjs', 'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'web/styles.css', 'text/css; charset=utf-8'],
  ['/codex-link.png', 'web/codex-link.png', 'image/png'],
].map(async ([url, file, type]) => {
  const data = await readFile(new URL('../' + file, import.meta.url));
  const etag = 'W/"' + createHash('sha256').update(data).digest('hex') + '"';
  return [url, { type, data, etag, gzip: type.startsWith('text/') ? await compress(data) : null }];
})));

function sendAsset(req, res, asset) {
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', asset.etag);
  if (asset.gzip) res.setHeader('Vary', 'Accept-Encoding');
  if (req.headers['if-none-match']?.split(/,\s*/).includes(asset.etag)) {
    res.writeHead(304).end();
    return;
  }
  const compressed = asset.gzip && acceptsGzip(req);
  const data = compressed ? asset.gzip : asset.data;
  if (compressed) res.setHeader('Content-Encoding', 'gzip');
  res.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': data.length }).end(data);
}

function error(res, status, message) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(JSON.stringify({ error: message }));
}

function endToEnd(headers) {
  const result = { ...headers };
  const announced = (headers.connection ?? '').split(',').map((value) => value.trim().toLowerCase());
  for (const name of ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate',
    'upgrade', 'te', 'trailer', 'transfer-encoding', ...announced]) delete result[name];
  return result;
}

const gateway = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
  setWebHeaders(res);
  if (!listener.accepts(req.socket.remoteAddress) || req.headers.host !== host) {
    return error(res, 403, '请通过服务启动时显示的局域网地址访问。');
  }
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return error(res, 400, '地址无效。');
  const asset = req.method === 'GET' && assets.get(new URL(req.url, 'http://' + host).pathname);
  if (asset) return sendAsset(req, res, asset);

  const headers = endToEnd(req.headers);
  delete headers['x-codex-link-control'];
  headers['x-codex-link-gateway'] = token;
  headers['x-codex-link-peer'] = req.socket.remoteAddress;
  const upstream = request({ socketPath, headers, path: req.url, method: req.method }, (reply) => {
    res.writeHead(reply.statusCode, endToEnd(reply.headers));
    reply.on('error', () => res.destroy());
    reply.pipe(res);
  });
  upstream.on('error', () => error(res, 502, '共享 Codex 后端暂时不可用。'));
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});

gateway.on('error', (failure) => {
  console.error('网页服务启动失败 ' + (failure.code ?? failure.name));
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
process.once('disconnect', () => {
  gateway.close();
  gateway.closeAllConnections();
});
gateway.listen(Number(port), address, () => process.send('listening'));

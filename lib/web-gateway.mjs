import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Access, acceptsGzip, selectListener, setWebHeaders } from './access.mjs';
import { desktopControl } from './desktop-control.mjs';
import { runtimeFile } from './service-control.mjs';
import { connectTunnel, remoteConfig } from './remote.mjs';
import { startDevice } from './device.mjs';

const [address, port, socketPath] = process.argv.slice(2);
const token = process.env.CODEX_LINK_GATEWAY_TOKEN;
if (!socketPath || !token || !process.connected) throw new Error('请使用 Codex Link 启动网页服务。');
const listener = selectListener(address);
const host = address + ':' + port;
const control = desktopControl(port, address);
const remote = await remoteConfig(port).catch(() => {
  console.error('远程配置读取失败；请检查远程入口配置文件。');
  return null;
});
let stopTunnel;
let stopDevice;
const compress = promisify(gzip);
const assets = new Map(await Promise.all([
  ['/', 'web/index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'web/app.js', 'text/javascript; charset=utf-8'],
  ['/chat-pane.mjs', 'web/chat-pane.mjs', 'text/javascript; charset=utf-8'],
  ['/theme.js', 'web/theme.js', 'text/javascript; charset=utf-8'],
  ['/message-markdown.mjs', 'web/message-markdown.mjs', 'text/javascript; charset=utf-8'],
  ['/markdown-it.mjs', 'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'web/styles.css', 'text/css; charset=utf-8'],
  ['/icons.svg', 'web/icons.svg', 'image/svg+xml'],
  ['/codex-link.png', 'web/codex-link.png', 'image/png'],
  ['/codex.png', 'web/codex.png', 'image/png'],
  ['/antigravity.png', 'web/antigravity.png', 'image/png'],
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
  const viaTunnel = remote && req.headers.host === remote.hostName &&
    req.socket.remoteAddress === address && req.headers['x-clink-ingress'] === remote.token;
  if (!listener.accepts(req.socket.remoteAddress) || (!viaTunnel && req.headers.host !== host)) {
    return error(res, 403, '请通过服务启动时显示的局域网地址访问。');
  }
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return error(res, 400, '地址无效。');
  const asset = req.method === 'GET' && assets.get(new URL(req.url, 'http://' + host).pathname);
  if (asset) return sendAsset(req, res, asset);
  if (req.url === '/api/desktop' || req.url.startsWith('/api/desktop/')) {
    const origin = viaTunnel ? 'https://' + remote.hostName : 'http://' + host;
    if (req.method === 'POST' && req.headers.origin !== origin) return error(res, 403, '请从配对页面操作。');
    try {
      const access = new Access(runtimeFile('pairing', port));
      if (!access.load() || !access.authenticate(req)) return error(res, 401, '请先输入电脑上的配对码。');
      const [status, data] = control(req.method, req.url);
      return res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    } catch { return error(res, 503, '电脑控制暂时不可用。'); }
  }

  const headers = endToEnd(req.headers);
  delete headers['x-codex-link-device-session'];
  delete headers['x-codex-link-device-expiry'];
  delete headers['x-clink-ingress'];
  if (viaTunnel) {
    if (req.method === 'POST' && req.headers.origin !== 'https://' + remote.hostName) {
      return error(res, 403, '请从远程配对页面发起操作。');
    }
    headers.host = host;
    if (req.method === 'POST') headers.origin = 'http://' + host;
  }
  delete headers['x-codex-link-control'];
  headers['x-codex-link-gateway'] = token;
  headers['x-codex-link-peer'] = req.socket.remoteAddress;
  const upstream = request({ socketPath, headers, path: req.url, method: req.method }, (reply) => {
    const responseHeaders = endToEnd(reply.headers);
    if (viaTunnel && responseHeaders['set-cookie']) {
      responseHeaders['set-cookie'] = responseHeaders['set-cookie'].map(cookie => cookie + '; Secure');
    }
    res.writeHead(reply.statusCode, responseHeaders);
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
  stopDevice?.();
  stopTunnel?.();
  gateway.close();
  gateway.closeAllConnections();
});
gateway.listen(Number(port), address, async () => {
  if (remote) stopTunnel = connectTunnel(remote, address, port);
  try {
    const readSettings = async file => {
      try { return JSON.parse(await readFile(new URL(file, import.meta.url),'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    };
    const settings = await readSettings('../.runtime/settings.json');
    const origin = settings.relayDisabled ? '' :
      settings.relayOrigin || (await readSettings('../distribution.json')).relayOrigin;
    if (!origin) { process.send('listening'); return; }
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin) throw Error('无效的公网入口');
    stopDevice = startDevice({port,host,socketPath,gatewayToken:token,origin:url.origin,control});
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('设备中继配置无效');
  }
  process.send('listening');
});

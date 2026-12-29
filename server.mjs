import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gzip } from 'node:zlib';
import { Access, acceptsGzip, selectListener, setWebHeaders } from './lib/access.mjs';
import { Codex, RpcError } from './lib/codex.mjs';
import { Antigravity } from './lib/antigravity.mjs';
import { CodexRouter, Conversations, HttpError, publicError, recentLimits } from './lib/conversations.mjs';
import { WslManager } from './lib/wsl.mjs';
import { Presence, computerDisplayName } from './lib/presence.mjs';
import { ImageStore, imageCount, imageRequestLimit } from './lib/images.mjs';
import { runtimeFile, serviceSocket, writeState } from './lib/service-control.mjs';
import { WebService } from './lib/web-service.mjs';

const { values: options } = parseArgs({
  options: {
    host: { type: 'string', default: 'auto' },
    port: { type: 'string', default: '8765' },
    workspace: { type: 'string', default: process.cwd() },
    codex: { type: 'string', default: process.env.CODEX_LINK_EXECUTABLE || process.env.CODEX_LAN_EXECUTABLE },
    'auto-codex': { type: 'boolean' },
    'agy-only': { type: 'boolean' },
  },
});
let listener = selectListener(options.host);
const port = Number(options.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口须为 1024 到 65535。');
const workspace = resolve(options.workspace);
if (!(await stat(workspace)).isDirectory()) throw new Error('工作目录须是一个文件夹。');

const compress = promisify(gzip);
const access = new Access(runtimeFile('pairing', port));
const initialPin = process.env.CODEX_LINK_INITIAL_PIN;
delete process.env.CODEX_LINK_INITIAL_PIN;
const codex = options['agy-only'] ? null : new Codex(options.codex ?? 'codex.exe', workspace, runtimeFile('desktop', port), () => access.refreshPin());
const imageStore = new ImageStore(fileURLToPath(new URL('./.runtime/images/', import.meta.url)));
const hostConversations = codex ? new Conversations(codex, workspace, imageStore) : null;
let conversations;
let antigravity;
const wslManager = new WslManager({
  stateFile: runtimeFile('wsl', port),
  onDisable: () => {
    conversations?.closeWsl();
    antigravity?.closeWsl();
  },
});
const wslProvider = () => wslManager.getActiveDistros();
conversations = new CodexRouter({ host: hostConversations, wslProvider, imageStore });
antigravity = new Antigravity(workspace, imageStore, { permitNetwork: permitAgyNetwork, wsl: wslProvider });
const controlToken = randomBytes(32).toString('hex');
const gatewayToken = randomBytes(32).toString('hex');
const web = new WebService(port, gatewayToken);
let presence;
let stopping = false;

async function permitAgyNetwork({ action } = {}) {
  let settings;
  try {
    settings = JSON.parse(await readFile(new URL('./.runtime/settings.json', import.meta.url), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
  }
  if (settings && typeof settings === 'object' && !Array.isArray(settings) &&
      (settings.agyNetworkMode === undefined || settings.agyNetworkMode === 'system')) return;
  // Proxy-only mode needs a verified egress policy before it can submit a turn.
  throw new HttpError(503,
    '电脑未能确认 Antigravity 仅通过代理联网，' + (action === 'permission' ? '授权未提交。' : '消息未发送。'),
    'agy_proxy_unavailable');
}

web.on('status', ({ address, ready }) => {
  if (!ready && presence) {
    presence.close();
    presence = undefined;
  }
  if (ready && !presence) {
    presence = new Presence(runtimeFile('connections', port), address);
    presence.start();
    console.log('sanRelay 已启动 http://' + address + ':' + port);
    access.printPin();
  }
});
const streams = new Set();
const changes = new Set();
let changeTimer;

function writeEvent(stream, name, value) {
  if (stream.expiry <= Date.now()) {
    stream.res.end();
    return;
  }
  if (stream.res.writableNeedDrain) {
    return false;
  }
  const data = 'event: ' + name + '\ndata: ' + JSON.stringify(value) + '\n\n';
  stream.res.write(data);
  return true;
}

function writeRun(stream) {
  if (stream.res.writableNeedDrain) {
    stream.needsRun = true;
    return;
  }
  const run = stream.id.startsWith('agy-') ? antigravity.run(stream.id.slice(4)) : conversations.run(stream.id);
  const previous = stream.run;
  if (!stream.incremental || !run || previous?.key !== run.key) {
    if (writeEvent(stream, 'run', run)) stream.run = run;
    return;
  }

  const { key, messages, ...fields } = run;
  const changed = Object.fromEntries(Object.entries(fields)
    .filter(([field, value]) => value !== previous[field])
    .map(([field, value]) => [field, value ?? null]));
  const known = new Map(previous.messages.map((message) => [message.id, message]));
  const updates = [];
  for (const message of messages) {
    const before = known.get(message.id);
    if (before === message) continue;
    if (before && message.text.startsWith(before.text)) {
      const { text, ...metadata } = message;
      updates.push({ ...metadata, append: text.slice(before.text.length) });
    } else {
      updates.push(message);
    }
  }
  if (!updates.length && !Object.keys(changed).length) return;
  if (writeEvent(stream, 'run-patch', { key, fields: changed, updates })) stream.run = run;
}

function changed(id) {
  changes.add(id);
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = undefined;
    for (const stream of streams) {
      if (changes.has(stream.id)) writeRun(stream);
    }
    changes.clear();
  }, 100);
}
conversations.on('changed', changed);
antigravity.on('changed', changed);
function historyChanged(id) {
  for (const stream of streams) {
    if (stream.id === id) stream.needsHistory = !writeEvent(stream, 'history', null);
  }
}
conversations.on('historyChanged', historyChanged);
antigravity.on('historyChanged', historyChanged);

const heartbeat = setInterval(() => {
  for (const stream of streams) writeEvent(stream, 'heartbeat', null);
}, 15_000);
heartbeat.unref();

const follow = setInterval(() => {
  for (const id of new Set([...streams].map((stream) => stream.id))) {
    if (id.startsWith('agy-')) void antigravity.follow(id.slice(4)).catch(() => {});
    else void conversations.follow(id).catch(() => {});
  }
}, 2_000);
follow.unref();

async function json(res, status, data, headers) {
  let output = Buffer.from(JSON.stringify(data));
  if (output.length >= 1024 && acceptsGzip(res.req)) {
    const compressed = await compress(output).catch(() => output);
    if (compressed.length < output.length) {
      output = compressed;
      res.setHeader('Content-Encoding', 'gzip');
    }
  }
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': output.length,
    Vary: 'Accept-Encoding', ...headers,
  });
  res.end(output);
}

async function body(req, limit = 64 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, '请求须使用 JSON。');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, '请求内容太长。');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, '请求内容无效。');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '请求内容无效。');
  return value;
}

function input(value, limit, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new HttpError(400, label + '须为 1 至 ' + limit + ' 个字符。');
  }
  return value.trim();
}

function messageInput({ text = '', images = [] }) {
  if (typeof text !== 'string' || text.length > 16_000) {
    throw new HttpError(400, '消息最多可输入 16000 个字符。');
  }
  if (!Array.isArray(images) || images.length > imageCount) throw new HttpError(400, '每条消息最多发送 3 张图片。');
  const attachments = images.map((url) => {
    const image = imageStore.store(url);
    if (!image) throw new HttpError(400, '请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
    return image;
  });
  if (!text.trim() && !attachments.length) throw new HttpError(400, '请输入消息或添加图片。');
  return [text.trim(), attachments];
}

const idPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const idRoute = new RegExp('^/api/threads/(' + idPattern + ')(?:/(permission|models|rename|archive|restore|send|stop|steer))?$');
const validId = new RegExp('^' + idPattern + '$');
const agyRoute = new RegExp('^/api/threads/agy-(' + idPattern + ')(?:/(models|send|stop|permission))?$');

async function handle(req, res) {
  setWebHeaders(res);
  if (req.method === 'POST' && req.url === '/_control' && req.headers['x-codex-link-control'] === controlToken) {
    const { action, address } = await body(req);
    if (action === 'stop') {
      web.stop();
    } else if (action === 'start') {
      let next;
      try { next = selectListener(address); }
      catch (error) { throw new HttpError(400, error.message); }
      if (web.enabled && listener.address !== next.address) throw new HttpError(409, '请先停止当前网页服务。');
      listener = next;
      web.start(listener.address);
    } else {
      throw new HttpError(400, '网页服务操作无效。');
    }
    res.writeHead(204).end();
    return;
  }
  if (req.headers['x-codex-link-gateway'] !== gatewayToken || !web.enabled) {
    throw new HttpError(403, '请通过 sanRelay 网页服务连接。');
  }
  const host = listener.address + ':' + port;
  const origin = 'http://' + host;
  if (!listener.accepts(req.headers['x-codex-link-peer']) || req.headers.host !== host) {
    throw new HttpError(403, '请通过服务启动时显示的局域网地址访问。');
  }
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, '地址无效。');
  if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, '此请求方式不可用。');
  if (req.method === 'POST' && req.headers.origin !== origin) {
    throw new HttpError(403, '请从配对页面发起操作。');
  }
  const url = new URL(req.url, origin);
  const path = url.pathname;
  if (path === '/api/pair' && req.method === 'POST') {
    const { pin } = await body(req);
    const result = access.pair(pin);
    return json(res, result.status, result.cookie ? { paired: true } : { error: result.error },
      result.cookie ? { 'Set-Cookie': result.cookie } : undefined);
  }
  const deviceSession = req.headers['x-codex-link-device-session'];
  const deviceExpiry = Number(req.headers['x-codex-link-device-expiry']);
  const session = typeof deviceSession === 'string' && /^[a-f0-9]{64}$/.test(deviceSession) &&
    Number.isSafeInteger(deviceExpiry) && deviceExpiry > Date.now()
    ? { token: deviceSession, expiry: deviceExpiry } : access.authenticate(req);
  if (!session) throw new HttpError(401, '请先输入电脑上的配对码。');

  if (req.method === 'GET' && path.startsWith('/api/images/')) {
    const name = path.slice('/api/images/'.length);
    const image = await (url.searchParams.get('thumbnail') === '1' ? imageStore.thumbnail(name) : imageStore.read(name));
    if (!image) throw new HttpError(404, '图片不存在。');
    res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.bytes.length });
    res.end(image.bytes);
    return;
  }

  if (path === '/api/presence' && req.method === 'POST') {
    const { viewId, sequence, online } = await body(req);
    if (typeof viewId !== 'string' || !/^[0-9a-f]{24}$/.test(viewId) ||
        !Number.isSafeInteger(sequence) || sequence < 1 || typeof online !== 'boolean') {
      throw new HttpError(400, '连接状态无效。');
    }
    presence?.touch(session.token, viewId, sequence, online);
    return json(res, 200, online ? { ok: true, computerName: await computerDisplayName() } : { ok: true });
  }

  if (path === '/api/events' && req.method === 'GET') {
    const id = url.searchParams.get('id');
    const agy = id?.startsWith('agy-');
    if (!validId.test(agy ? id.slice(4) : id ?? '')) throw new HttpError(400, '会话 ID 无效。');
    if (streams.size >= 24) throw new HttpError(503, '实时连接过多，请关闭多余的页面。');
    const stream = { id, res, expiry: session.expiry, incremental: url.searchParams.get('incremental') === '1' };
    streams.add(stream);
    res.on('close', () => {
      streams.delete(stream);
      if (!agy && ![...streams].some((other) => other.id === id)) void conversations.release(id).catch(() => {});
    });
    res.on('drain', () => {
      if (stream.needsHistory) stream.needsHistory = !writeEvent(stream, 'history', null);
      if (stream.needsRun) {
        stream.needsRun = false;
        writeRun(stream);
      }
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n\n');
    writeRun(stream);
    if (!agy) void conversations.follow(id).catch(() => {});
    return;
  }
  if (path === '/api/projects/wsl') {
    if (req.method === 'GET') return json(res, 200, await wslManager.status());
    if (req.method === 'POST') {
      const { enabled } = await body(req);
      if (typeof enabled !== 'boolean') throw new HttpError(400, '请求内容无效。');
      const status = await wslManager.setEnabled(enabled);
      return json(res, status.waking ? 202 : 200, status);
    }
    throw new HttpError(405, '此请求方式不可用。');
  }
  if (path === '/api/projects/antigravity' && req.method === 'GET') {
    const [projects, desktop, wsl] = await Promise.all([
      antigravity.projects(), antigravity.desktopStatus(), antigravity.wslDistros(),
    ]);
    return json(res, 200, { projects, desktop, wsl });
  }
  if (path === '/api/threads/antigravity') {
    if (req.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? 20);
      if (!recentLimits.includes(limit)) throw new HttpError(400, '请选择受支持的会话数量。');
      const source = url.searchParams.get('source');
      if (source !== null && !['desktop', 'cli'].includes(source)) throw new HttpError(400, '请选择桌面或 CLI。');
      return json(res, 200, await antigravity.list(limit, source, url.searchParams.get('cursor')));
    }
    const { cwd, projectId, firstMessage, model, permissionMode } = await body(req);
    return json(res, 201, { thread: await antigravity.create(
      cwd == null ? undefined : input(cwd, 4096, '工作目录'),
      projectId == null ? undefined : input(projectId, 256, '项目'), firstMessage, model, permissionMode) });
  }
  const agyMatch = agyRoute.exec(path);
  if (agyMatch) {
    const [, id, action] = agyMatch;
    if (action === 'models' && req.method === 'GET') return json(res, 200, await antigravity.models(id));
    if (!action && req.method === 'GET') {
      const result = await antigravity.read(id, url.searchParams.get('cursor'), url.searchParams.get('latest') === '1');
      if (url.searchParams.get('stream') === '1') delete result.run;
      return json(res, 200, result);
    }
    if (!action || action === 'models' || req.method !== 'POST') throw new HttpError(405, '此请求方式不可用。');
    const payload = await body(req, action === 'send' ? imageRequestLimit : undefined);
    if (action === 'send') return json(res, 202, await antigravity.send(
      id, ...messageInput(payload), payload.model, payload.turnId, payload.reasoningEffort));
    if (action === 'stop') antigravity.interrupt(id, payload.expectedRunKey, payload.turnId);
    if (action === 'permission') {
      await permitAgyNetwork({ action });
      antigravity.decide(id, payload.key, payload.optionId);
    }
    return json(res, 200, { ok: true });
  }
  if (options['agy-only'] && !(await conversations.hasAny())) throw new HttpError(503, '电脑上未配置 Codex。', 'codex_unavailable');
  if (path === '/api/threads' && req.method === 'GET') {
    const archived = url.searchParams.get('archived') === '1';
    const requested = Number(url.searchParams.get('limit') ?? 20);
    if (!archived && !recentLimits.includes(requested)) throw new HttpError(400, '请选择受支持的会话数量。');
    const cursor = archived ? null : url.searchParams.get('cursor');
    if (cursor && cursor.length > 4096) throw new HttpError(400, '会话列表位置无效。');
    return json(res, 200, await conversations.list(archived, archived ? 20 : requested, cursor));
  }
  if (path === '/api/projects' && req.method === 'GET') {
    const [projects, wsl] = await Promise.all([conversations.projects(), conversations.wslDistros()]);
    return json(res, 200, { projects, wsl });
  }
  if (path === '/api/threads' && req.method === 'POST') {
    const { cwd, projectId, fileAccess } = await body(req);
    const directory = cwd == null ? undefined : input(cwd, 4096, '工作目录');
    const project = projectId == null ? undefined : input(projectId, 256, '项目');
    return json(res, 201, { thread: await conversations.create(directory, project, fileAccess) });
  }
  const match = idRoute.exec(path);
  if (!match) throw new HttpError(404, '页面不存在。');
  const [, id, action] = match;
  if (action === 'models' && req.method === 'GET') return json(res, 200, await conversations.models(id));
  if (!action && req.method === 'GET') {
    const cursor = url.searchParams.get('cursor');
    if (cursor && cursor.length > 4096) throw new HttpError(400, '记录位置无效。');
    const result = await conversations.read(id, cursor, !cursor && url.searchParams.get('latest') === '1');
    if (url.searchParams.get('stream') === '1') delete result.run;
    return json(res, 200, result);
  }
  if (!action || action === 'models' || req.method !== 'POST') throw new HttpError(405, '此请求方式不可用。');

  const payload = await body(req, action === 'send' || action === 'steer' ? imageRequestLimit : undefined);
  if (action === 'permission') conversations.decide(id, payload.key, payload.optionId);
  if (action === 'rename') await conversations.rename(id, input(payload.name, 160, '标题'));
  if (action === 'archive') await conversations.archive(id, true);
  if (action === 'restore') await conversations.archive(id, false);
  if (action === 'stop') await conversations.interrupt(id, payload.expectedRunKey, payload.turnId);
  if (action === 'steer') {
    if (typeof payload.turnId !== 'string' || !validId.test(payload.turnId)) {
      throw new HttpError(400, '当前轮次无效，请刷新会话。');
    }
    await conversations.steer(id, payload.turnId, ...messageInput(payload));
  }
  if (action === 'send') {
    const model = payload.model == null ? undefined : input(payload.model, 256, '模型');
    const effort = payload.reasoningEffort == null ? undefined : input(payload.reasoningEffort, 128, '推理等级');
    return json(res, 202, await conversations.send(id, ...messageInput(payload), model, payload.fileAccess, effort));
  }
  return json(res, 200, { ok: true });
}

const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
  handle(req, res).catch((error) => {
    if (error instanceof RpcError) console.error('Codex 请求失败 ' + error.method);
    else if (!(error instanceof HttpError)) console.error('请求失败 ' + error.name);
    if (res.headersSent) return res.end();
    const report = publicError(error);
    void json(res, report.status, { error: report.message, code: report.code }).catch(() => res.destroy());
  });
});

server.on('error', (error) => {
  console.error('共享服务启动失败 ' + (error.code ?? error.name));
  codex?.close();
  process.exitCode = 1;
});
server.listen(serviceSocket(port), async () => {
  try {
    access.start(initialPin);
    if (codex) {
      try { await codex.connect(); }
      catch { console.error('Codex 连接失败。网页仍可使用 Antigravity，打开 Codex 会话时将重试。'); }
    }
    if (stopping) return;
    writeState(runtimeFile('service', port), {
      token: controlToken, workspace, codexOverride: options['auto-codex'] ? undefined : options.codex,
    });
    web.start(listener.address);
  } catch (error) {
    console.error('Codex App Server 启动失败 ' + (error.code ?? error.name));
    stop();
    process.exitCode = 1;
  }
});

function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  clearInterval(follow);
  clearTimeout(changeTimer);
  web.close();
  for (const { res } of streams) res.end();
  antigravity.close();
  conversations.close();
  codex?.close();
  server.close();
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);

import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const outsideProjectId = 'outside-of-project';
const sidecarId = 'codex-link-desktop';
const configDir = join(homedir(), '.gemini', 'config');
const folder = join(configDir, 'sidecars', sidecarId);
const state = join(folder, 'connection.json');
const protocol = 5;
const self = fileURLToPath(import.meta.url);
const hookName = 'codex-link-phone-input';
const activate = '请在 Antigravity 桌面端的 Automations 中启用或重新启动「Codex Link 桌面会话」，然后重试。';
const bridgeError = (message, status = 503) => Object.assign(new Error(message), { status });

export async function desktopProject(config = join(configDir, 'config.json')) {
  let settings;
  try { settings = JSON.parse(await readFile(config, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
  const binding = settings?.sidecars?.[sidecarId];
  if (binding?.enabled === true && uuid.test(binding.projectId)) return binding.projectId;
}

async function put(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, data, { mode: 0o600 });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

async function readHooks(directory) {
  const file = join(dirname(dirname(directory)), 'hooks.json');
  let contents;
  try { contents = await readFile(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const hooks = contents === undefined ? {} : JSON.parse(contents.replace(/^\uFEFF/, ''));
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error('Antigravity 的 hooks.json 格式无效。');
  return { file, hooks };
}

export async function installDesktopBridge() {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const module = join(folder, 'bridge.mjs');
  const manifest = JSON.stringify({
    command: process.execPath, args: [module, '--serve'], restart_policy: 'always',
    display_name: 'Codex Link 桌面会话', description: '让已配对的手机在本机 Antigravity 项目里创建会话。',
  }, null, 2);
  let bridgeUpdated = false;
  for (const [file, content] of [[module, await readFile(self, 'utf8')], [join(folder, 'sidecar.json'), manifest]]) {
    let old;
    try { old = await readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (old !== content) {
      await put(file, content);
      if (file === module) bridgeUpdated = true;
    }
  }
  const { file, hooks } = await readHooks(folder);
  if (Object.hasOwn(hooks, hookName)) {
    delete hooks[hookName];
    await put(file, JSON.stringify(hooks, null, 2) + '\n');
  }
  if (bridgeUpdated) {
    const connection = await bridgeConnection(state).catch(() => undefined);
    if (connection) await bridgeRequest(connection, 'shutdown', {}, 1500).catch(() => {});
  }
}

export function antigravityExecutable() {
  const candidates = [
    process.env.CODEX_LINK_ANTIGRAVITY_EXE,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe') : '',
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Antigravity', 'Antigravity.exe') : '',
  ].filter(Boolean);
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

function probeSocket(socketPath, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection(socketPath);
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export async function desktopBridgeStatus(connectionFile = state, config = join(configDir, 'config.json')) {
  const [boundProjectId, connection] = await Promise.all([
    desktopProject(config).catch(() => undefined),
    bridgeConnection(connectionFile).catch(() => undefined),
  ]);
  const valid = Boolean(connection && connection.protocol >= 3 &&
    typeof connection.socketPath === 'string' && /^[a-f0-9]{64}$/.test(connection.key ?? ''));
  const connected = valid ? await probeSocket(connection.socketPath) : false;
  return {
    boundProjectId: boundProjectId ?? null,
    connected,
    multiProject: Boolean(connected && connection.multiProject),
  };
}

export async function desktopSession(action, id, title, model) {
  if (action !== 'create' && action !== 'message') throw bridgeError('不支持的桌面会话操作。', 400);
  const connection = await bridgeConnection(state);
  const compatible = connection?.protocol >= protocol || connection?.protocol === 4 ||
    (connection?.protocol === 3 && !model);
  if (!compatible) {
    await installDesktopBridge();
    throw bridgeError(activate);
  }
  const { status, data } = await bridgeRequest(connection, action, { id, title, model }, 25_000);
  if (status === 409) {
    if (connection.protocol < protocol) {
      await installDesktopBridge();
      throw bridgeError('当前桌面组件仅支持已绑定项目，请在 Antigravity 的 Automations 中重新启动「Codex Link 桌面会话」以支持全部桌面项目。', 409);
    }
    throw bridgeError('桌面项目绑定已变化或项目不可用，请重新启动「Codex Link 桌面会话」。', 409);
  }
  if (status === 429) throw bridgeError('上一条手机消息尚未送达，请稍后重试。', 429);
  if (status === 424) throw bridgeError('桌面会话组件仍是旧版本进程，请在 Antigravity 的 Automations 中重启一次「Codex Link 桌面会话」。', 502);
  if (status !== 200) throw bridgeError('Antigravity 桌面端未能完成项目会话操作。', 502);
  if (uuid.test(data)) return data;
  throw bridgeError('Antigravity 桌面组件返回了无效结果。', 502);
}

async function bridgeConnection(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function bridgeRequest({ socketPath, key }, action, body, timeout) {
  if (typeof socketPath !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw bridgeError(activate);
  return new Promise((resolve, reject) => {
    const call = request({ socketPath, path: '/' + action, method: 'POST', headers: { 'X-Codex-Link-Key': key } }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    call.on('error', () => reject(bridgeError(activate)));
    call.setTimeout(timeout, () => call.destroy());
    call.end(JSON.stringify(body));
  });
}

async function callAgentApi(...args) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const { stdout } = await promisify(execFile)(exe || 'agentapi', exe ? ['agentapi', ...args] : args,
    { windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024 });
  return stdout.trim();
}

async function callConversationService({ projectId, title, model }) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !token) return null;
  const text = typeof title === 'string' ? title.trim() : '';
  const response = await fetch('http://' + address + '/product.v1.ConversationService/CreateConversation', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': token,
    },
    body: JSON.stringify({
      ...(projectId ? { projectId } : {}),
      ...(model ? { model } : {}),
      ...(text ? { title: text.slice(0, 80), prompt: [{ text }] } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) return null;
  const data = await response.json();
  const id = data?.conversation?.id;
  return uuid.test(id) ? id : null;
}

async function hasDesktopProject(projectsDir, id) {
  try {
    const project = JSON.parse(await readFile(join(projectsDir, id + '.json'), 'utf8'));
    return Boolean(project?.id === id && typeof project.name === 'string' && project.name.trim() && !project.sidecar);
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}

export const phonePrefix = 'Codex Link 配对手机发来的用户消息：\n';
export const phoneImageHeader = '[Codex Link 手机附图 — 请用 read_file 查看以下本地图片]';

export async function takePhoneInput(input, connectionFile = state) {
  if (input?.hookEventName !== 'PreInvocation' || input.invocationNum !== 0 || !uuid.test(input.conversationId)) return {};
  try {
    const connection = await bridgeConnection(connectionFile);
    if (!connection || connection.protocol < 4) return {};
    const { status, data } = await bridgeRequest(connection, 'user-input', { id: input.conversationId }, 1500);
    if (status === 200 && data) return { injectSteps: [{ userMessage: data }] };
  } catch {} // This hook must let ordinary Antigravity conversations continue when Codex Link is offline.
  return {};
}

export async function serveDesktopBridge(directory = folder, agentApi = callAgentApi,
    createConversation = agentApi === callAgentApi ? callConversationService : null) {
  const rootConfigDir = dirname(dirname(directory));
  const config = join(rootConfigDir, 'config.json');
  const projectsDir = join(rootConfigDir, 'projects');
  const project = await desktopProject(config);
  if (!project) throw new Error('请在 Antigravity 桌面端为此组件绑定项目。');
  const multiProject = Boolean(createConversation &&
    (createConversation !== callConversationService ||
      (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN)));
  const key = randomBytes(32).toString('hex');
  const name = 'codex-link-agy-' + randomUUID();
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name + '.sock');
  const pending = new Map();
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.method !== 'POST' || req.headers['x-codex-link-key'] !== key) return res.writeHead(403).end();
    if (req.url === '/shutdown') {
      res.writeHead(204).end(() => {
        server.close();
        process.exit(0);
      });
      return;
    }
    const create = req.url === '/create';
    const claim = req.url === '/user-input';
    if (!create && !claim && req.url !== '/message') return res.writeHead(404).end();
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 100_000) return res.writeHead(413).end();
      }
      const { id, title, model } = JSON.parse(body);
      if (!uuid.test(id) && !(create && id === outsideProjectId)) return res.writeHead(400).end();
      if (claim) {
        const entry = pending.get(id);
        if (!entry || entry.claimed) return res.writeHead(204).end();
        entry.claimed = true;
        res.end(entry.text, () => entry.taken.resolve(true));
        return;
      }
      const text = typeof title === 'string' ? title.trim() : '';
      if (text.length > 20_000 || (!create && !text)) return res.writeHead(400).end();
      if (await desktopProject(config) !== project) return res.writeHead(409).end();
      if (create) {
        if (model != null && !['flash_lite', 'flash', 'pro'].includes(model)) return res.writeHead(400).end();
        const ungrouped = id === outsideProjectId;
        if (ungrouped && !multiProject) return res.writeHead(409).end();
        if (!ungrouped && id !== project && (!multiProject || !(await hasDesktopProject(projectsDir, id)))) {
          return res.writeHead(409).end();
        }
        if (createConversation) {
          const createdId = await createConversation({
            projectId: ungrouped ? undefined : id,
            title: text,
            model,
          }).catch(() => null);
          if (uuid.test(createdId)) return res.end(createdId);
          if (ungrouped || id !== project) return res.writeHead(502).end();
        }
        if (!text) return res.writeHead(400).end();
        const output = await agentApi('new-conversation', ...(model ? ['--model=' + model] : []), '--title=' + text.slice(0, 80), '--', text);
        const ids = [...new Set(output.match(/\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/g))];
        if (ids.length !== 1) return res.writeHead(502).end();
        return res.end(ids[0]);
      }
      await agentApi('send-message', '--as-user', ...(model ? ['--model=' + model] : []), '--', id, text);
      return res.end(id);
    } catch (error) {
      console.error('codex-link-desktop request failed:', error?.message ?? error);
      res.writeHead(502).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  try { await put(join(directory, 'connection.json'), JSON.stringify({ protocol, pid: process.pid, socketPath, key, multiProject })); }
  catch (error) { server.close(); throw error; }
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--install') await installDesktopBridge();
  if (process.argv[2] === '--serve') await serveDesktopBridge();
  if (process.argv[2] === '--phone-input') {
    try {
      let payload = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) payload += chunk;
      process.stdout.write(JSON.stringify(await takePhoneInput(JSON.parse(payload))));
    } catch { process.stdout.write('{}'); }
  }
}

import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, request } from 'node:http';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sidecarId = 'codex-link-desktop';
const configDir = join(homedir(), '.gemini', 'config');
const folder = join(configDir, 'sidecars', sidecarId);
const state = join(folder, 'connection.json');
const protocol = 3;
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

function phoneHook(module) {
  return { PreInvocation: [{
    type: 'command', command: `"${process.execPath}" "${module}" --phone-input`, timeout: 5,
  }] };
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
  for (const [file, content] of [[module, await readFile(self, 'utf8')], [join(folder, 'sidecar.json'), manifest]]) {
    let old;
    try { old = await readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (old !== content) await put(file, content);
  }
  const { file, hooks } = await readHooks(folder);
  const previous = hooks[hookName];
  const hook = { ...phoneHook(module), ...(previous?.enabled === false ? { enabled: false } : {}) };
  if (JSON.stringify(previous) !== JSON.stringify(hook)) {
    hooks[hookName] = hook;
    await put(file, JSON.stringify(hooks, null, 2) + '\n');
  }
}

export async function desktopSession(action, id, title) {
  if (action !== 'create' && action !== 'message') throw bridgeError('不支持的桌面会话操作。', 400);
  const connection = await bridgeConnection(state);
  if (connection?.protocol !== protocol) {
    await installDesktopBridge();
    throw bridgeError(activate);
  }
  const { status, data } = await bridgeRequest(connection, action, { id, title }, 25_000);
  if (status === 409) throw bridgeError('桌面项目绑定已变化，请重新启动「Codex Link 桌面会话」。', 409);
  if (status === 429) throw bridgeError('上一条手机消息尚未送达，请稍后重试。', 429);
  if (status === 424) throw bridgeError('桌面端未接收手机消息。请检查 Antigravity 是否已启用 Codex Link 手机消息 Hook。', 502);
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

export const phonePrefix = 'Codex Link 配对手机发来的用户消息：\n';

export async function takePhoneInput(input, connectionFile = state) {
  if (input?.hookEventName !== 'PreInvocation' || input.invocationNum !== 0 || !uuid.test(input.conversationId)) return {};
  try {
    const connection = await bridgeConnection(connectionFile);
    if (connection?.protocol !== protocol) return {};
    const { status, data } = await bridgeRequest(connection, 'user-input', { id: input.conversationId }, 1500);
    if (status === 200 && data) return { injectSteps: [{ userMessage: data }] };
  } catch {} // This hook must let ordinary Antigravity conversations continue when Codex Link is offline.
  return {};
}

export async function serveDesktopBridge(directory = folder, agentApi = callAgentApi) {
  const config = join(dirname(dirname(directory)), 'config.json');
  const project = await desktopProject(config);
  if (!project) throw new Error('请在 Antigravity 桌面端为此组件绑定项目。');
  const key = randomBytes(32).toString('hex');
  const name = 'codex-link-agy-' + randomUUID();
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name + '.sock');
  const pending = new Map();
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.method !== 'POST' || req.headers['x-codex-link-key'] !== key) return res.writeHead(403).end();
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
      const { id, title } = JSON.parse(body);
      if (!uuid.test(id)) return res.writeHead(400).end();
      if (claim) {
        const entry = pending.get(id);
        if (!entry || entry.claimed) return res.writeHead(204).end();
        entry.claimed = true;
        res.end(entry.text, () => entry.taken.resolve(true));
        return;
      }
      if (typeof title !== 'string' || !title.trim() || title.length > 16_000) return res.writeHead(400).end();
      if (await desktopProject(config) !== project) return res.writeHead(409).end();
      if (create) {
        if (id !== project) return res.writeHead(409).end();
        const output = await agentApi('new-conversation', '--title=' + title.slice(0, 80), '--', title);
        const ids = [...new Set(output.match(/\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/g))];
        if (ids.length !== 1) return res.writeHead(502).end();
        return res.end(ids[0]);
      }
      const { hooks } = await readHooks(directory);
      if (!hooks[hookName] || hooks[hookName].enabled === false) return res.writeHead(424).end();
      if (pending.has(id)) return res.writeHead(429).end();
      const taken = Promise.withResolvers();
      pending.set(id, { text: title, taken, claimed: false });
      const deadline = new AbortController();
      try {
        const timeout = delay(16_000, false, { signal: deadline.signal }).catch(() => false);
        const [accepted] = await Promise.all([
          Promise.race([taken.promise, timeout]),
          agentApi('send-message', '--title=配对手机', id, '请处理本轮从配对手机发来的用户消息。'),
        ]);
        if (!accepted) return res.writeHead(424).end();
        return res.end(id);
      } finally {
        deadline.abort();
        pending.delete(id);
      }
    } catch { res.writeHead(502).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  try { await put(join(directory, 'connection.json'), JSON.stringify({ protocol, socketPath, key })); }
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

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyAcp } from './agy-acp.mjs';
import { desktopBridgeStatus, desktopProject, desktopSession, outsideProjectId, phoneImageHeader } from './agy-desktop.mjs';
import { desktopActivity, desktopHistory, desktopSummary, localCatalog } from './agy-history.mjs';
import { HttpError } from './conversations.mjs';
import { prepareMessageContent } from './images.mjs';
import { discoverWslDistros, hostToWslPath, isPosixAbsolute, wslToHostPath } from './wsl.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const running = (entry) => entry?.run?.status === 'inProgress';
const now = () => Math.floor(Date.now() / 1000);
const desktopProfile = 'antigravity';
const cliProfile = 'antigravity-cli';
const profiles = [desktopProfile, cliProfile, 'antigravity-ide'];

function sameImages(left = [], right = []) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function formatDesktopPrompt(text, images, imageStore) {
  if (!images?.length) return text;
  const lines = images.map((image) => {
    const path = image.path ?? imageStore?.filePath?.(image.src);
    if (!path) throw new HttpError(400, '无法保存所选图片，请重试。');
    return '- ' + path;
  });
  const block = [phoneImageHeader, ...lines].join('\n');
  return text ? text + '\n\n' + block : block;
}

function directory(value, fallback, wslDistro = null) {
  if (!value) return fallback;
  if (wslDistro) {
    if (value.startsWith('file:')) {
      try {
        const uri = new URL(value);
        const host = uri.hostname.toLowerCase();
        if (!host || host === 'localhost') {
          const decoded = decodeURIComponent(uri.pathname);
          return isPosixAbsolute(decoded) ? (posix.normalize(decoded).replace(/\/+$/, '') || '/') : decoded;
        }
      } catch { return value; }
    }
    const wslPath = hostToWslPath(value, wslDistro);
    return wslPath ?? value;
  }
  if (process.platform === 'win32' && /^file:\/\/[a-z]:\//i.test(value)) value = value.replace('file://', 'file:///');
  if (value.startsWith('file:')) {
    try { value = fileURLToPath(value); } catch {
      if (process.platform !== 'win32') return value;
      try {
        const uri = new URL(value);
        const host = uri.hostname.toLowerCase();
        if (host === 'wsl.localhost' || host === 'wsl$') {
          return '\\\\' + uri.hostname + decodeURIComponent(uri.pathname).replaceAll('/', '\\');
        }
        if (host && host !== 'localhost') return value;
        const path = decodeURIComponent(uri.pathname);
        if (!/^\/[a-z]:[\\/]/i.test(path)) return value;
        value = path.slice(1);
      } catch { return value; }
    }
  }
  if (process.platform === 'win32' && /^\/[a-z]%3a\//i.test(value)) {
    try { value = fileURLToPath(new URL('file://' + value)); } catch { return value; }
  }
  if (process.platform === 'win32' && /^\/[a-z]:\//i.test(value)) value = value.slice(1);
  return normalize(value);
}

function installedClients(workspace) {
  return [cliProfile, 'antigravity-ide'].map(profile => new AgyAcp(workspace, profile));
}

function localDirectories(workspaces, fallback, wslDistro = null) {
  if (!workspaces) return fallback ? [fallback] : [];
  try {
    const uris = JSON.parse(workspaces);
    const dirs = (Array.isArray(uris) ? uris : [])
      .filter(uri => typeof uri === 'string' && uri.startsWith('file:'))
      .map(uri => directory(uri, undefined, wslDistro))
      .filter(Boolean);
    return dirs.length ? [...new Set(dirs)] : (fallback ? [fallback] : []);
  } catch { return fallback ? [fallback] : []; }
}

function selectOptions(config) {
  return (config?.options ?? []).flatMap(option => option.options ?? [option])
    .filter(option => typeof option.value === 'string');
}

async function newCliSession(client, cwd, mode) {
  const session = await client.call('session/new', { cwd, mcpServers: [] });
  const config = session.configOptions?.find(option => option.category === 'mode' && option.type === 'select');
  if (mode && config && selectOptions(config).some(option => option.value === mode)) {
    if (config.currentValue !== mode) {
      await client.call('session/set_config_option', { sessionId: session.sessionId, configId: config.id, value: mode });
    }
  } else if (mode && session.modes?.currentModeId !== mode) {
    if (session.modes?.availableModes && !session.modes.availableModes.some(option => option.id === mode)) {
      throw new HttpError(400, '当前 Antigravity CLI 不支持所选权限模式。');
    }
    await client.call('session/set_mode', { sessionId: session.sessionId, modeId: mode });
  }
  return session;
}

function sessionModels(session, previous) {
  const config = session?.configOptions?.find(option => option.category === 'model' && option.type === 'select');
  if (config) {
    const thought = session.configOptions.find(option => option.category === 'thought_level' && option.type === 'select');
    const currentLevels = selectOptions(thought).map(option => option.value);
    // ACP sends level options for the active model. Its legacy model list also identifies
    // concrete model/level pairs, and is omitted from later configuration updates.
    const variants = session.models?.availableModels?.map(option => option.modelId) ?? previous?.variants ?? [];
    const options = selectOptions(config);
    const levelsByModel = new Map(options.map(option => [option.value, new Set()]));
    const modelIds = [...levelsByModel.keys()].sort((left, right) => right.length - left.length);
    for (const variant of variants) {
      if (typeof variant !== 'string' || levelsByModel.has(variant)) continue;
      // A base ID can itself start with another base ID, e.g. orchestrator and orchestrator-neon.
      const base = modelIds.find(id => variant.startsWith(id + '-'));
      if (base && variant.length > base.length + 1) levelsByModel.get(base).add(variant.slice(base.length + 1));
    }
    const models = options.map(({ value, name }) => ({
      id: value, name: name || value, defaultReasoningEffort: null,
      supportedReasoningEfforts: value === config.currentValue ? currentLevels : [...levelsByModel.get(value)],
    }));
    return { configId: config.id, current: config.currentValue, models, variants,
      effortConfigId: thought?.id, currentReasoningEffort: thought?.currentValue ?? null };
  }
  return { current: session?.models?.currentModelId, currentReasoningEffort: null,
    models: (session?.models?.availableModels ?? []).map(option => ({
      id: option.modelId, name: option.name || option.modelId, supportedReasoningEfforts: [], defaultReasoningEffort: null,
    })) };
}

function unreadableHistory() {
  return new HttpError(409, '这条 Antigravity 会话的历史无法从本机日志读取。请在电脑上的 Antigravity 中查看。', 'agy_history_unavailable');
}

function threadSource(profile) {
  if (profile === desktopProfile) return 'desktop';
  if (profile === 'antigravity-ide') return 'ide';
  return 'cli';
}

function thread(info, entry, active = false) {
  const modelState = entry?.loaded && entry.modelState;
  return { ...info, id: 'agy-' + info.id, status: active || running(entry) ? 'active' : 'idle',
    ...(entry?.info.projectId && { projectId: entry.info.projectId }),
    ...(modelState?.current ? { model: modelState.current, reasoningEffort: modelState.currentReasoningEffort } : {}) };
}

export class Antigravity extends EventEmitter {
  #clients;
  #workspace;
  #images;
  #catalog = new Map();
  #profileCatalogs = new Map();
  #listing;
  #entries = new Map();
  #creating = 0;
  #projectsDir;
  #desktopSession;
  #desktopProject;
  #bridgeStatus;
  #desktopDir;
  #permitNetwork;
  #wslProvider;
  #profileDirs = new Map();
  #profileMeta = new Map();
  #wslDistros = [];

  constructor(workspace, images, {
    clients = installedClients(workspace),
    projectsDir = join(homedir(), '.gemini', 'config', 'projects'),
    desktop = desktopSession,
    desktopDir = join(homedir(), '.gemini', 'antigravity'),
    boundProject = desktopProject,
    bridgeStatus = desktopBridgeStatus,
    permitNetwork = async () => {},
    wsl,
  } = {}) {
    super();
    this.#workspace = workspace;
    this.#images = images;
    this.#projectsDir = projectsDir;
    this.#desktopSession = desktop;
    this.#desktopProject = boundProject;
    this.#bridgeStatus = bridgeStatus;
    this.#desktopDir = desktopDir;
    this.#permitNetwork = permitNetwork;
    const defaultWsl = arguments[2]?.desktopDir ? [] : discoverWslDistros;
    const configuredWsl = wsl ?? defaultWsl;
    this.#wslProvider = typeof configuredWsl === 'function' ? configuredWsl : async () => configuredWsl;
    this.#clients = new Map((Array.isArray(clients) ? clients : [clients]).map(client => [client.profile ?? cliProfile, client]));
    for (const client of this.#clients.values()) this.#listen(client);
  }

  async desktopStatus() {
    const [boundProjectId, status] = await Promise.all([
      this.#desktopProject().catch(() => undefined),
      this.#bridgeStatus().catch(() => null),
    ]);
    return {
      boundProjectId: uuid.test(boundProjectId) ? boundProjectId : null,
      connected: Boolean(status?.connected),
      multiProject: Boolean(status?.multiProject),
    };
  }

  async projects() {
    const boundId = await this.#desktopProject().catch(() => undefined);
    let files;
    try { files = await readdir(this.#projectsDir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const results = [];
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const id = file.name.slice(0, -5);
      if (!uuid.test(id)) continue;
      let project;
      try { project = JSON.parse(await readFile(join(this.#projectsDir, file.name), 'utf8')); }
      catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') continue; throw error; }
      if (project?.id !== id || typeof project.name !== 'string' || !project.name.trim() || project.sidecar) continue;
      const resources = project.projectResources?.resources;
      const roots = new Set();
      for (const resource of Array.isArray(resources) ? resources : []) {
        const uri = resource?.gitFolder?.folderUri ?? resource?.folderUri;
        if (typeof uri !== 'string' || !uri.startsWith('file:')) continue;
        const path = directory(uri);
        if (isAbsolute(path)) roots.add(path);
      }
      results.push({
        id,
        name: project.name.trim(),
        roots: [...roots],
        bound: id === boundId,
        updatedAt: Date.parse(project.updatedAt ?? '') || 0,
      });
    }
    results.sort((left, right) =>
      Number(right.bound) - Number(left.bound) ||
      right.updatedAt - left.updatedAt ||
      left.name.localeCompare(right.name, 'zh-CN'));
    return results.map(({ updatedAt: _, ...project }) => project);
  }

  #listen(client) {
    client.on('update', (params) => {
      if (this.#entries.get(params?.sessionId)?.client === client) this.#update(params);
    });
    client.on('permission', (params, reply) => {
      if (this.#entries.get(params?.sessionId)?.client === client) this.#permission(params, reply);
      else reply({ outcome: 'cancelled' });
    });
    client.on('disconnect', (error) => {
      for (const [id, entry] of this.#entries) {
        if (entry.client !== client || entry.info.desktop) continue;
        entry.loaded = false;
        if (running(entry)) this.#finish(id, entry, 'failed', error.message);
      }
    });
  }

  async wslDistros() {
    const distros = await this.#wslProvider().catch(() => []);
    const results = [];
    for (const info of distros) {
      if (!info?.distro || !info.uncHome || !info.home) continue;
      if (!info.agyPath) continue;
      const projectsDir = join(info.uncHome, '.gemini', 'config', 'projects');
      const roots = new Set([info.home]);
      const files = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith('.json')) continue;
        const id = file.name.slice(0, -5);
        if (!uuid.test(id)) continue;
        let project;
        try { project = JSON.parse(await readFile(join(projectsDir, file.name), 'utf8')); }
        catch { continue; }
        if (project?.sidecar) continue;
        const resources = project?.projectResources?.resources;
        for (const resource of Array.isArray(resources) ? resources : []) {
          const uri = resource?.gitFolder?.folderUri ?? resource?.folderUri;
          if (typeof uri !== 'string' || !uri.startsWith('file:')) continue;
          const path = directory(uri, undefined, info.distro);
          if (isPosixAbsolute(path)) roots.add(path);
        }
      }
      results.push({ distro: info.distro, home: info.home, roots: [...roots] });
    }
    return results;
  }

  async #refresh() {
    if (this.#listing) return this.#listing;
    this.#listing = (async () => {
      const distros = await this.#wslProvider().catch(() => []);
      this.#wslDistros = distros;
      const descriptors = profiles.map(profile => ({
        key: profile,
        profileName: profile,
        dir: profile === desktopProfile ? this.#desktopDir : join(dirname(this.#desktopDir), profile),
        wsl: null,
        fallbackDir: profile === desktopProfile ? '' : this.#workspace,
        isDesktop: profile === desktopProfile,
      }));
      for (const info of distros) {
        if (!info?.distro || !info.uncHome) continue;
        const geminiDir = join(info.uncHome, '.gemini');
        for (const profile of profiles) {
          const key = `wsl:${info.distro}:${profile}`;
          descriptors.push({
            key,
            profileName: profile,
            dir: join(geminiDir, profile),
            wsl: info,
            fallbackDir: profile === desktopProfile ? '' : info.home,
            isDesktop: profile === desktopProfile,
          });
          if (profile !== desktopProfile && info.agyPath && !this.#clients.has(key)) {
            const client = new AgyAcp(this.#workspace, profile, {
              profileKey: key,
              wsl: { distro: info.distro, executable: info.agyPath, linuxCwd: info.home },
            });
            this.#clients.set(key, client);
            this.#listen(client);
          }
        }
      }
      for (const desc of descriptors) {
        this.#profileDirs.set(desc.key, desc.dir);
        this.#profileMeta.set(desc.key, desc);
      }

      const lists = await Promise.allSettled(descriptors.map(desc => localCatalog(desc.dir, desc.profileName)));
      const hostLists = lists.slice(0, profiles.length);
      if (hostLists.every(list => list.status === 'rejected' || !list.value) &&
          hostLists.some(list => list.status === 'rejected') && !this.#profileCatalogs.size) {
        throw new HttpError(503, '暂时无法读取 Antigravity 本机会话库，请稍后刷新。', 'agy_catalog_unavailable');
      }
      lists.forEach((list, index) => {
        if (list.status !== 'fulfilled') return;
        const { key } = descriptors[index];
        if (list.value) this.#profileCatalogs.set(key, list.value);
        else this.#profileCatalogs.delete(key);
      });
      const catalog = new Map();
      for (const desc of descriptors) {
        const { key, profileName, wsl, fallbackDir, isDesktop } = desc;
        for (const row of this.#profileCatalogs.get(key) ?? []) {
          const existing = catalog.get(row.id);
          if (existing && (existing.isDesktop || existing.info.updatedAt >= row.updatedAt)) continue;
          const workspaces = localDirectories(row.workspaces, fallbackDir, wsl?.distro);
          const info = {
            id: row.id,
            cwd: workspaces[0] ?? fallbackDir,
            title: row.title || '新会话',
            updatedAt: row.updatedAt,
            source: threadSource(profileName),
            ...(wsl ? { wsl: wsl.distro } : {}),
          };
          if (isDesktop) info.desktop = true;
          catalog.set(row.id, { info, profile: key, isDesktop, steps: row.steps, active: row.active, workspaces });
        }
      }
      this.#catalog = catalog;
    })().finally(() => { this.#listing = undefined; });
    return this.#listing;
  }

  #profileDir(profile) {
    return this.#profileDirs.get(profile) ?? (profile === desktopProfile ? this.#desktopDir : join(dirname(this.#desktopDir), profile));
  }

  async list(limit, source, cursor = null) {
    const start = Number(cursor);
    if (!Number.isSafeInteger(start) || start < 0) throw new HttpError(400, '会话列表位置无效。');
    await this.#refresh();
    await Promise.all([...this.#entries].map(([id, entry]) => {
      if (entry.info.desktop && (entry.pending || running(entry)) && !this.#catalog.get(id)?.active) {
        return this.#syncDesktop(id, entry).catch(() => {});
      }
    }));
    const rows = new Map([...this.#catalog].map(([id, { info }]) => [id, info]));
    for (const [id, entry] of this.#entries) {
      if (entry.info.updatedAt >= (rows.get(id)?.updatedAt ?? 0)) rows.set(id, entry.info);
    }
    const ordered = [...rows.values()]
      .filter(info => !source || (info.source === 'ide' ? 'cli' : info.source) === source)
      .map(info => thread(info, this.#entries.get(info.id), this.#catalog.get(info.id)?.active))
      .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.updatedAt - a.updatedAt);
    const end = start + limit;
    return { workspace: this.#workspace, threads: ordered.slice(start, end),
      ...(cursor !== null && { nextCursor: end < ordered.length ? String(end) : null }) };
  }

  #entry(info, profile, steps, workspaces = []) {
    const meta = this.#profileMeta.get(profile);
    const isDesktop = meta ? meta.isDesktop : profile === desktopProfile;
    const entry = {
      info: { ...info, source: info.source ?? threadSource(meta?.profileName ?? profile) },
      profile,
      steps,
      workspaces: workspaces.length ? workspaces : (info.cwd ? [info.cwd] : []),
      client: this.#clients.get(profile),
      turns: [],
      loaded: false,
      permissions: new Map(),
      rawTexts: new Map(),
    };
    if (isDesktop) entry.info.desktop = true;
    this.#entries.set(info.id, entry);
    return entry;
  }

  #imageBases(id, entry) {
    const profileDir = this.#profileDir(entry.profile);
    const raw = [...(entry.workspaces ?? []), entry.info?.cwd].filter(Boolean);
    const hostBases = entry.info?.wsl
      ? raw.map(path => wslToHostPath(path, entry.info.wsl)).filter(Boolean)
      : raw;
    return [
      ...hostBases,
      join(profileDir, 'brain', id),
      join(profileDir, 'scratch'),
      ...(entry.info?.wsl ? [] : [this.#workspace]),
    ].filter(Boolean);
  }

  // Release idle ACP contexts. The original transcript stays in Antigravity.
  #expire(id, entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(async () => {
      if ((!entry.info.desktop && running(entry)) || entry.loading || entry.submitting || entry.pending) return;
      if (entry.loaded) {
        entry.loaded = false;
        entry.closing = entry.client.call('session/close', { sessionId: id }).catch(() => {});
        await entry.closing;
        entry.closing = undefined;
        if (!entry.submitting && this.#entries.get(id) === entry) this.#expire(id, entry);
        return;
      }
      if (!entry.submitting && this.#entries.get(id) === entry) this.#entries.delete(id);
    }, 5 * 60_000).unref();
  }

  async #findEntry(id) {
    if (!uuid.test(id)) throw new HttpError(404, '找不到这条 Antigravity 会话，请刷新列表。');
    let entry = this.#entries.get(id);
    if (!entry) {
      if (!this.#catalog.has(id)) await this.#refresh();
      const row = this.#catalog.get(id);
      if (!row) throw new HttpError(404, '找不到这条 Antigravity 会话，请刷新列表。');
      entry = this.#entries.get(id) ?? this.#entry(row.info, row.profile, row.steps, row.workspaces);
    }
    if (!entry.loaded && !entry.closing && !entry.submitting) this.#expire(id, entry);
    return entry;
  }

  async #loadCli(id, entry) {
    if (entry.closing) await entry.closing;
    if (entry.loaded && entry.reloadCli) {
      await entry.client.call('session/close', { sessionId: id });
      entry.loaded = false;
    }
    if (entry.loaded) return;
    entry.reloadCli = false;
    const { cwd, wsl } = entry.info;
    const hostCwd = wsl ? wslToHostPath(cwd, wsl) : cwd;
    const validCwd = wsl ? isPosixAbsolute(cwd) : isAbsolute(cwd);
    if (!validCwd || !hostCwd || !(await stat(hostCwd).catch(() => null))?.isDirectory()) {
      throw new HttpError(409, '此会话的工作目录在这台电脑上不可用。');
    }
    const replay = [];
    entry.loading = replay;
    try {
      entry.modelState = sessionModels(await entry.client.call('session/load', { sessionId: id, cwd, mcpServers: [] }));
      if (!entry.turns.length) entry.turns = replay;
      if (!entry.turns.length && entry.steps !== 0 && !entry.draft) {
        await entry.client.call('session/close', { sessionId: id }).catch(() => {});
        throw unreadableHistory();
      }
      entry.loaded = true;
    } catch (error) {
      if (error.code === 'agy_session_not_found') throw unreadableHistory();
      throw error;
    } finally { entry.loading = undefined; }
  }

  #historyPath(id, profile) {
    return join(this.#profileDir(profile), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  }

  async #readLocal(id, entry) {
    if (entry.info.desktop) await this.#syncDesktop(id, entry);
    else if (!entry.submitting && !running(entry)) {
      entry.syncing ??= this.#syncCli(id, entry).finally(() => { entry.syncing = undefined; });
      await entry.syncing;
    }
  }

  async #syncCli(id, entry) {
    const previous = entry.history;
    const history = await desktopHistory(this.#historyPath(id, entry.profile), previous, {
      imageStore: this.#images, bases: this.#imageBases(id, entry),
    }).catch(() => previous);
    if (!history || history === previous || entry.submitting || running(entry)) return;
    if (!history.turns.length && entry.turns.length) return; // A writer may be replacing the file.
    entry.history = history;
    // Never append ACP turns to the parsed cache. Match only newly written steps, in order,
    // so a repeated prompt cannot consume an older, identical entry.
    const saved = [...history.turns];
    let cursor = previous?.turns.length ?? 0;
    const local = entry.localTurns ?? [];
    const waiting = [];
    let confirmed = 0;
    for (const pending of local) {
      const { turn, stepId } = pending;
      const index = saved.findIndex((step, i) => stepId ? step.id === stepId :
        i >= cursor && step.messages[0]?.role === 'user' && step.messages[0].text === turn.messages[0].text);
      if (index < 0) {
        waiting.push(pending);
        continue;
      }
      if (!stepId) confirmed++;
      cursor = Math.max(cursor, index + 1);
      // The sidecar may contain just the question or only a prefix of the answer.
      const logged = saved[index].messages.slice(1).map(message => message.text).join('');
      const response = turn.messages.slice(1).map(message => message.text).join('');
      if ((saved[index].messages.length === 1 && turn.messages.length > 1) ||
          (logged.length < response.length && response.startsWith(logged))) {
        pending.stepId = saved[index].id;
        saved[index] = turn;
        waiting.push(pending);
      } else if (entry.run?.turn === turn) {
        entry.run = null;
        this.emit('changed', 'agy-' + id);
      }
    }
    if (entry.loaded && history.turns.length > (previous?.turns.length ?? 0) + confirmed) entry.reloadCli = true;
    entry.localTurns = waiting;
    entry.turns = [...saved, ...waiting.map(item => item.turn).filter(turn => !saved.includes(turn))];
    if (previous && history.stamp !== previous.stamp) this.emit('historyChanged', 'agy-' + id);
  }

  async create(cwd, projectId, firstMessage, model, permissionMode) {
    const wslDistro = typeof projectId === 'string' && projectId.startsWith('wsl:') ? projectId.slice(4) : null;
    if (permissionMode != null && ((projectId && !wslDistro) || !['auto', 'accept-edits', 'plan'].includes(permissionMode))) {
      throw new HttpError(400, '此会话不支持所选权限模式。');
    }
    if (model != null && (!projectId || wslDistro || !['flash_lite', 'flash', 'pro'].includes(model))) {
      throw new HttpError(400, '无效的桌面模型。');
    }
    const stripQuotes = (value) => {
      if (typeof value !== 'string') return '';
      let trimmed = value.trim();
      if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) trimmed = trimmed.slice(1, -1).trim();
      return trimmed;
    };
    const cleanDir = (value) => {
      const trimmed = stripQuotes(value);
      return trimmed ? normalize(trimmed) : '';
    };
    const prompt = typeof firstMessage === 'string' ? firstMessage.trim() : '';
    const ungroupedDesktop = projectId === outsideProjectId;
    if (wslDistro) {
      if (firstMessage != null && (typeof firstMessage !== 'string' || prompt.length > 16_000)) {
        throw new HttpError(400, '首条消息最多可输入 16000 个字符。');
      }
      await this.#refresh();
      const distroInfo = this.#wslDistros.find(item => item.distro === wslDistro);
      const profileKey = `wsl:${wslDistro}:${cliProfile}`;
      const client = this.#clients.get(profileKey);
      if (!distroInfo || !client) throw new HttpError(503, 'WSL (' + wslDistro + ') 中的 Antigravity CLI 不可用。');
      const requested = stripQuotes(cwd);
      const linuxCwd = requested ? hostToWslPath(requested, wslDistro) : distroInfo.home;
      const hostCwd = linuxCwd ? wslToHostPath(linuxCwd, wslDistro) : null;
      if (!isPosixAbsolute(linuxCwd) || !hostCwd || !(await stat(hostCwd).catch(() => null))?.isDirectory()) {
        throw new HttpError(400, '工作目录在 WSL 中不可用，请输入有效的绝对路径。');
      }
      const drafts = [...this.#entries.values()].filter((entry) => entry.draft);
      if (drafts.length + this.#creating >= 20) throw new HttpError(409, '请先使用已有的空会话。');
      this.#creating++;
      try {
        await this.#permitNetwork({ scope: 'cli' });
        const session = await newCliSession(client, linuxCwd, permissionMode);
        const id = session.sessionId;
        if (!uuid.test(id)) throw new HttpError(502, 'Antigravity 返回的会话 ID 无效。');
        const entry = this.#entry({ id, title: prompt ? prompt.slice(0, 80) : '新会话', cwd: linuxCwd, updatedAt: now(), wsl: wslDistro }, profileKey, 0);
        entry.modelState = sessionModels(session);
        entry.loaded = true;
        entry.draft = true;
        this.#expire(id, entry);
        return thread(entry.info, entry);
      } finally { this.#creating--; }
    }
    const requestedCwd = cleanDir(cwd);
    if (projectId) {
      if (!ungroupedDesktop) {
        const project = (await this.projects()).find(item => item.id === projectId);
        if (!project) throw new HttpError(409, '找不到此桌面项目，请刷新项目列表。');
      }
      if (requestedCwd) throw new HttpError(400, '桌面会话的工作目录由 Antigravity 决定。要指定目录，请使用 CLI Project。');
      cwd = ''; // Only the desktop catalog can confirm this session's workspace.
      if (firstMessage != null && (typeof firstMessage !== 'string' || prompt.length > 16_000)) {
        throw new HttpError(400, '首条消息最多可输入 16000 个字符。');
      }
    } else {
      cwd = requestedCwd || this.#workspace;
      if (!isAbsolute(cwd) || !(await stat(cwd).catch(() => null))?.isDirectory()) {
        throw new HttpError(400, '工作目录在这台电脑上不可用，请输入有效的绝对路径。');
      }
    }
    const drafts = [...this.#entries.values()].filter((entry) => entry.draft);
    if (drafts.length + this.#creating >= 20) throw new HttpError(409, '请先使用已有的空会话。');
    this.#creating++;
    try {
      const profile = projectId ? desktopProfile : cliProfile;
      const client = this.#clients.get(profile);
      if (!projectId && !client) throw new HttpError(503, '此 Antigravity CLI 配置不可用。');
      await this.#permitNetwork({ scope: projectId ? 'desktop' : 'cli' });
      const session = !projectId && await newCliSession(client, cwd, permissionMode);
      const id = projectId ? await this.#desktopSession('create', projectId, prompt, ...(model ? [model] : [])).catch(error => {
        throw new HttpError(error.status ?? 503, error.status ? error.message : '请检查 Antigravity 桌面会话组件。');
      })
        : session.sessionId;
      if (!uuid.test(id)) throw new HttpError(502, 'Antigravity 返回的会话 ID 无效。');
      const entry = this.#entry({ id, title: prompt ? prompt.slice(0, 80) : '新会话', cwd, updatedAt: now(),
        ...(projectId && !ungroupedDesktop && { projectId }) }, profile, 0);
      if (projectId && prompt) {
        this.#pendingDesktop(entry, prompt);
      }
      entry.modelState = sessionModels(session);
      entry.loaded = !projectId;
      entry.draft = !projectId || !prompt;
      this.#expire(id, entry);
      return thread(entry.info, entry);
    } finally { this.#creating--; }
  }

  async read(id, cursor, latestOnly) {
    const entry = await this.#findEntry(id);
    await this.#readLocal(id, entry);
    if (!entry.turns.length && !entry.pending && !entry.draft && entry.steps !== 0) throw unreadableHistory();
    const end = cursor == null ? entry.turns.length : Number(cursor);
    if (!Number.isSafeInteger(end) || end < 0 || end > entry.turns.length) {
      throw new HttpError(400, '记录位置无效。');
    }
    const start = Math.max(0, end - (latestOnly ? 1 : 6));
    const active = entry.info.desktop ? entry.active : await desktopActivity(this.#profileDir(entry.profile), id);
    return { thread: thread(entry.info, entry, active), turns: entry.turns.slice(start, end),
      cursor: start ? String(start) : null, run: this.run(id) };
  }

  run(id) {
    const entry = this.#entries.get(id);
    if (!entry?.run) return null;
    const { turn, ...fields } = entry.run;
    return { ...fields, turnId: turn.id, messages: [...turn.messages],
      permission: entry.permissions.values().next().value?.view ?? null };
  }

  async models(id) {
    const entry = await this.#findEntry(id);
    if (entry.info.desktop) throw new HttpError(409, '桌面项目仅支持在新建会话时选择模型。');
    await this.#readLocal(id, entry);
    if (!entry.client || entry.submitting || running(entry)) throw new HttpError(409, '当前无法读取模型，请稍后重试。');
    entry.submitting = true;
    try {
      await this.#permitNetwork({ scope: 'cli' });
      await this.#loadCli(id, entry);
      if (!entry.modelState?.models.length) throw new HttpError(409, '此版本 Antigravity CLI 没有返回可切换的模型。');
      const { current, currentReasoningEffort, models } = entry.modelState;
      return { current, currentReasoningEffort, models };
    } finally {
      entry.submitting = false;
      this.#expire(id, entry);
    }
  }

  async send(id, text, images = [], model, expectedTurnId, reasoningEffort) {
    const entry = await this.#findEntry(id);
    await this.#readLocal(id, entry);
    if (expectedTurnId !== undefined && (!entry.info.desktop || !running(entry) ||
        expectedTurnId !== entry.run.turn.id || !expectedTurnId.startsWith('step-'))) {
      throw new HttpError(409, '当前轮次已经变化，请查看最新对话后再发送。');
    }
    if (entry.info.desktop) {
      if (entry.info.wsl) throw new HttpError(409, '这条会话由 WSL (' + entry.info.wsl + ') 内的 Antigravity 桌面/远程窗口管理，目前仅支持查看历史与进度；如需在手机续聊，请使用 WSL CLI 会话。');
      if (reasoningEffort != null) throw new HttpError(400, 'Antigravity 桌面会话不支持单独设置推理等级。');
      if (entry.submitting || (expectedTurnId === undefined && (running(entry) || entry.active))) throw new HttpError(409, '请等待桌面端完成当前回复。');
      if (model != null) throw new HttpError(400, '桌面项目仅支持在新建会话时选择模型。');
      entry.submitting = true;
      try {
        if (!entry.turns.length && !entry.draft && entry.steps !== 0 && !(entry.steps > 0)) throw unreadableHistory();
        await this.#permitNetwork({ scope: 'desktop' });
        const after = entry.turns.at(-1)?.id;
        const desktopPrompt = formatDesktopPrompt(text, images, this.#images);
        await this.#desktopSession('message', id, desktopPrompt).catch(error => {
          throw new HttpError(error.status ?? 502, error.message);
        });
        entry.draft = false;
        if (entry.info.title === '新会话') entry.info.title = (text || '图片消息').slice(0, 80);
        this.#pendingDesktop(entry, text, images, after);
        this.emit('changed', 'agy-' + id);
        return { run: this.run(id) };
      } finally { entry.submitting = false; }
    }
    if (entry.submitting || running(entry)) throw new HttpError(409, '请等待当前回复结束，或先停止本轮。');
    if (!entry.client) throw new HttpError(503, '此 Antigravity CLI 配置不可用。');
    entry.submitting = true;
    try {
      if (await desktopActivity(this.#profileDir(entry.profile), id)) {
        throw new HttpError(409, '请等待当前回复结束，或先停止本轮。');
      }
      await this.#permitNetwork({ scope: 'cli' });
      await this.#loadCli(id, entry);
      const choices = entry.modelState;
      const target = choices?.models.find(option => option.id === (model ?? choices.current));
      if (model != null && !target) throw new HttpError(400, '模型已不可用，请重新选择。');
      const invalidEffort = () => new HttpError(400, '模型不支持此推理等级，请重新选择。');
      if (reasoningEffort != null && !target?.supportedReasoningEfforts.includes(reasoningEffort)) throw invalidEffort();
      if (model != null && model !== choices.current) {
        if (choices.configId) {
          const response = await entry.client.call('session/set_config_option', { sessionId: id, configId: choices.configId, value: model });
          entry.modelState = sessionModels(response, choices);
          if (entry.modelState.current !== model) throw new HttpError(409, 'Antigravity 未确认模型切换。');
        } else {
          await entry.client.call('session/set_model', { sessionId: id, modelId: model });
          choices.current = model;
        }
      }
      if (reasoningEffort != null) {
        const state = entry.modelState;
        const current = state.models.find(option => option.id === state.current);
        if (!state.effortConfigId || !current?.supportedReasoningEfforts.includes(reasoningEffort)) throw invalidEffort();
        if (state.currentReasoningEffort !== reasoningEffort) {
          const response = await entry.client.call('session/set_config_option', {
            sessionId: id, configId: state.effortConfigId, value: reasoningEffort,
          });
          entry.modelState = sessionModels(response, state);
          if (entry.modelState.current !== state.current || entry.modelState.currentReasoningEffort !== reasoningEffort) {
            throw new HttpError(409, 'Antigravity 未确认推理等级切换。');
          }
        }
      }
      return { ...this.#promptCli(id, entry, text, images), modelApplied: model != null,
        reasoningEffortApplied: reasoningEffort != null };
    } finally {
      entry.submitting = false;
      this.#expire(id, entry);
    }
  }

  #promptCli(id, entry, text, images) {
    const prompt = text ? [{ type: 'text', text }] : [];
    for (const { url } of images) {
      const comma = url.indexOf(',');
      prompt.push({ type: 'image', mimeType: url.slice(5, url.indexOf(';')), data: url.slice(comma + 1) });
    }
    const turn = this.#turn(entry.turns);
    (entry.localTurns ??= []).push({ turn });
    turn.status = 'inProgress';
    turn.messages.push({ id: turn.id + '-0', role: 'user', text, timestamp: Date.now(), images: images.map((i) => i.src) });
    entry.run = { key: randomUUID(), status: 'inProgress', turn };
    entry.draft = false;
    entry.info.updatedAt = now();
    if (entry.info.title === '新会话') entry.info.title = (text || '图片消息').slice(0, 80);
    this.emit('changed', 'agy-' + id);
    entry.client.call('session/prompt', { sessionId: id, prompt }).then(({ stopReason }) => {
      if (entry.run?.turn !== turn || !running(entry)) return;
      this.#finish(id, entry, stopReason === 'cancelled' ? 'interrupted' : 'completed');
    }).catch((error) => {
      if (entry.run?.turn === turn && running(entry)) this.#finish(id, entry, 'failed', error.message);
    });
    return { run: this.run(id) };
  }

  #turn(turns) {
    const turn = { id: 'turn-' + turns.length, status: 'completed', messages: [] };
    turns.push(turn);
    return turn;
  }

  #pendingDesktop(entry, text, images = [], after) {
    const key = randomUUID(), timestamp = Date.now();
    const srcs = images.map((image) => image.src);
    entry.pending = { key, text, images: srcs, timestamp, after };
    entry.run = { key, status: 'inProgress', notice: '已发送到 Antigravity 桌面端。', turn: {
      id: key, messages: [{ id: key, role: 'user', text, ...(srcs.length ? { images: srcs } : {}), timestamp }],
    } };
    entry.info.updatedAt = now();
  }

  async follow(id) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    if (!entry.loaded) this.#expire(id, entry);
    await this.#readLocal(id, entry);
  }

  async #syncDesktop(id, entry) {
    if (entry.syncing) return entry.syncing;
    entry.syncing = (async () => {
      const profileDir = this.#profileDir(entry.profile);
      const file = this.#historyPath(id, entry.profile);
      const summary = await desktopSummary(profileDir, id);
      const active = summary?.active;
      const workspaces = summary ? localDirectories(summary.workspaces, '', entry.info.wsl) : entry.workspaces;
      const cwd = workspaces[0] ?? '';
      const moved = entry.info.cwd !== cwd;
      entry.info.cwd = cwd;
      entry.workspaces = workspaces;
      const history = await desktopHistory(file, moved ? undefined : entry.history, {
        imageStore: this.#images, bases: this.#imageBases(id, entry),
      }).catch(() => entry.history);
      const changed = entry.history && history?.stamp !== entry.history.stamp;
      if (changed || moved) this.emit('historyChanged', 'agy-' + id);
      entry.active = active;
      entry.history = history;
      if (history?.turns.length) entry.turns = history.turns;
      const pending = entry.pending;
      if (!pending && !active && !running(entry) && !(changed && entry.run)) return;
      const offset = pending?.after ? entry.turns.findIndex(t => t.id === pending.after) + 1 : 0;
      const turn = pending
        ? entry.turns.slice(offset).find(t =>
            t.messages[0]?.text === pending.text && sameImages(t.messages[0]?.images, pending.images))
        : entry.turns.at(-1);
      if (pending && !turn) {
        if (active || Date.now() - pending.timestamp < 60_000) return;
        entry.run.status = 'failed';
        entry.run.notice = '桌面已接收，但还未写出此消息的记录。可在电脑查看或稍后刷新。';
        entry.pending = null;
      } else if (turn) {
        const awaitingAnswer = pending && turn.messages.length === 1 && Date.now() - pending.timestamp < 60_000;
        const progress = active ?? Boolean(awaitingAnswer);
        const phase = progress ? 'inProgress' : 'completed';
        turn.status = phase;
        const key = pending?.key ?? (entry.run?.turn.id === turn.id ? entry.run.key : turn.id);
        if (entry.run?.turn === turn && entry.run.status === phase) return;
        entry.run = { key, turn, status: phase, notice: progress ? 'Antigravity 正在桌面端处理，可在电脑上管理本轮。' : '' };
        if (!progress) entry.pending = null;
      } else return;
      this.emit('changed', 'agy-' + id);
    })().finally(() => { entry.syncing = undefined; });
    return entry.syncing;
  }

  #update({ sessionId: id, update } = {}) {
    const entry = this.#entries.get(id);
    if (!entry || !update) return;
    if (update.sessionUpdate === 'config_option_update') {
      entry.modelState = sessionModels(update, entry.modelState);
      return;
    }
    if (update.sessionUpdate === 'session_info_update') {
      if (update.title) entry.info.title = update.title;
      return;
    }
    if (!['user_message_chunk', 'agent_message_chunk'].includes(update.sessionUpdate)) return;
    if (!entry.loading && !running(entry)) return;
    const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant';
    // ACP replays user chunks on load. The active turn already contains the submitted input.
    if (running(entry) && role === 'user') return;
    const part = update.content;
    const bases = this.#imageBases(id, entry);
    const text = part?.type === 'text' ? part.text : '';
    let image;
    if (part?.type === 'image') {
      if (part.data) {
        image = this.#images?.preview?.('data:' + (part.mimeType || 'image/png') + ';base64,' + part.data);
      } else if (part.uri) {
        image = this.#images?.referenceLocal?.(part.uri, undefined, bases) ?? this.#images?.preview?.(part.uri);
      }
    } else if (part?.type === 'resource_link' && typeof part.uri === 'string') {
      image = this.#images?.referenceLocal?.(part.uri, undefined, bases);
    }
    if (!text && !image) return;
    const turns = entry.loading ?? entry.turns;
    let turn = turns.at(-1);
    if (!turn || (role === 'user' && turn.messages.at(-1)?.role !== 'user')) turn = this.#turn(turns);
    const messages = turn.messages;
    const previous = messages.at(-1);
    const same = previous?.role === role;
    const messageId = same ? previous.id : turn.id + '-' + messages.length;
    const message = same ? { ...previous } : {
      id: messageId, role, text: '', timestamp: running(entry) ? Date.now() : null,
    };
    const rawText = (same ? (entry.rawTexts.get(messageId) ?? previous.text) : '') + text;
    entry.rawTexts.set(messageId, rawText);
    const prepared = prepareMessageContent(rawText, this.#images, { bases });
    message.text = prepared.text;
    if (prepared.imageSources) message.imageSources = prepared.imageSources;
    else delete message.imageSources;
    if (image) message.images = [...(message.images ?? []), image];
    messages[same ? messages.length - 1 : messages.length] = message;
    if (running(entry)) this.emit('changed', 'agy-' + id);
  }

  #permission({ sessionId: id, toolCall, options } = {}, reply) {
    const entry = this.#entries.get(id);
    if (!running(entry) || !Array.isArray(options) || !options.length || entry.run.cancelling) {
      return reply({ outcome: 'cancelled' });
    }
    const key = randomUUID();
    const detail = toolCall?.rawInput ?? toolCall?.content ?? toolCall?.locations;
    const view = { key, title: toolCall?.title || 'Antigravity 请求权限',
      detail: detail == null ? '' : JSON.stringify(detail, null, 2),
      options: options.map(({ optionId, name }) => ({ optionId, name })) };
    entry.permissions.set(key, { view, reply });
    this.emit('changed', 'agy-' + id);
  }

  decide(id, key, optionId) {
    const entry = this.#entries.get(id);
    const pending = entry?.permissions.get(key);
    if (!pending) throw new HttpError(409, '此权限请求已结束。');
    if (!pending.view.options.some((o) => o.optionId === optionId)) throw new HttpError(400, '权限选项无效。');
    entry.permissions.delete(key);
    pending.reply({ outcome: 'selected', optionId });
    this.emit('changed', 'agy-' + id);
  }

  #cancelPermissions(entry) {
    for (const { reply } of entry.permissions.values()) reply({ outcome: 'cancelled' });
    entry.permissions.clear();
  }

  interrupt(id, expectedRunKey, turnId) {
    const entry = this.#entries.get(id);
    if (entry?.info.desktop) throw new HttpError(409, '请在 Antigravity 桌面端停止本轮。');
    if (!running(entry) || entry.run.key !== expectedRunKey || entry.run.turn.id !== turnId || entry.run.cancelling) {
      throw new HttpError(409, '本轮状态已变化，未停止其他任务。');
    }
    entry.client.notify('session/cancel', { sessionId: id });
    entry.run.cancelling = true;
    this.#cancelPermissions(entry);
    this.emit('changed', 'agy-' + id);
  }

  #finish(id, entry, status, error) {
    entry.run.status = entry.run.turn.status = status;
    entry.run.error = error;
    entry.info.updatedAt = now();
    this.#cancelPermissions(entry);
    this.#expire(id, entry);
    this.emit('changed', 'agy-' + id);
  }

  closeWsl() {
    for (const [key, client] of [...this.#clients]) {
      if (!key.startsWith('wsl:')) continue;
      client.close();
      this.#clients.delete(key);
    }
    for (const [id, entry] of [...this.#entries]) {
      if (!entry.info?.wsl) continue;
      clearTimeout(entry.timer);
      this.#entries.delete(id);
    }
    for (const key of [...this.#profileCatalogs.keys()]) {
      if (key.startsWith('wsl:')) this.#profileCatalogs.delete(key);
    }
    for (const key of [...this.#profileDirs.keys()]) {
      if (key.startsWith('wsl:')) this.#profileDirs.delete(key);
    }
    for (const key of [...this.#profileMeta.keys()]) {
      if (key.startsWith('wsl:')) this.#profileMeta.delete(key);
    }
    for (const [id, item] of [...this.#catalog]) {
      if (item.info?.wsl) this.#catalog.delete(id);
    }
    this.#wslDistros = [];
  }

  close() {
    for (const client of this.#clients.values()) client.close();
    for (const entry of this.#entries.values()) clearTimeout(entry.timer);
    this.#entries.clear();
  }
}

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyAcp } from './agy-acp.mjs';
import { desktopProject, desktopSession } from './agy-desktop.mjs';
import { desktopActivity, desktopHistory, localCatalog } from './agy-history.mjs';
import { HttpError } from './conversations.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const running = (entry) => entry?.run?.status === 'inProgress';
const now = () => Math.floor(Date.now() / 1000);
const desktopProfile = 'antigravity';
const cliProfile = 'antigravity-cli';
const profiles = [desktopProfile, cliProfile, 'antigravity-ide'];

function directory(value, fallback) {
  if (!value) return fallback;
  if (process.platform === 'win32' && /^file:\/\/[a-z]:\//i.test(value)) value = value.replace('file://', 'file:///');
  if (value.startsWith('file:')) {
    try { value = fileURLToPath(value); } catch {
      if (process.platform !== 'win32') return value;
      try {
        const uri = new URL(value);
        if (uri.hostname && uri.hostname !== 'localhost') return value;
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

function localDirectory(workspaces, fallback) {
  if (!workspaces) return fallback;
  try {
    const uris = JSON.parse(workspaces);
    return directory(Array.isArray(uris) && uris.find(uri => typeof uri === 'string' && uri.startsWith('file:')), fallback);
  } catch { return fallback; }
}

function unreadableHistory() {
  return new HttpError(409, '这条 Antigravity 会话的历史无法从本机日志读取。请在电脑上的 Antigravity 中查看。', 'agy_history_unavailable');
}

function thread(info, entry, active = false) {
  return { ...info, id: 'agy-' + info.id, status: active || running(entry) ? 'active' : 'idle' };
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
  #desktopDir;
  #permitNetwork;

  constructor(workspace, images, {
    clients = installedClients(workspace),
    projectsDir = join(homedir(), '.gemini', 'config', 'projects'),
    desktop = desktopSession,
    desktopDir = join(homedir(), '.gemini', 'antigravity'),
    boundProject = desktopProject,
    permitNetwork = async () => {},
  } = {}) {
    super();
    this.#workspace = workspace;
    this.#images = images;
    this.#projectsDir = projectsDir;
    this.#desktopSession = desktop;
    this.#desktopProject = boundProject;
    this.#desktopDir = desktopDir;
    this.#permitNetwork = permitNetwork;
    this.#clients = new Map((Array.isArray(clients) ? clients : [clients]).map(client => [client.profile ?? cliProfile, client]));
    for (const client of this.#clients.values()) this.#listen(client);
  }

  async projects() {
    const id = await this.#desktopProject();
    if (!uuid.test(id)) return [];
    let project;
    try { project = JSON.parse(await readFile(join(this.#projectsDir, id + '.json'), 'utf8')); }
    catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') return []; throw error; }
    if (project?.id !== id || typeof project.name !== 'string') return [];
    const resources = project.projectResources?.resources;
    const roots = new Set();
    for (const resource of Array.isArray(resources) ? resources : []) {
      const uri = resource?.gitFolder?.folderUri ?? resource?.folderUri;
      if (typeof uri !== 'string' || !uri.startsWith('file:')) continue;
      const path = directory(uri);
      if (isAbsolute(path)) roots.add(path);
    }
    return [{ id, name: project.name, roots: [...roots] }];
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

  async #refresh() {
    if (this.#listing) return this.#listing;
    this.#listing = (async () => {
      const lists = await Promise.allSettled(profiles.map(profile => localCatalog(this.#profileDir(profile), profile)));
      if (lists.every(list => list.status === 'rejected' || !list.value) &&
          lists.some(list => list.status === 'rejected') && !this.#profileCatalogs.size) {
        throw new HttpError(503, '暂时无法读取 Antigravity 本机会话库，请稍后刷新。', 'agy_catalog_unavailable');
      }
      lists.forEach((list, index) => {
        if (list.status !== 'fulfilled') return;
        const profile = profiles[index];
        if (list.value) this.#profileCatalogs.set(profile, list.value);
        else this.#profileCatalogs.delete(profile);
      });
      const catalog = new Map();
      for (const profile of profiles) {
        for (const row of this.#profileCatalogs.get(profile) ?? []) {
          if ((catalog.get(row.id)?.info.updatedAt ?? -Infinity) >= row.updatedAt) continue;
          const info = { id: row.id, cwd: localDirectory(row.workspaces, this.#workspace),
            title: row.title || '新会话', updatedAt: row.updatedAt };
          if (profile === desktopProfile) info.desktop = true;
          catalog.set(row.id, { info, profile, steps: row.steps, active: row.active });
        }
      }
      this.#catalog = catalog;
    })().finally(() => { this.#listing = undefined; });
    return this.#listing;
  }

  #profileDir(profile) {
    return profile === desktopProfile ? this.#desktopDir : join(dirname(this.#desktopDir), profile);
  }

  async list(limit) {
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
    return { workspace: this.#workspace, threads: [...rows.values()]
      .map(info => thread(info, this.#entries.get(info.id), this.#catalog.get(info.id)?.active))
      .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.updatedAt - a.updatedAt)
      .slice(0, limit) };
  }

  #entry(info, profile, steps) {
    const entry = { info: { ...info }, profile, steps, client: this.#clients.get(profile), turns: [], loaded: false, permissions: new Map() };
    if (profile === desktopProfile) entry.info.desktop = true;
    this.#entries.set(info.id, entry);
    return entry;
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
      entry = this.#entries.get(id) ?? this.#entry(row.info, row.profile, row.steps);
    }
    if (!entry.loaded && !entry.closing && !entry.submitting) this.#expire(id, entry);
    return entry;
  }

  async #loadCli(id, entry) {
    if (entry.closing) await entry.closing;
    if (entry.loaded) return;
    const { cwd } = entry.info;
    if (!isAbsolute(cwd) || !(await stat(cwd).catch(() => null))?.isDirectory()) {
      throw new HttpError(409, '此会话的工作目录在这台电脑上不可用。');
    }
    const replay = [];
    entry.loading = replay;
    try {
      await entry.client.call('session/load', { sessionId: id, cwd, mcpServers: [] });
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
    else if (!entry.loaded && !entry.submitting) {
      entry.history = await desktopHistory(this.#historyPath(id, entry.profile), entry.history).catch(() => entry.history);
      if (entry.history?.turns.length) entry.turns = entry.history.turns;
    }
  }

  async create(cwd = this.#workspace, projectId, firstMessage) {
    if (projectId) {
      const project = (await this.projects()).find(project => project.id === projectId);
      if (!project) throw new HttpError(409, '此项目尚未绑定 Codex Link 桌面会话，请刷新项目列表。');
      cwd = project.roots[0] ?? '';
      if (typeof firstMessage !== 'string' || !firstMessage.trim() || firstMessage.length > 16_000) {
        throw new HttpError(400, '桌面项目需要首条消息，请刷新手机页面后填写。');
      }
    } else if (cwd !== this.#workspace && ![...this.#catalog.values()].some(({ info }) => info.cwd === cwd)) {
      await this.#refresh();
      if (![...this.#catalog.values()].some(({ info }) => info.cwd === cwd)) {
        throw new HttpError(400, '请从列表中选择工作目录。');
      }
    }
    if (!projectId && (!isAbsolute(cwd) || !(await stat(cwd).catch(() => null))?.isDirectory())) {
      throw new HttpError(400, '工作目录在这台电脑上不可用。');
    }
    const drafts = [...this.#entries.values()].filter((entry) => entry.draft);
    if (drafts.length + this.#creating >= 20) throw new HttpError(409, '请先使用已有的空会话。');
    this.#creating++;
    try {
      const profile = projectId ? desktopProfile : cliProfile;
      const client = this.#clients.get(profile);
      if (!projectId && !client) throw new HttpError(503, '此 Antigravity CLI 配置不可用。');
      await this.#permitNetwork({ scope: projectId ? 'desktop' : 'cli' });
      const id = projectId ? await this.#desktopSession('create', projectId, firstMessage).catch(error => {
        throw new HttpError(error.status ?? 503, error.status ? error.message : '请检查 Antigravity 桌面会话组件。');
      })
        : (await client.call('session/new', { cwd, mcpServers: [] })).sessionId;
      if (!uuid.test(id)) throw new HttpError(502, 'Antigravity 返回的会话 ID 无效。');
      const entry = this.#entry({ id, title: projectId ? firstMessage.slice(0, 80) : '新会话', cwd, updatedAt: now() }, profile, 0);
      if (projectId) {
        this.#pendingDesktop(entry, firstMessage);
      }
      entry.loaded = !projectId;
      entry.draft = !projectId;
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

  async send(id, text, images = []) {
    const entry = await this.#findEntry(id);
    await this.#readLocal(id, entry);
    if (entry.info.desktop) {
      if (entry.submitting || running(entry) || entry.active) throw new HttpError(409, '请等待桌面端完成当前回复。');
      if (images.length) throw new HttpError(400, 'Antigravity 桌面组件支持文字消息，请在电脑上添加图片。');
      entry.submitting = true;
      try {
        if (!entry.turns.length && !(entry.steps > 0)) throw unreadableHistory();
        await this.#permitNetwork({ scope: 'desktop' });
        await this.#desktopSession('message', id, text).catch(error => {
          throw new HttpError(error.status ?? 502, error.message);
        });
        this.#pendingDesktop(entry, text);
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
      return this.#promptCli(id, entry, text, images);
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
    turn.status = 'inProgress';
    turn.messages.push({ id: turn.id + '-0', role: 'user', text, timestamp: Date.now(), images: images.map((i) => i.src) });
    entry.run = { key: randomUUID(), status: 'inProgress', turn };
    entry.draft = false;
    entry.info.updatedAt = now();
    if (entry.info.title === '新会话' && text) entry.info.title = text.slice(0, 80);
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

  #pendingDesktop(entry, text) {
    const key = randomUUID(), timestamp = Date.now();
    entry.pending = { key, text, timestamp, after: entry.turns.at(-1)?.id };
    entry.run = { key, status: 'inProgress', notice: '已发送到 Antigravity 桌面端。', turn: {
      id: key, messages: [{ id: key, role: 'user', text, timestamp }],
    } };
    entry.info.updatedAt = now();
  }

  async follow(id) {
    const entry = this.#entries.get(id);
    if (!entry?.info.desktop) return;
    this.#expire(id, entry);
    await this.#syncDesktop(id, entry);
  }

  async #syncDesktop(id, entry) {
    if (entry.syncing) return entry.syncing;
    entry.syncing = (async () => {
      const file = this.#historyPath(id, desktopProfile);
      const [history, active] = await Promise.all([
        desktopHistory(file, entry.history).catch(() => entry.history),
        desktopActivity(this.#desktopDir, id),
      ]);
      entry.active = active;
      entry.history = history;
      if (history?.turns.length) entry.turns = history.turns;
      const pending = entry.pending;
      if (!pending && !active && !running(entry)) return;
      const offset = pending?.after ? entry.turns.findIndex(t => t.id === pending.after) + 1 : 0;
      const turn = pending ? entry.turns.slice(offset).find(t => t.messages[0]?.text === pending.text) : entry.turns.at(-1);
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
    const text = part?.type === 'text' ? part.text : '';
    const image = part?.type === 'image' && this.#images.preview('data:' + part.mimeType + ';base64,' + part.data);
    if (!text && !image) return;
    const turns = entry.loading ?? entry.turns;
    let turn = turns.at(-1);
    if (!turn || (role === 'user' && turn.messages.at(-1)?.role !== 'user')) turn = this.#turn(turns);
    const messages = turn.messages;
    const previous = messages.at(-1);
    const same = previous?.role === role;
    const message = same ? { ...previous } : {
      id: turn.id + '-' + messages.length, role, text: '', timestamp: running(entry) ? Date.now() : null,
    };
    message.text += text;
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

  interrupt(id) {
    const entry = this.#entries.get(id);
    if (entry?.info.desktop) throw new HttpError(409, '请在 Antigravity 桌面端停止本轮。');
    if (!running(entry)) throw new HttpError(409, '没有可停止的 Antigravity 任务。');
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

  close() {
    for (const client of this.#clients.values()) client.close();
    for (const entry of this.#entries.values()) clearTimeout(entry.timer);
    this.#entries.clear();
  }
}

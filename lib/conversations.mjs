import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RpcError } from './codex.mjs';
import { prepareMessageContent } from './images.mjs';
import { readMessageTimes } from './message-times.mjs';
import { hostToWslPath, wslToHostPath } from './wsl.mjs';
import { WslCodex } from './wsl-codex.mjs';

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const recentLimits = [10, 20, 50, 100];
const busy = (run) => run?.status === 'inProgress' || run?.status === 'starting';
const historyPageSize = 6;
const generatedImages = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images');
const extraImageRoots = (process.env.CODEX_LINK_IMAGE_ROOTS || '').split(delimiter).filter(Boolean);

function imageBases(cwd, generatedDir = generatedImages, distro = null) {
  const resolvedCwd = distro && cwd ? wslToHostPath(cwd, distro) : cwd;
  return [resolvedCwd, generatedDir, ...extraImageRoots].filter(Boolean);
}

function metadata(thread, distro = null) {
  return {
    id: thread.id,
    title: thread.name || thread.preview || '新会话',
    cwd: thread.cwd,
    projectId: thread.projectId ? (distro ? `wsl:${distro}:${thread.projectId}` : thread.projectId) : null,
    updatedAt: thread.updatedAt,
    status: thread.status?.type,
    ...(distro ? { wsl: distro } : {}),
  };
}

function projectMessage(item, imageStore, cwd, bases = imageBases(cwd)) {
  if (item.type === 'userMessage') {
    const text = [];
    const images = [];
    for (const part of item.content ?? []) {
      if (part.type === 'text') {
        text.push(part.text);
        continue;
      }
      if (part.type === 'localImage') {
        const source = imageStore?.referenceLocal?.(part.path, undefined, bases);
        if (source) {
          images.push(source);
          continue;
        }
      }
      if (part.type === 'image') {
        const url = part.url ?? part.image_url;
        const source = imageStore?.preview?.(url) ?? imageStore?.referenceLocal?.(url, undefined, bases);
        if (source) {
          images.push(source);
          continue;
        }
      }
      if (part.type === 'mention' && part.path) {
        const source = imageStore?.referenceLocal?.(part.path, undefined, bases);
        if (source) {
          images.push(source);
          continue;
        }
      }
      text.push('［附件］');
    }
    const prepared = prepareMessageContent(text.join('\n'), imageStore, { bases });
    return prepared.text || images.length
      ? { id: item.id, role: 'user', text: prepared.text, images, imageSources: prepared.imageSources }
      : null;
  }
  if ((item.type === 'agentMessage' || item.type === 'plan') && item.text) {
    const prepared = prepareMessageContent(item.text, imageStore, { bases });
    return { id: item.id, role: 'assistant', text: prepared.text, imageSources: prepared.imageSources };
  }
  if (item.type === 'imageGeneration') {
    let source = item.savedPath && imageStore?.referenceLocal?.(item.savedPath, undefined, bases);
    if (!source && typeof item.result === 'string' && item.result) {
      const candidate = item.result.startsWith('data:') ? item.result : 'data:image/png;base64,' + item.result;
      source = imageStore?.preview?.(candidate) ?? imageStore?.referenceLocal?.(item.result, undefined, bases);
    }
    if (source) {
      return { id: item.id, role: 'assistant', text: '', images: [source], _generated: true };
    }
  }
  return null;
}

function deduplicateGenerated(messages) {
  const embedded = new Set();
  for (const msg of messages) {
    if (msg._generated) continue;
    for (const src of msg.images ?? []) embedded.add(src);
    for (const src of Object.values(msg.imageSources ?? {})) embedded.add(src);
  }
  return messages
    .filter((msg) => !msg._generated || !embedded.has(msg.images?.[0]))
    .map(({ _generated: _, _rawText: _raw, ...msg }) => msg);
}

function projectTurn(turn, imageStore, cwd, times, liveItems, bases) {
  const messages = [];
  for (const item of turn.items ?? []) {
    const message = projectMessage(item, imageStore, cwd, bases);
    if (!message) continue;
    const live = liveItems?.get(item.id);
    const exact = times?.get(item.id) ?? (live?.approximateTime ? undefined : live?.timestamp);
    const turnTime = message.role === 'user' ? turn.startedAt : turn.completedAt;
    const timestamp = exact ?? (Number.isFinite(turnTime) ? turnTime * 1000 : null);
    messages.push({ ...message, timestamp, approximateTime: exact == null && timestamp != null });
  }
  return { id: turn.id, status: turn.status, messages: deduplicateGenerated(messages) };
}

function turnInput(prompt, images) {
  return [
    ...(prompt ? [{ type: 'text', text: prompt, text_elements: [] }] : []),
    ...images.map(({ url }) => ({ type: 'image', url })),
  ];
}

async function historyVersion(thread, resolvePath = (value) => value) {
  const target = typeof thread.path === 'string' ? resolvePath(thread.path) : null;
  const file = typeof target === 'string' && isAbsolute(target) && target.endsWith('.jsonl')
    ? await stat(target).catch(() => null) : null;
  return JSON.stringify([thread.updatedAt, thread.name, thread.preview, thread.status?.type,
    file?.size, file?.mtimeMs]);
}

export class Conversations extends EventEmitter {
  #codex;
  #workspace;
  #imageStore;
  #distro;
  #generatedImages;
  #allowAnyCwd;
  #drafts = new Map();
  #runs = new Map();
  #mutating = new Set();
  #watchers = new Map();
  #subscriptions = new Map();
  #runTtl;
  #maxCompletedRuns;
  #sweepTimer;
  #listeners;
  #closed = false;

  constructor(codex, workspace, imageStore, {
    completedRunTtlMs = 5 * 60_000, maxCompletedRuns = 24, sweepIntervalMs = 60_000,
    distro = null, homeDir = null, allowAnyExistingCwd = false,
  } = {}) {
    super();
    if (!Number.isFinite(completedRunTtlMs) || completedRunTtlMs <= 0 ||
        !Number.isSafeInteger(maxCompletedRuns) || maxCompletedRuns < 1 ||
        !Number.isFinite(sweepIntervalMs) || sweepIntervalMs <= 0) {
      throw new TypeError('Invalid conversation cache policy');
    }
    this.#codex = codex;
    this.#workspace = workspace;
    this.#imageStore = imageStore;
    this.#distro = distro;
    this.#generatedImages = homeDir ? join(homeDir, '.codex', 'generated_images') : generatedImages;
    this.#allowAnyCwd = allowAnyExistingCwd || Boolean(distro);
    this.#runTtl = completedRunTtlMs;
    this.#maxCompletedRuns = maxCompletedRuns;
    const disconnect = () => {
      this.#drafts.clear();
      this.#watchers.clear();
      this.#subscriptions.clear();
      for (const run of this.#runs.values()) {
        if (busy(run)) this.#finish(run, 'failed', '与电脑端 Codex 的连接已断开，请刷新会话后再试。');
      }
    };
    const fileApproval = (params, reply, claim, requestId) => {
      const run = this.#runs.get(params?.threadId);
      if (!run?.phone || !busy(run) || !params.turnId || (run.turnId && run.turnId !== params.turnId)) return;
      claim();
      const key = randomUUID();
      const detail = [...(run.changes.get(params.itemId) ?? []), params.reason,
        params.grantRoot && ('授权目录：' + params.grantRoot)].filter(Boolean).join('\n') || '文件操作 ' + params.itemId;
      const options = [{ optionId: 'decline', name: '拒绝' }, { optionId: 'accept', name: '允许本次修改' }];
      run.approvals.set(key, { requestId, reply, view: { key, title: 'Codex 请求修改文件', detail, options } });
      this.emit('changed', run.id);
    };
    const interactive = (id) => {
      const run = this.#runs.get(id);
      if (!busy(run)) return;
      run.notice = '这一轮请求了交互或额外权限。请在 Windows 客户端处理这类任务。';
      this.emit('changed', id);
    };
    this.#listeners = [
      ['notification', (method, params) => this.#onNotification(method, params)],
      ['disconnect', disconnect], ['interactive', interactive],
      ['fileApproval', fileApproval],
    ];
    for (const [event, listener] of this.#listeners) codex.on(event, listener);
    this.#sweepTimer = setInterval(() => {
      this.#sweepRuns();
      for (const id of this.#subscriptions.keys()) void this.#detach(id).catch(() => {});
    }, sweepIntervalMs);
    this.#sweepTimer.unref?.();
  }

  #sweepRuns() {
    if (this.#closed) return;
    const completed = [...this.#runs.values()].filter(run => !busy(run) && Number.isFinite(run.finishedAt));
    let remaining = completed.length;
    for (const run of completed.sort((left, right) => left.finishedAt - right.finishedAt)) {
      if (this.#watchers.has(run.id) || this.#mutating.has(run.id)) continue;
      if (Date.now() - run.finishedAt < this.#runTtl && remaining <= this.#maxCompletedRuns) continue;
      this.#runs.delete(run.id);
      remaining--;
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#sweepTimer);
    for (const [event, listener] of this.#listeners) this.#codex.off(event, listener);
    this.#drafts.clear();
    this.#watchers.clear();
    this.#subscriptions.clear();
    this.#runs.clear();
    this.#mutating.clear();
  }

  async list(archived, limit = 20, cursor = null) {
    // An empty cursor starts a paged list; callers without one still get a
    // strictly limited recent list. Local drafts don't consume upstream rows.
    const paged = cursor !== null;
    const entries = new Map();
    if (!archived && !cursor) {
      for (const draft of this.#drafts.values()) entries.set(draft.id, metadata(draft, this.#distro));
    }
    const target = limit + (paged ? entries.size : 0);
    const cursors = new Set();
    cursor = cursor || null;
    do {
      cursors.add(cursor);
      const result = await this.#codex.call('thread/list', {
        archived, cursor, limit: paged ? target - entries.size : limit, sortKey: 'updated_at', sortDirection: 'desc',
        includeAttachedThreads: false,
      });
      for (const thread of result.data) {
        if (!thread.parentThreadId && !thread.attachedToThreadId && !thread.ephemeral && !entries.has(thread.id)) {
          entries.set(thread.id, metadata(thread, this.#distro));
        }
      }
      cursor = result.nextCursor || null;
      if (cursors.has(cursor)) cursor = null;
    } while (cursor && entries.size < target);
    const threads = [...entries.values()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, target);
    for (const thread of threads) {
      if (busy(this.#runs.get(thread.id))) thread.status = 'active';
    }
    return { threads, workspace: this.#workspace, ...(paged && { nextCursor: cursor }) };
  }

  async projects() {
    const projects = new Map();
    const cursors = new Set();
    const prefix = this.#distro ? `wsl:${this.#distro}:` : '';
    let cursor = null;
    do {
      const page = await this.#codex.call('project/list', { cursor, limit: 50, sortKey: 'position' });
      for (const { id, name, roots } of page.data) {
        projects.set(prefix + id, {
          id: prefix + id,
          name,
          roots: roots.map(({ path }) => path),
          ...(this.#distro ? { wsl: this.#distro } : {}),
        });
      }
      cursor = page.nextCursor;
      if (cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursor);
    return [...projects.values()];
  }

  #hostPath(value) {
    return this.#distro ? wslToHostPath(value, this.#distro) : value;
  }

  #imageBases(cwd) {
    return imageBases(cwd, this.#generatedImages, this.#distro);
  }

  async #modelList(provider) {
    const models = new Map();
    const cursors = new Set();
    let cursor = null;
    do {
      const page = await this.#codex.call('model/list', {
        modelProvider: provider, cursor, limit: 50, includeHidden: false,
      });
      for (const { model, displayName, hidden, supportedReasoningEfforts, defaultReasoningEffort } of page.data) {
        if (!model || hidden) continue;
        const efforts = (supportedReasoningEfforts ?? []).map(option => option.reasoningEffort)
          .filter(effort => typeof effort === 'string' && effort.length);
        models.set(model, {
          id: model, name: displayName || model,
          supportedReasoningEfforts: efforts, defaultReasoningEffort: defaultReasoningEffort ?? null,
        });
      }
      cursor = page.nextCursor;
      if (cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursor);
    return models;
  }

  async models(id) {
    const thread = this.#drafts.get(id) ?? (await this.#codex.call('thread/read', {
      threadId: id, includeTurns: false,
    })).thread;
    return {
      current: thread.model ?? null, currentReasoningEffort: thread.reasoningEffort ?? null,
      models: [...(await this.#modelList(thread.modelProvider)).values()],
    };
  }

  async read(id, cursor, latestOnly = false) {
    const draft = this.#drafts.get(id);
    const thread = draft ?? (await this.#codex.call('thread/read', { threadId: id, includeTurns: false })).thread;
    let page;
    try {
      page = await this.#codex.call('thread/turns/list', {
        threadId: id, cursor, limit: latestOnly ? 1 : historyPageSize, sortDirection: 'desc', itemsView: 'full',
      });
    } catch (error) {
      if (!draft || !(error instanceof RpcError) || !/not found|not materialized/i.test(error.message)) throw error;
      page = { data: [] };
    }
    const times = await readMessageTimes(this.#hostPath(thread.path), page.data);
    const run = this.#runs.get(id);
    const bases = this.#imageBases(thread.cwd);
    return {
      thread: { ...metadata(thread, this.#distro), model: thread.model ?? null, reasoningEffort: thread.reasoningEffort ?? null },
      turns: page.data.map((turn) => projectTurn(turn, this.#imageStore, thread.cwd, times,
        run?.turnId === turn.id ? run.items : undefined, bases)).reverse(),
      cursor: page.nextCursor ?? null,
      run: cursor || latestOnly ? undefined : this.run(id),
    };
  }

  async create(cwd, projectId, fileAccess) {
    if (this.#closed) throw new HttpError(503, '会话服务已停止。');
    const prefix = this.#distro ? `wsl:${this.#distro}:` : '';
    const upstreamProjectId = projectId && prefix && projectId.startsWith(prefix)
      ? projectId.slice(prefix.length) : projectId;
    let roots = [];
    if (upstreamProjectId) {
      const { project } = await this.#codex.call('project/read', { projectId: upstreamProjectId }).catch((error) => {
        if (error instanceof RpcError && /not found|unknown project/i.test(error.message)) {
          throw new HttpError(404, '找不到所选项目，请关闭窗口后重新选择。');
        }
        throw error;
      });
      roots = project.roots.map(({ path }) => path);
    }
    if (this.#distro && cwd != null) {
      const converted = hostToWslPath(cwd, this.#distro);
      if (!converted) throw new HttpError(400, '工作目录无效，请输入 WSL 中的绝对路径。');
      cwd = converted;
    }
    cwd ??= roots[0] ?? this.#workspace;
    if (roots.length) {
      if (!roots.includes(cwd)) throw new HttpError(400, '请从所选项目的工作目录中选择。');
    } else if (cwd !== this.#workspace && !this.#allowAnyCwd) {
      const { threads } = await this.list(false, recentLimits.at(-1));
      if (!threads.some((entry) => entry.cwd === cwd)) {
        const archived = await this.list(true);
        if (!archived.threads.some((entry) => entry.cwd === cwd)) {
          throw new HttpError(400, '请从列表中选择一个工作目录。');
        }
      }
    }
    const hostDir = this.#hostPath(cwd);
    if (!hostDir || !(await stat(hostDir).catch(() => null))?.isDirectory()) {
      throw new HttpError(400, '此工作目录已不存在。');
    }
    if (this.#drafts.size >= 20) throw new HttpError(409, '请先使用或归档已有的空会话。');
    if (this.#closed) throw new HttpError(503, '会话服务已停止。');
    if (fileAccess != null && !['readOnly', 'workspaceWrite'].includes(fileAccess)) {
      throw new HttpError(400, '无效的文件权限。');
    }
    const started = await this.#codex.call('thread/start', {
      cwd, ...(upstreamProjectId ? { projectId: upstreamProjectId } : {}),
      ...(fileAccess ? { sandbox: fileAccess === 'workspaceWrite' ? 'workspace-write' : 'read-only' } : {}),
    });
    const thread = {
      ...started.thread,
      model: started.thread.model ?? started.model,
      modelProvider: started.thread.modelProvider ?? started.modelProvider,
      reasoningEffort: started.thread.reasoningEffort ?? started.reasoningEffort,
    };
    if (this.#closed) throw new HttpError(503, '会话服务已停止。');
    this.#subscriptions.set(thread.id, { needsIdleCheck: false, confirmed: true });
    this.#drafts.set(thread.id, thread);
    return metadata(thread, this.#distro);
  }

  async rename(id, name) {
    if (busy(this.#runs.get(id)) || this.#mutating.has(id)) {
      throw new HttpError(409, '请等待当前操作结束。');
    }
    this.#mutating.add(id);
    try {
      await this.#codex.call('thread/name/set', { threadId: id, name });
      const draft = this.#drafts.get(id);
      if (draft) draft.name = name;
    } finally {
      this.#mutating.delete(id);
      this.#sweepRuns();
    }
  }

  async archive(id, archived) {
    if (busy(this.#runs.get(id)) || this.#mutating.has(id)) {
      throw new HttpError(409, '请等待当前操作结束。');
    }
    this.#mutating.add(id);
    try {
      const draft = archived && this.#drafts.get(id);
      if (draft && !this.#runs.has(id)) {
        await this.#codex.call('thread/unsubscribe', { threadId: id });
      } else {
        await this.#codex.call(archived ? 'thread/archive' : 'thread/unarchive', { threadId: id });
      }
      this.#drafts.delete(id);
    } finally {
      this.#mutating.delete(id);
      this.#sweepRuns();
    }
  }

  run(id) {
    const run = this.#runs.get(id);
    if (!run) return null;
    const { key, turnId, status, prompt, images, error, notice, promptTimestamp } = run;
    const messages = deduplicateGenerated([...run.items.values()]);
    const pending = !run.unconfirmedFailure && !messages.some((message) => message.role === 'user');
    return {
      key, turnId, status, error, notice, messages, permission: run.approvals?.values().next().value?.view, fileAccess: run.fileAccess,
      prompt: pending ? prompt : undefined,
      images: pending ? images : undefined,
      promptTimestamp: pending ? promptTimestamp : undefined,
    };
  }

  decide(id, key, decision) {
    const run = this.#runs.get(id);
    const approval = run?.approvals?.get(key);
    if (!busy(run) || !approval) throw new HttpError(409, '此文件授权请求已结束。');
    if (!['accept', 'decline'].includes(decision)) throw new HttpError(400, '无效的授权选项。');
    approval.reply(decision);
    run.approvals.delete(key);
    this.emit('changed', id);
  }

  #hasLiveRun(id) {
    const run = this.#runs.get(id);
    return busy(run) && (run.status === 'starting' || this.#subscriptions.get(id)?.confirmed);
  }

  #forgetObservedRun(id, observed) {
    if (observed?.status !== 'inProgress' || this.#runs.get(id) !== observed) return;
    this.#runs.delete(id);
    this.emit('changed', id);
  }

  async follow(id) {
    if (this.#closed) return;
    const watch = this.#watchers.get(id) ?? { checking: false };
    this.#watchers.set(id, watch);
    if (watch.checking || this.#hasLiveRun(id) ||
        this.#mutating.has(id) || this.#drafts.has(id)) return;
    watch.checking = true;
    try {
      const observed = this.#runs.get(id);
      const { thread } = await this.#codex.call('thread/read', { threadId: id, includeTurns: false });
      const version = await historyVersion(thread, (file) => this.#hostPath(file));
      if (this.#watchers.get(id) !== watch || this.#hasLiveRun(id) || this.#mutating.has(id)) return;
      if (watch.version !== version) this.emit('historyChanged', id);
      watch.version = version;
      watch.cwd = thread.cwd;
      if (thread.status?.type !== 'active') {
        if (!this.#subscriptions.get(id)?.confirmed) this.#forgetObservedRun(id, observed);
        const subscription = this.#subscriptions.get(id);
        if (subscription) subscription.needsIdleCheck = false;
        await this.#detach(id);
        return;
      }

      // Browsing an idle transcript must not load a runtime or its MCP servers.
      // Serialize attach/detach with sends so an old unsubscribe cannot cancel a new subscription.
      this.#mutating.add(id);
      try {
        const beforeResume = this.#runs.get(id);
        let resumed = thread;
        if (!this.#subscriptions.get(id)?.confirmed) {
          // Register the attempt first: the server may attach successfully even if its reply times out.
          const pending = { needsIdleCheck: true, confirmed: false };
          this.#subscriptions.set(id, pending);
          ({ thread: resumed } = await this.#codex.call('thread/resume', { threadId: id, excludeTurns: true }));
          if (this.#closed || this.#subscriptions.get(id) !== pending) return;
          pending.needsIdleCheck = false;
          pending.confirmed = true;
        }
        if (!this.#watchers.has(id) && !busy(this.#runs.get(id))) return;
        const current = this.#watchers.get(id);
        if (current) current.cwd = resumed.cwd;
        const subscription = this.#subscriptions.get(id);
        if (subscription) subscription.needsIdleCheck = resumed.status?.type === 'active';
        if (resumed.status?.type !== 'active') this.#forgetObservedRun(id, beforeResume);
        const active = resumed.status?.type === 'active' ? await this.#readActive(id, resumed.cwd) : null;
        if (subscription) subscription.needsIdleCheck = false;
        if (!busy(active) && this.#watchers.has(id)) this.emit('historyChanged', id);
      } finally {
        this.#mutating.delete(id);
        await this.#detach(id).catch(() => {});
      }
    } finally {
      watch.checking = false;
    }
  }

  async release(id) {
    this.#watchers.delete(id);
    await this.#detach(id);
    this.#sweepRuns();
  }

  async #detach(id) {
    const subscription = this.#subscriptions.get(id);
    if (this.#closed || !subscription || busy(this.#runs.get(id)) ||
        this.#drafts.has(id) || this.#mutating.has(id)) return;
    this.#mutating.add(id);
    try {
      if (subscription.needsIdleCheck) {
        // A failed/timed-out send may still have started a turn on the server.
        const { thread } = await this.#codex.call('thread/read', { threadId: id, includeTurns: false });
        if (this.#closed || busy(this.#runs.get(id)) || thread.status?.type === 'active') return;
        subscription.needsIdleCheck = false;
      }
      if (this.#closed) return;
      await this.#codex.call('thread/unsubscribe', { threadId: id });
      if (this.#subscriptions.get(id) === subscription) this.#subscriptions.delete(id);
      if (!this.#watchers.has(id)) this.#forgetObservedRun(id, this.#runs.get(id));
    } finally {
      this.#mutating.delete(id);
      this.#sweepRuns();
    }
  }

  #trackActive(id, turn, cwd) {
    if (this.#closed) return null;
    const existing = this.#runs.get(id);
    if (existing?.turnId === turn.id && !existing.unconfirmedFailure) return existing;
    const messages = projectTurn(turn, this.#imageStore, cwd, undefined, undefined, this.#imageBases(cwd)).messages;
    const run = {
      id, key: randomUUID(), status: 'inProgress', turnId: turn.id, cwd,
      prompt: messages.find((message) => message.role === 'user')?.text ?? '',
      items: new Map(messages.map((message) => [message.id, message])),
    };
    this.#runs.set(id, run);
    this.emit('changed', id);
    return run;
  }

  async #readActive(id, cwd) {
    const observed = this.#runs.get(id);
    const result = await this.#codex.call('thread/turns/list', {
      threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'full',
    });
    const current = this.#runs.get(id);
    // Notifications arriving during the RPC describe newer state than its snapshot.
    if (current !== observed) return busy(current) ? current : null;
    const turn = result.data.find((entry) => entry.status === 'inProgress');
    if (turn) return this.#trackActive(id, turn, cwd);
    if (current === observed && current?.status === 'inProgress' && result.data.length) {
      const completed = result.data.find(entry => entry.id === current.turnId);
      if (completed) this.#finish(current, completed.status);
      else this.#forgetObservedRun(id, observed);
      return null;
    }
    return busy(current) && current.turnId ? current : null;
  }

  async send(id, prompt, images = [], model, fileAccess, reasoningEffort) {
    if (this.#closed) throw new HttpError(503, '会话服务已停止。');
    if (fileAccess != null && !['readOnly', 'workspaceWrite'].includes(fileAccess)) throw new HttpError(400, '无效的文件权限。');
    this.#sweepRuns();
    const existing = this.#runs.get(id);
    if (existing?.status === 'inProgress' && existing.turnId) {
      if (fileAccess) throw new HttpError(409, '下一轮才能应用文件权限。');
      if (model || reasoningEffort) throw new HttpError(409, '这一轮已开始，模型和推理等级可在下一轮调整。');
      throw new HttpError(409, '这一轮已开始。请查看最新对话，再决定是否补充。');
    }
    if (busy(existing) || this.#mutating.has(id)) {
      throw new HttpError(409, '请等待当前操作结束。');
    }
    const run = {
      phone: true, changes: new Map(), approvals: new Map(),
      id, key: randomUUID(), status: 'starting', prompt, promptTimestamp: Date.now(),
      images: images.map(({ src }) => src), items: new Map(), turnId: null, cwd: this.#drafts.get(id)?.cwd,
    };
    // Reserve the operation, not a visible turn. Resume may discover another writer.
    this.#mutating.add(id);
    let submitted = false;
    try {
      const draft = this.#drafts.get(id);
      let currentModel = draft?.model;
      let provider = draft?.modelProvider;
      if (!draft) {
        const pending = { needsIdleCheck: true, confirmed: this.#subscriptions.get(id)?.confirmed ?? false };
        this.#subscriptions.set(id, pending);
        const resumed = await this.#codex.call('thread/resume', { threadId: id, excludeTurns: true });
        const { thread } = resumed;
        if (this.#closed || this.#subscriptions.get(id) !== pending) throw new HttpError(503, '会话服务已断开。');
        pending.needsIdleCheck = false;
        pending.confirmed = true;
        currentModel = thread.model ?? resumed.model;
        provider = thread.modelProvider ?? resumed.modelProvider;
        run.cwd = thread.cwd;
        const watch = this.#watchers.get(id);
        if (watch) {
          watch.cwd = thread.cwd;
        }
        if (thread.status?.type === 'active') {
          const active = await this.#readActive(id, thread.cwd);
          if (!active) throw new HttpError(409, '本轮状态已变化。消息仍在输入框，可以再发送。');
          if (fileAccess) throw new HttpError(409, '下一轮才能应用文件权限。');
          if (model || reasoningEffort) throw new HttpError(409, '这一轮已开始，模型和推理等级可在下一轮调整。');
          throw new HttpError(409, '这一轮已开始。请查看最新对话，再决定是否补充。');
        }
      }
      if (model || reasoningEffort) {
        const available = await this.#modelList(provider);
        const selected = available.get(model || currentModel);
        if (!selected) throw new HttpError(400, '这个模型已不可用，请重新选择。');
        if (reasoningEffort && !selected.supportedReasoningEfforts.includes(reasoningEffort)) {
          throw new HttpError(400, '这个模型不支持所选推理等级，请重新选择。');
        }
      }
      const watch = this.#watchers.get(id);
      if (watch) {
        watch.cwd = run.cwd;
      }
      if (this.#closed) throw new HttpError(503, '会话服务已停止。');
      if (this.#runs.get(id) !== existing) throw new HttpError(409, '本轮状态已变化，请查看最新对话后再发送。');
      const input = turnInput(prompt, images);
      this.#mutating.delete(id);
      submitted = true;
      this.#runs.set(id, run);
      this.emit('changed', id);
      const result = await this.#codex.call('turn/start', {
        ...(fileAccess ? { sandboxPolicy: fileAccess === 'workspaceWrite'
          ? { type: fileAccess, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
          : { type: fileAccess }, approvalPolicy: 'on-request' } : {}),
        threadId: id, input, ...(model ? { model } : {}),
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
      });
      run.fileAccess = fileAccess;
      if (draft && model && model !== draft.model) {
        draft.model = model;
        draft.reasoningEffort = null;
      }
      if (draft && reasoningEffort) draft.reasoningEffort = reasoningEffort;
      run.turnId ??= result.turn.id;
      if (run.status === 'starting') run.status = 'inProgress';
      this.emit('changed', id);
      return { run: this.run(id), modelApplied: Boolean(model), reasoningEffortApplied: Boolean(reasoningEffort) };
    } catch (error) {
      const failure = publicError(error);
      const subscription = this.#subscriptions.get(id);
      if (subscription) subscription.needsIdleCheck = true;
      if (!submitted) this.#mutating.delete(id);
      if (failure.code === 'thread_in_use' && !run.turnId && this.#runs.get(id) === run) {
        this.#runs.delete(id);
        this.emit('changed', id);
      } else if (busy(run) && this.#runs.get(id) === run) {
        run.unconfirmedFailure = true;
        this.#finish(run, 'failed', '未能确认本轮是否已开始，请先刷新会话，避免重复发送。');
      }
      await this.#detach(id).catch(() => {});
      throw error;
    }
  }

  async interrupt(id, expectedRunKey, turnId) {
    const run = this.#runs.get(id);
    if (!run?.turnId || !busy(run) || run.key !== expectedRunKey || run.turnId !== turnId) {
      throw new HttpError(409, '本轮状态已变化，未停止其他任务。');
    }
    let error;
    for (const wait of [0, 150, 400, 750]) {
      if (wait) await delay(wait);
      if (!busy(run) || this.#runs.get(id) !== run || run.turnId !== turnId) return;
      try {
        await this.#codex.call('turn/interrupt', { threadId: id, turnId: run.turnId });
        return;
      } catch (failure) {
        if (!(failure instanceof RpcError)) throw failure;
        // A resumed turn can acquire its interrupt handle just after turn/start replies.
        error = failure;
      }
    }
    throw error;
  }

  async steer(id, expectedTurnId, prompt, images = []) {
    if (this.#closed) throw new HttpError(503, '会话服务已停止。');
    const run = this.#runs.get(id);
    const retry = new HttpError(409, '本轮状态已变化。消息仍在输入框，可以再发送。');
    if (!expectedTurnId || (run?.turnId === expectedTurnId && !busy(run)) ||
        (busy(run) && run.turnId && run.turnId !== expectedTurnId)) throw retry;
    try {
      // History can reach the phone before its live subscription. The server
      // checks expectedTurnId atomically, even when this client has no run yet.
      await this.#codex.call('turn/steer', {
        threadId: id,
        expectedTurnId,
        input: turnInput(prompt, images),
      });
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      const failure = publicError(error);
      if (failure.code === 'thread_in_use') throw failure;
      if (this.#runs.get(id) !== run || (run && !busy(run)) ||
          /expected active turn id|no active turn|not loaded|thread not found/i.test(error.message)) throw retry;
      throw new HttpError(409, '当前阶段无法追加指令。可以等本轮结束，或停止本轮后再发送。');
    }
  }

  #onNotification(method, params) {
    const phoneRun = this.#runs.get(params?.threadId);
    if (phoneRun?.phone && busy(phoneRun)) {
      if (method === 'item/started' && params.item?.type === 'fileChange' && (!phoneRun.turnId || phoneRun.turnId === params.turnId)) {
        phoneRun.changes.set(params.item.id, (params.item.changes ?? []).map(change => change.path));
      }
      if (method === 'serverRequest/resolved') {
        for (const [key, approval] of phoneRun.approvals) {
          if (approval.requestId === params.requestId) phoneRun.approvals.delete(key);
        }
        this.emit('changed', phoneRun.id);
      }
    }
    if (!['turn/started', 'item/agentMessage/delta', 'item/completed', 'turn/completed'].includes(method)) return;
    const id = params?.threadId;
    const subscribed = this.#subscriptions.get(id);
    if (subscribed) subscribed.confirmed = true;
    let run = this.#runs.get(id);
    if (!busy(run) && method === 'turn/started' && (this.#watchers.has(id) || this.#subscriptions.has(id))) {
      run = this.#trackActive(id, params.turn, this.#watchers.get(id)?.cwd ?? run?.cwd);
    }
    if (!busy(run)) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (!turnId || (run.turnId && turnId !== run.turnId)) return;
    run.turnId = turnId;
    if (method === 'turn/started') run.status = 'inProgress';
    if (method === 'item/agentMessage/delta') {
      const existing = run.items.get(params.itemId);
      const rawText = (existing?._rawText ?? existing?.text ?? '') + params.delta;
      const prepared = prepareMessageContent(rawText, this.#imageStore, { bases: this.#imageBases(run.cwd) });
      const timestamp = existing?.timestamp ?? Date.now();
      run.items.set(params.itemId, {
        id: params.itemId,
        role: 'assistant',
        text: prepared.text,
        ...(prepared.imageSources ? { imageSources: prepared.imageSources } : {}),
        _rawText: rawText,
        timestamp,
      });
    }
    if (method === 'item/completed') {
      const item = projectMessage(params.item, this.#imageStore, run.cwd, this.#imageBases(run.cwd));
      if (item) run.items.set(item.id, { ...item, timestamp: params.completedAtMs ?? Date.now() });
    }
    if (method === 'turn/completed') {
      this.#drafts.delete(run.id);
      const error = params.turn.status === 'failed'
        ? '这一轮未完成。请在电脑端检查模型、第三方 API 配置和余额。'
        : undefined;
      this.#finish(run, params.turn.status, error);
      const subscription = this.#subscriptions.get(run.id);
      if (subscription) subscription.needsIdleCheck = false;
      void this.#detach(run.id).catch(() => {});
      return;
    }
    this.emit('changed', run.id);
  }

  #finish(run, status, error) {
    if (this.#closed) return;
    run.status = status;
    run.error = error;
    run.approvals?.clear();
    run.changes?.clear();
    run.finishedAt = Date.now();
    this.emit('changed', run.id);
    this.#sweepRuns();
  }
}

export function publicError(error) {
  if (error instanceof HttpError) return error;
  if (error instanceof RpcError) {
    if (/already has (?:an active|a live local) writer/i.test(error.message)) {
      return new HttpError(409, '另一个 Codex 正在使用这条会话。请等电脑任务结束后，在 sanRelay 点「重启 Codex」。看到「共享 Codex 已连接」后，回到原会话发送草稿。', 'thread_in_use');
    }
    if (/not found|no rollout file|unknown thread/i.test(error.message)) {
      return new HttpError(404, '找不到此会话，请刷新列表。');
    }
    return new HttpError(502, 'Codex 操作未完成，请检查电脑端配置后刷新会话。');
  }
  return new HttpError(500, '服务暂时无法处理此请求。');
}

function decodeCompositeCursor(cursor) {
  if (!cursor) return {};
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid cursor');
    return parsed;
  } catch {
    throw new HttpError(400, '会话列表位置无效。');
  }
}

function encodeCompositeCursor(state) {
  return Object.keys(state).length ? Buffer.from(JSON.stringify(state), 'utf8').toString('base64url') : null;
}

export class CodexRouter extends EventEmitter {
  #host;
  #wslProvider;
  #imageStore;
  #createWslClient;
  #policy;
  #wslBackends = new Map();
  #threadOwners = new Map();
  #closed = false;

  constructor({
    host = null,
    wslProvider = null,
    imageStore,
    createWslClient = (distro, executable, workspace) => new WslCodex(distro, executable, workspace),
    policy = {},
  } = {}) {
    super();
    this.#host = host;
    this.#wslProvider = wslProvider;
    this.#imageStore = imageStore;
    this.#createWslClient = createWslClient;
    this.#policy = policy;
    if (host) this.#bind(host);
  }

  #bind(backend) {
    backend.on('changed', (id) => this.emit('changed', id));
    backend.on('historyChanged', (id) => this.emit('historyChanged', id));
  }

  async #ensureWsl() {
    if (this.#closed || !this.#wslProvider) return [];
    const distros = await this.#wslProvider().catch(() => []);
    const active = [];
    const available = new Set();
    for (const info of distros) {
      if (!info?.codexPath || !info.distro || !info.home) continue;
      available.add(info.distro);
      let entry = this.#wslBackends.get(info.distro);
      if (!entry || entry.codexPath !== info.codexPath || entry.home !== info.home) {
        if (entry) {
          entry.conversations.close();
          entry.client.close();
        }
        const client = this.#createWslClient(info.distro, info.codexPath, info.home);
        const conversations = new Conversations(client, info.home, this.#imageStore, {
          ...this.#policy,
          distro: info.distro,
          homeDir: info.uncHome,
          allowAnyExistingCwd: true,
        });
        this.#bind(conversations);
        entry = { ...info, client, conversations };
        this.#wslBackends.set(info.distro, entry);
      }
      active.push(entry);
    }
    for (const [distro, entry] of this.#wslBackends) {
      if (available.has(distro)) continue;
      this.#dropWslEntry(distro, entry);
    }
    return active;
  }

  #dropWslEntry(distro, entry) {
    entry.conversations.close();
    entry.client.close();
    this.#wslBackends.delete(distro);
    for (const [id, owner] of this.#threadOwners) {
      if (owner === entry.conversations) this.#threadOwners.delete(id);
    }
  }

  closeWsl() {
    for (const [distro, entry] of [...this.#wslBackends]) {
      this.#dropWslEntry(distro, entry);
    }
  }

  async #backends() {
    const wsl = await this.#ensureWsl();
    return [
      ...(this.#host ? [{ key: 'host', backend: this.#host }] : []),
      ...wsl.map(entry => ({ key: 'wsl:' + entry.distro, backend: entry.conversations, wsl: entry })),
    ];
  }

  async hasAny() {
    return (await this.#backends()).length > 0;
  }

  async wslDistros() {
    const wsl = await this.#ensureWsl();
    return wsl.map(({ distro, home }) => ({ distro, home }));
  }

  async list(archived, limit = 20, cursor = null) {
    const entries = await this.#backends();
    if (!entries.length) throw new HttpError(503, '电脑上未配置 Codex。', 'codex_unavailable');
    const paged = cursor !== null;
    const states = paged ? decodeCompositeCursor(cursor) : {};
    const active = entries.filter(({ key }) => !paged || !states[key]?.done);
    const settled = await Promise.allSettled(active.map(async ({ key, backend }) => {
      const state = paged ? (states[key] ?? { c: '', skip: 0 }) : { c: null, skip: 0 };
      const skip = Number.isSafeInteger(state.skip) && state.skip > 0 ? state.skip : 0;
      const result = await backend.list(archived, limit + skip, paged ? (state.c ?? '') : null);
      return { key, backend, result, state, skip };
    }));
    const succeeded = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
    if (!succeeded.length) {
      const firstError = settled.find(r => r.status === 'rejected')?.reason;
      throw firstError ?? new HttpError(503, '无法读取 Codex 会话。');
    }

    const candidates = [];
    for (const item of succeeded) {
      const slice = item.result.threads.slice(item.skip);
      for (let i = 0; i < slice.length; i++) {
        candidates.push({ thread: slice[i], owner: item, localIndex: i });
      }
    }
    candidates.sort((a, b) => b.thread.updatedAt - a.thread.updatedAt);

    const seen = new Set();
    const threads = [];
    const consumed = new Map(succeeded.map(item => [item.key, 0]));
    for (const candidate of candidates) {
      if (threads.length >= limit) break;
      consumed.set(candidate.owner.key, candidate.localIndex + 1);
      if (seen.has(candidate.thread.id)) continue;
      seen.add(candidate.thread.id);
      this.#threadOwners.set(candidate.thread.id, candidate.owner.backend);
      threads.push(candidate.thread);
    }

    let nextCursor = null;
    if (paged) {
      const nextStates = {};
      for (const { key } of entries) {
        if (states[key]?.done) {
          nextStates[key] = { done: true };
          continue;
        }
        const item = succeeded.find(s => s.key === key);
        if (!item) {
          if (states[key]) nextStates[key] = states[key];
          continue;
        }
        const used = consumed.get(key) ?? 0;
        const available = Math.max(0, item.result.threads.length - item.skip);
        if (used < available) {
          nextStates[key] = { c: item.state.c ?? '', skip: item.skip + used };
        } else if (item.result.nextCursor) {
          nextStates[key] = { c: item.result.nextCursor, skip: 0 };
        } else {
          nextStates[key] = { done: true };
        }
      }
      const hasMore = Object.values(nextStates).some(s => !s.done);
      nextCursor = hasMore ? encodeCompositeCursor(nextStates) : null;
    }

    const hostWorkspace = succeeded.find(s => s.key === 'host')?.result.workspace ?? succeeded[0].result.workspace;
    return { threads, workspace: hostWorkspace, ...(paged && { nextCursor }) };
  }

  async projects() {
    const entries = await this.#backends();
    const settled = await Promise.allSettled(entries.map(({ backend }) => backend.projects()));
    return settled.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
  }

  async create(cwd, projectId, fileAccess) {
    await this.#ensureWsl();
    let targetBackend = this.#host;
    let targetProjectId = projectId;
    if (projectId?.startsWith('wsl:')) {
      const rest = projectId.slice(4);
      const colon = rest.indexOf(':');
      const distro = colon >= 0 ? rest.slice(0, colon) : rest;
      const entry = this.#wslBackends.get(distro);
      if (!entry) throw new HttpError(404, '找不到所选 WSL 环境，请刷新后重试。');
      targetBackend = entry.conversations;
      targetProjectId = colon >= 0 ? projectId : undefined;
    } else if (!targetBackend && cwd) {
      const wslEntry = [...this.#wslBackends.values()].find(entry => Boolean(hostToWslPath(cwd, entry.distro)));
      if (wslEntry) targetBackend = wslEntry.conversations;
    }
    if (!targetBackend) throw new HttpError(503, '电脑上未配置 Codex。', 'codex_unavailable');
    const thread = await targetBackend.create(cwd, targetProjectId, fileAccess);
    this.#threadOwners.set(thread.id, targetBackend);
    return thread;
  }

  async #ownerFor(id) {
    const cached = this.#threadOwners.get(id);
    if (cached) return cached;
    const entries = await this.#backends();
    for (const { backend } of entries) {
      if (backend.run(id)) {
        this.#threadOwners.set(id, backend);
        return backend;
      }
    }
    let lastError;
    for (const { backend } of entries) {
      try {
        await backend.read(id, null, true);
        this.#threadOwners.set(id, backend);
        return backend;
      } catch (error) {
        if (publicError(error).status !== 404) lastError = error;
      }
    }
    throw lastError ?? new HttpError(404, '找不到此会话，请刷新列表。');
  }

  run(id) {
    return this.#threadOwners.get(id)?.run(id) ?? null;
  }

  async read(id, cursor, latestOnly = false) {
    const owner = await this.#ownerFor(id);
    return owner.read(id, cursor, latestOnly);
  }

  async models(id) {
    const owner = await this.#ownerFor(id);
    return owner.models(id);
  }

  async send(id, prompt, images = [], model, fileAccess, reasoningEffort) {
    const owner = await this.#ownerFor(id);
    return owner.send(id, prompt, images, model, fileAccess, reasoningEffort);
  }

  async steer(id, expectedTurnId, prompt, images = []) {
    const owner = await this.#ownerFor(id);
    return owner.steer(id, expectedTurnId, prompt, images);
  }

  async interrupt(id, expectedRunKey, turnId) {
    const owner = await this.#ownerFor(id);
    return owner.interrupt(id, expectedRunKey, turnId);
  }

  decide(id, key, decision) {
    const owner = this.#threadOwners.get(id);
    if (!owner) throw new HttpError(409, '此文件授权请求已结束。');
    return owner.decide(id, key, decision);
  }

  async rename(id, name) {
    const owner = await this.#ownerFor(id);
    return owner.rename(id, name);
  }

  async archive(id, archived) {
    const owner = await this.#ownerFor(id);
    return owner.archive(id, archived);
  }

  async follow(id) {
    const owner = await this.#ownerFor(id).catch(() => null);
    if (!owner) return;
    return owner.follow(id);
  }

  async release(id) {
    const owner = this.#threadOwners.get(id);
    if (!owner) return;
    return owner.release(id);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#host?.close();
    for (const entry of this.#wslBackends.values()) {
      entry.conversations.close();
      entry.client.close();
    }
    this.#wslBackends.clear();
    this.#threadOwners.clear();
  }
}

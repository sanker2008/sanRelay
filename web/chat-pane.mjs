import { messageMarkdown } from './message-markdown.mjs';

let markdown;
let markdownRequest;
const renderedMessages = new WeakMap();
const modelChoices = new Map();
const effortLabels = new Map(Object.entries({
  none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极致',
}));
const effortLabel = (value) => effortLabels.get(value) ?? value;
const imageLimit = 3 * 1024 * 1024;
const imageType = /^image\/(jpeg|png|webp)$/;
const directUploadImageType = /^image\/(jpeg|png|webp|gif)$/i;
const imageFileExtension = /\.(?:png|jpe?g|jfif|jpe|webp|gif|bmp|avif|heic|heif|tif|tiff|svg|ico)$/i;
const isImageFile = (file) => file.type ? file.type.startsWith('image/') : imageFileExtension.test(file.name || '');
const messageClock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const messageDateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const isRunning = (run) => run?.status === 'starting' || run?.status === 'inProgress';
const threadPath = (id, action = '') => '/api/threads/' + id + (action ? '/' + action : '');
const draftPrefix = 'codex-link.draft:' + location.pathname + ':';
const memoryDrafts = new Map();
const imageCacheLimit = 32 * 1024 * 1024;
const maxConcurrentImageLoads = 4;
const retryImageDelays = [800, 2000, 4500];
const cachedImages = new Map();
const pendingImages = new Map();
const imageLoadQueue = [];
let activeImageLoads = 0;
let cachedImageBytes = 0;
let imageRequests = new AbortController();

export function clearImageCache() {
  imageRequests.abort();
  imageRequests = new AbortController();
  imageLoadQueue.length = 0;
  pendingImages.clear();
  cachedImages.clear();
  cachedImageBytes = 0;
}

function pumpImageQueue() {
  while (activeImageLoads < maxConcurrentImageLoads && imageLoadQueue.length) {
    const task = imageLoadQueue.shift();
    if (task.signal.aborted) {
      task.reject(new DOMException('Aborted', 'AbortError'));
      continue;
    }
    activeImageLoads++;
    void task.run().then(task.resolve, task.reject).finally(() => {
      activeImageLoads--;
      pumpImageQueue();
    });
  }
}

function enqueueImageLoad(src, signal, priority, run) {
  return new Promise((resolve, reject) => {
    const entry = { src, signal, priority, run, resolve, reject };
    if (priority) imageLoadQueue.unshift(entry);
    else imageLoadQueue.push(entry);
    pumpImageQueue();
  });
}

async function fetchImageWithRetry(src, signal) {
  let lastError;
  for (let attempt = 0; attempt <= retryImageDelays.length; attempt++) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const response = await fetch(src, { signal });
      if (response.ok) {
        const blob = await response.blob();
        if (!blob.size || !/^image\/(jpeg|png|gif|webp)$/i.test(blob.type)) {
          throw new Error('Invalid image response');
        }
        return blob;
      }
      if (![429, 502, 503, 504].includes(response.status) || attempt === retryImageDelays.length) {
        throw new Error('Image request failed: ' + response.status);
      }
      lastError = new Error('Image request failed: ' + response.status);
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError' || attempt === retryImageDelays.length ||
          error?.message === 'Invalid image response') {
        throw error;
      }
      lastError = error;
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, retryImageDelays[attempt]);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  throw lastError;
}

async function downloadImage(src, signal) {
  const blob = await fetchImageWithRetry(src, signal);
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  // Budget for the encoded string, including browsers using two bytes per character.
  const bytes = data.length * 2;
  if (!signal.aborted && bytes <= imageCacheLimit) {
    while (cachedImageBytes + bytes > imageCacheLimit || cachedImages.size >= 256) {
      const oldest = cachedImages.keys().next().value;
      cachedImageBytes -= cachedImages.get(oldest).length * 2;
      cachedImages.delete(oldest);
    }
    cachedImages.set(src, data);
    cachedImageBytes += bytes;
  }
  return data;
}

async function loadMessageImage(image, src, priority = false) {
  if (!src.startsWith('./api/images/')) {
    image.src = src;
    return;
  }
  image.addEventListener('error', () => {
    const invalid = cachedImages.get(src);
    if (invalid && image.getAttribute('src') === invalid) {
      cachedImageBytes -= invalid.length * 2;
      cachedImages.delete(src);
    }
  }, { once: true });
  const cached = cachedImages.get(src);
  if (cached) {
    cachedImages.delete(src);
    cachedImages.set(src, cached);
    image.src = cached;
    return;
  }
  const signal = imageRequests.signal;
  try {
    let request = pendingImages.get(src);
    if (!request) {
      request = enqueueImageLoad(src, signal, priority, () => downloadImage(src, signal)).finally(() => {
        if (!signal.aborted) pendingImages.delete(src);
      });
      pendingImages.set(src, request);
    } else if (priority) {
      const idx = imageLoadQueue.findIndex((item) => item.src === src);
      if (idx > 0) {
        const [item] = imageLoadQueue.splice(idx, 1);
        imageLoadQueue.unshift(item);
      }
    }
    const data = await request;
    if (!signal.aborted && image.isConnected) image.src = data;
  } catch {
    if (!signal.aborted && image.isConnected) image.dispatchEvent(new Event('error'));
  }
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', './icons.svg#' + name);
  svg.append(use);
  return svg;
}

function folderName(path) {
  if (path === '/') return '/';
  return path?.split(/[\\/]/).filter(Boolean).at(-1) ?? '本机';
}

function conversationMessages(turns, status) {
  const messages = turns.flatMap((turn) => turn.messages);
  if (!status) return messages;
  const saved = turns.find((turn) => turn.id === status.turnId);
  if (saved && saved.status !== 'inProgress' && !isRunning(status)) return messages;
  if ((status.prompt || status.images?.length) && !saved?.messages.some((message) => message.role === 'user') &&
      !status.messages.some((message) => message.role === 'user')) {
    messages.push({ role: 'user', text: status.prompt, images: status.images, timestamp: status.promptTimestamp });
  }
  const indexes = new Map(messages.map((message, i) => [message.id, i]));
  for (const message of status.messages) {
    const index = indexes.get(message.id);
    if (index === undefined) {
      messages.push(message);
      continue;
    }
    const savedMessage = messages[index];
    messages[index] = (message.timestamp == null || message.approximateTime) &&
      savedMessage.timestamp != null && !savedMessage.approximateTime
      ? { ...message, timestamp: savedMessage.timestamp, approximateTime: false }
      : message;
  }
  return messages;
}

// On plain HTTP LAN connections the Clipboard API may be absent. Keep the
// selection inside the active modal, since other elements are inert.
function copySelection(text, host) {
  const previous = document.activeElement;
  const input = element('textarea', 'copy-buffer');
  input.readOnly = true;
  input.value = text;
  host.append(input);
  try {
    input.focus({ preventScroll: true });
    input.select();
    input.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    input.remove();
    previous?.focus({ preventScroll: true });
  }
}

function rowDate(timestamp) {
  const date = new Date(timestamp * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', date.toDateString() === new Date().toDateString()
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric' }).format(date);
}

function encodeImage(canvas, type) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));
}

async function compressImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('无法读取这张图片，请重新选择。');
  }
  const canvas = document.createElement('canvas');
  try {
    const context = canvas.getContext('2d');
    let scale = Math.min(1, 3072 / Math.max(bitmap.width, bitmap.height));
    let supportsWebp = true;
    for (let attempt = 0; attempt < 6; attempt++, scale *= 0.8) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (supportsWebp) {
        const compressed = await encodeImage(canvas, 'image/webp');
        if (compressed && imageType.test(compressed.type) && compressed.size <= imageLimit) return compressed;
        if (compressed?.type === 'image/webp') continue;
        supportsWebp = false;
      }

      // JPEG has no alpha. Composite transparent pixels on white.
      context.globalCompositeOperation = 'destination-over';
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      const compressed = await encodeImage(canvas, 'image/jpeg');
      if (compressed?.type === 'image/jpeg' && compressed.size <= imageLimit) return compressed;
    }
    throw new Error('图片压缩后仍超过 3 MB，请裁剪后重试。');
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

async function readAttachment(file) {
  const image = directUploadImageType.test(file.type) && file.size <= imageLimit ? file : await compressImage(file);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, url: reader.result });
    reader.onerror = () => reject(new Error('读取图片失败，请重试。'));
    reader.readAsDataURL(image);
  });
}

export function mountChatPane(root, provider, api, navigate) {
  const isAgy = provider === 'antigravity';
  const agent = isAgy ? 'Antigravity' : 'Codex';
  const listPath = isAgy ? '/api/threads/antigravity' : '/api/threads';
  const nodes = new Map();
  for (const node of root.querySelectorAll('[data-ui]')) {
    const name = node.dataset.ui;
    nodes.set(name, node);
    node.id = provider + '-' + name;
  }
  for (const field of ['for', 'aria-controls', 'aria-labelledby', 'aria-describedby']) {
    for (const node of root.querySelectorAll('[' + field + ']')) {
      node.setAttribute(field, node.getAttribute(field).split(' ').map(name => provider + '-' + name).join(' '));
    }
  }
  const $ = (name) => nodes.get(name);
  root.dataset.provider = provider;
  root.setAttribute('aria-labelledby', $('agent-name').id);
  $('agent-name').textContent = agent;
  $('new-dialog').querySelector('h2').textContent = '新建 ' + agent + ' 会话';
  $('list-sources').hidden = !isAgy;
  if (isAgy) $('archived').remove();
  $('manage-fields').hidden = $('manage-save').hidden = $('archive-action').hidden = isAgy;
  $('new-file-access').hidden = root.querySelector('label[for="' + $('new-file-access').id + '"]').hidden = isAgy;
  $('name').disabled = $('file-access').disabled = isAgy;
  if (isAgy) $('manage-close').textContent = '关闭';
  let listSource = 'desktop';
  const sourcePreference = 'codex-link.agy-list-source';
  if (isAgy) {
    try { if (localStorage.getItem(sourcePreference) === 'cli') listSource = 'cli'; } catch {}
    for (const source of ['desktop', 'cli']) {
      const button = $(source + '-source');
      button.setAttribute('aria-pressed', String(source === listSource));
      button.addEventListener('click', () => {
        if (source === listSource) return;
        setListSource(source);
        void refreshList().catch(() => {});
      });
    }
  }

  function setListSource(source) {
    listSource = source;
    try { localStorage.setItem(sourcePreference, source); } catch {}
    for (const kind of ['desktop', 'cli']) {
      $(kind + '-source').setAttribute('aria-pressed', String(source === kind));
    }
    resetList();
  }
  let connected = false;
  let paused = false;

  function messageError(error) {
    return isAgy && error.code === 'agy_proxy_unavailable'
      ? '电脑未能确认 Antigravity 仅通过代理联网，消息未发送。' : error.message;
  }

  function historyError(error) {
    return isAgy && error.code === 'agy_history_unavailable'
      ? '此会话的历史暂无法在手机查看。' : error.message;
  }

  const recentLimit = $('recent-limit');
  const recentLimitPreference = 'codex-link.recent-limit';
  try {
    const saved = localStorage.getItem(recentLimitPreference + '.' + provider) ?? localStorage.getItem(recentLimitPreference);
    if ([...recentLimit.options].some((option) => option.value === saved)) recentLimit.value = saved;
  } catch {}
  const state = {
    archived: false, threads: [], projects: [], wsl: [], desktop: null, workspace: '', selected: null, turns: [],
    cursor: null, events: null, reconnect: null, run: null, selection: 0, refreshing: 0, conversationRequest: null,
    sending: false, stopping: false, steered: false, chatLoading: false, readingImages: false, attachments: [],
  };
  // Keep image data in this pane only, never in localStorage or across sign-outs.
  const sendingThreads = new Map();
  const imageDrafts = new Map();
  const sendErrors = new Map();
  let runVersion = 0;
  function readDraft(id) {
    if (memoryDrafts.has(id)) return memoryDrafts.get(id);
    try { return localStorage.getItem(draftPrefix + id) ?? ''; } catch { return ''; }
  }
  function writeDraft(id, value) {
    const hadText = Boolean(readDraft(id).trim());
    try {
      if (value) localStorage.setItem(draftPrefix + id, value);
      else localStorage.removeItem(draftPrefix + id);
      memoryDrafts.delete(id);
    } catch { memoryDrafts.set(id, value); }
    if (hadText !== Boolean(value.trim())) renderList();
  }
  window.addEventListener('storage', ({ key }) => {
    if (key === null || key.startsWith(draftPrefix)) renderList();
  });
  function clearSendError() {
    const id = state.selected?.id;
    if ($('chat-error').textContent === sendErrors.get(id)) $('chat-error').textContent = '';
    sendErrors.delete(id);
  }
  $('message').addEventListener('input', () => {
    clearSendError();
    if (state.selected) writeDraft(state.selected.id, $('message').value);
  });
  let projectLoad = 0;
  let modelLoad = 0;
  const thumbnailObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
    if (document.hidden || paused) return;
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      thumbnailObserver.unobserve(target);
      const image = target.querySelector('img[data-thumbnail]');
      if (image) {
        void loadMessageImage(image, image.dataset.thumbnail);
        delete image.dataset.thumbnail;
      }
    }
  }, { root: $('transcript'), rootMargin: '96px 0px' }) : null;

  function setThreadRun(run) {
    runVersion++;
    state.run = run;
    const thread = state.threads.find(entry => entry.id === state.selected?.id);
    if (!thread || !run) return;
    const running = isRunning(run);
    if ((thread.status === 'active') === running) return;
    thread.status = running ? 'active' : 'idle';
    renderList();
  }

  function sourceBadge(thread) {
    if (thread.wsl) {
      return { kind: 'wsl', label: isAgy && thread.desktop ? 'WSL 桌面' : 'WSL' };
    }
    if (!isAgy) return null;
    const kind = thread.desktop ? 'desktop' : thread.source;
    const labels = { desktop: '桌面', cli: 'CLI', ide: 'IDE' };
    if (!Object.hasOwn(labels, kind)) return null;
    return { kind, label: labels[kind] };
  }

  const viewKey = 'codex-link.list-view:' + location.pathname + ':' + provider;
  const viewOptions = [...$('view-dialog').querySelectorAll('[data-mode]')];
  let listMode = 'project';
  let listPages = [];
  let listProjects;
  let catalogRequest;
  try {
    const saved = localStorage.getItem(viewKey);
    if (saved !== 'archived' && viewOptions.some(button => button.dataset.mode === saved)) listMode = saved;
  } catch {}

  function syncListView() {
    recentLimit.hidden = state.archived;
    const mode = state.archived ? 'archived' : listMode;
    for (const button of viewOptions) {
      const selected = button.dataset.mode === mode;
      button.setAttribute('aria-pressed', String(selected));
      if (!selected) continue;
      $('list-view').title = '切换列表视图：' + button.textContent;
      $('list-view').setAttribute('aria-label', $('list-view').title);
      $('list-view').replaceChildren(button.querySelector('svg').cloneNode(true), element('span', '', button.textContent));
      if (!isAgy) $('list-view').append(icon('chevron-right'));
    }
  }
  $('list-view').addEventListener('click', () => {
    $('view-dialog').showModal();
    $('view-dialog').querySelector('[aria-pressed="true"]').focus();
  });
  for (const button of viewOptions) {
    button.append(icon('check'));
    button.addEventListener('click', () => {
      $('view-dialog').close();
      if (button.getAttribute('aria-pressed') === 'true') return;
      const archived = button.dataset.mode === 'archived';
      if (!archived) {
        listMode = button.dataset.mode;
        try { localStorage.setItem(viewKey, listMode); } catch {}
      }
      if (archived !== state.archived) {
        navigate(provider, { archived }, false);
        void switchList(archived).catch(() => {});
        return;
      }
      syncListView();
      $('threads').scrollTop = 0;
      renderList();
      loadListProjects();
    });
  }

  // A missing project catalog must never block access to conversations.
  function loadListProjects(force = false) {
    if (state.archived || listMode !== 'project' || catalogRequest || (!force && listProjects)) return;
    const request = api(isAgy ? '/api/projects/antigravity' : '/api/projects');
    catalogRequest = request;
    void request.then(({ projects }) => {
      if (request !== catalogRequest) return;
      listProjects = projects ?? [];
      if (state.threads.length && listMode === 'project') renderList();
    }).catch(() => {}).finally(() => {
      if (request === catalogRequest) catalogRequest = null;
    });
  }

  function projectGroups(rows) {
    const ids = new Map();
    const roots = new Map();
    for (const project of listProjects ?? []) {
      ids.set(project.id, project);
      for (const path of project.roots ?? []) {
        const key = normalizeDirKey(path);
        // A shared directory is ambiguous without an explicit project ID.
        roots.set(key, roots.has(key) && roots.get(key) !== project ? null : project);
      }
    }
    const groups = new Map();
    const names = new Map();
    const ungrouped = [];
    for (const row of rows) {
      const { cwd, projectId } = row.thread;
      const dir = cwd && normalizeDirKey(cwd);
      const project = projectId ? ids.get(projectId) : roots.get(dir);
      const id = projectId || project?.id;
      if (!id) {
        ungrouped.push(row);
        continue;
      }
      const key = 'project:' + id;
      if (!groups.has(key)) {
        const name = project?.name;
        const label = name ? (projectPath(name) ? folderName(name) : name) : cwd ? folderName(cwd) : id;
        const detail = (name && projectPath(name) ? name : '') || project?.roots?.[0] || cwd || id;
        const group = { key, label, detail, rows: [] };
        const previous = names.get(label);
        if (previous) previous.ambiguous = group.ambiguous = true;
        names.set(label, group);
        groups.set(key, group);
      }
      groups.get(key).rows.push(row);
    }
    // Insertion order follows the first (active or most recent) conversation.
    return ungrouped.length
      ? [...groups.values(), { key: 'other', label: '未分组', rows: ungrouped }]
      : [...groups.values()];
  }

  function threadRow({ thread, draft, active }, mode) {
    const button = element('button', 'thread');
    button.type = 'button';
    button.dataset.threadId = thread.id;
    button.setAttribute('aria-current', String(state.selected?.id === thread.id));
    const title = element('span', 'thread-title', thread.title);
    if (draft && (mode !== 'status' || active)) title.prepend(element('span', 'thread-draft', '草稿'));
    const sub = element('span', 'thread-sub');
    const source = sourceBadge(thread);
    if (source && (mode !== 'project' || source.kind === 'ide' || source.kind === 'wsl')) {
      const tag = element('span', 'thread-source', source.label);
      tag.dataset.source = source.kind;
      sub.append(tag);
    }
    if (mode !== 'project') sub.append(element('span', 'thread-project', folderName(thread.cwd)));
    if (mode !== 'project' || !active) sub.append(element('time', '', rowDate(thread.updatedAt)));
    if (active && mode !== 'status') sub.append(element('span', 'thread-running', '执行中'));
    const arrow = icon('chevron-right');
    arrow.classList.add('thread-chevron');
    button.append(title, sub, arrow);
    return button;
  }

  const collapsed = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(viewKey + ':collapsed'));
    if (Array.isArray(saved)) for (const key of saved) collapsed.add(key);
  } catch {}

  function groupSection(group, mode) {
    const key = listSource + ':' + group.key;
    const block = element('section', 'thread-group');
    const heading = element('button', 'group-heading');
    heading.type = 'button';
    heading.dataset.group = key;
    const name = element('span', 'group-name', group.label);
    if (group.ambiguous && group.detail) name.append(element('small', '', group.detail));
    heading.append(icon('chevron-right'), name);
    if (mode === 'project' && group.rows[0].active) {
      const running = group.rows.filter(row => row.active).length;
      heading.append(element('span', 'thread-running', running + ' 条执行中'));
    }
    const count = element('span', 'group-count', String(group.rows.length));
    count.title = '已加载 ' + group.rows.length + ' 条会话';
    heading.append(count);
    const body = element('div', 'group-threads');
    function expand(open) {
      heading.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
      if (open && !body.childElementCount) body.append(...group.rows.map(row => threadRow(row, mode)));
    }
    expand(!collapsed.has(key));
    heading.addEventListener('click', () => {
      if (body.hidden) collapsed.delete(key);
      else collapsed.add(key);
      expand(body.hidden);
      try { localStorage.setItem(viewKey + ':collapsed', JSON.stringify([...collapsed])); } catch {}
    });
    block.append(heading, body);
    return block;
  }

  function renderList() {
    const focused = document.activeElement?.dataset;
    const mode = state.archived ? 'recent' : listMode;
    const visible = !state.archived && mode === 'recent' ? state.threads.slice(0, Number(recentLimit.value)) : state.threads;
    const rows = visible.map(thread => ({ thread, active: thread.status === 'active',
      draft: Boolean(readDraft(thread.id).trim() || imageDrafts.has(thread.id)) }));
    if (!state.archived) rows.sort((a, b) => Number(b.active) - Number(a.active) || b.thread.updatedAt - a.thread.updatedAt);
    const container = $('thread-rows');
    container.dataset.mode = mode;
    $('more-threads').hidden = mode === 'recent' || !listPages.at(-1)?.nextCursor;
    if (!rows.length) {
      container.replaceChildren(element('p', 'empty', listPending ? '正在读取会话…' : state.archived ? '暂无归档会话' : '暂无会话'));
    } else if (mode === 'recent') {
      container.replaceChildren(...rows.map(row => threadRow(row, mode)));
    } else {
      const groups = mode === 'project' ? projectGroups(rows) : [
        { key: 'active', label: '执行中', rows: rows.filter(row => row.active) },
        { key: 'draft', label: '有草稿', rows: rows.filter(row => !row.active && row.draft) },
        { key: 'idle', label: '空闲', rows: rows.filter(row => !row.active && !row.draft) },
      ];
      container.replaceChildren(...groups.filter(group => group.rows.length).map(group => groupSection(group, mode)));
    }
    if (focused?.threadId || focused?.group) {
      const field = focused.threadId ? 'threadId' : 'group';
      [...container.querySelectorAll('button')].find(row => row.dataset[field] === focused[field])?.focus({ preventScroll: true });
    }
  }

  function resetList() {
    listPages = [];
    state.threads = [];
    $('list-error').textContent = '';
    $('more-threads').hidden = true;
    $('threads').scrollTop = 0;
  }

  let listPending = false;
  async function refreshList(background = false, more = false) {
    if (background && listPending) return;
    if (more && !listPages.at(-1)?.nextCursor) return;
    listPending = true;
    const seq = ++state.refreshing;
    const path = listPath + '?' + (state.archived ? 'archived=1' : 'limit=' + recentLimit.value) +
      (isAgy ? '&source=' + listSource : '');
    if (!background && !more) loadListProjects();
    const next = $('more-threads');
    next.disabled = more;
    next.textContent = more ? '正在加载…' : '加载更多会话';
    if (!state.threads.length) renderList();
    let changed = false;
    try {
      // Poll just the first page unless it changes. Foreground refreshes
      // revalidate the whole loaded window using fresh continuation cursors.
      const pages = more ? [...listPages] : [];
      const depth = more ? pages.length + 1 : Math.max(1, listPages.length);
      do {
        const cursor = pages.at(-1)?.nextCursor ?? '';
        const result = await api(state.archived ? path : path + '&cursor=' + encodeURIComponent(cursor));
        if (seq !== state.refreshing) return;
        if (background && JSON.stringify(listPages[0]) === JSON.stringify(result)) {
          $('list-error').textContent = '';
          return;
        }
        if (result.nextCursor && pages.some(page => page.nextCursor === result.nextCursor)) {
          throw new Error('会话列表分页异常，请刷新后重试。');
        }
        pages.push(result);
      } while (pages.length < depth && pages.at(-1).nextCursor);
      const threads = new Map();
      for (const page of pages) {
        for (const thread of page.threads) {
          if (!threads.has(thread.id)) threads.set(thread.id, thread);
        }
      }
      state.workspace = pages[0].workspace;
      state.threads = [...threads.values()];
      listPages = pages;
      changed = true;
      $('list-error').textContent = '';
    } catch (error) {
      if (seq !== state.refreshing) return;
      $('list-error').textContent = error.status === 404 && isAgy
        ? '请在电脑上更新 sanRelay 并重启服务，再连接 Antigravity。' : error.message;
      throw error;
    } finally {
      if (seq === state.refreshing) {
        listPending = false;
        next.disabled = false;
        next.textContent = '加载更多会话';
        if (changed || !state.threads.length) renderList();
      }
    }
  }
  $('more-threads').addEventListener('click', () => { void refreshList(false, true).catch(() => {}); });

  function savedAccess(id) {
    try { return localStorage.getItem(draftPrefix + 'access:' + id) || ''; } catch { return ''; }
  }

  function composerRun() {
    const latest = state.turns.at(-1);
    if (!isAgy && !isRunning(state.run) && state.selected?.status === 'active' &&
        latest?.status === 'inProgress' && state.run?.turnId !== latest.id) {
      return { status: latest.status, turnId: latest.id };
    }
    return state.run;
  }

  // Keep the last reply visible when the keyboard, composer or Markdown
  // changes height, without pulling readers away from earlier messages.
  const transcript = $('transcript');
  const jumpBottom = $('jump-bottom');
  const syncJumpBottom = () => {
    jumpBottom.hidden = !state.selected || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 24;
  };
  jumpBottom.addEventListener('click', () => {
    followEnd = true;
    transcript.scrollTop = transcript.scrollHeight;
    syncJumpBottom();
  });
  let followEnd = true;
  let previousScrollTop = 0;
  let pull;
  transcript.addEventListener('touchstart', event => {
    pull = null;
    if (event.touches.length !== 1 || transcript.scrollTop > 1 || !state.selected ||
        state.chatLoading || $('older').disabled) return;
    const { clientX, clientY } = event.touches[0];
    pull = { x: clientX, y: clientY, selection: state.selection, cursor: state.cursor };
  }, { passive: true });
  transcript.addEventListener('touchcancel', () => { pull = null; });
  transcript.addEventListener('touchend', event => {
    const gesture = pull;
    pull = null;
    if (!gesture || event.touches.length || state.selection !== gesture.selection ||
        state.chatLoading || $('older').disabled || transcript.scrollTop > 1) return;
    const touch = event.changedTouches[0];
    const distance = touch.clientY - gesture.y;
    if (distance < 72 || distance <= Math.abs(touch.clientX - gesture.x) * 1.5) return;
    if (gesture.cursor !== state.cursor) return;
    if (state.cursor) void loadOlder();
    else location.reload();
  }, { passive: true });

  transcript.addEventListener('scroll', () => {
    const movingUp = transcript.scrollTop < previousScrollTop;
    previousScrollTop = transcript.scrollTop;
    if (movingUp && transcript.scrollTop <= 32) void loadOlder();
    followEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 24;
    syncJumpBottom();
  }, { passive: true });
  const resize = new ResizeObserver(() => {
    if (followEnd && state.selected) transcript.scrollTop = transcript.scrollHeight;
    syncJumpBottom();
  });
  resize.observe(transcript);
  resize.observe($('messages'));

  function renderChat(scrollDown = false) {
    if (!state.selected) return;
    const historyUnavailable = state.chatLoading || !$('retry-history').hidden;
    $('title').textContent = state.selected.title;
    const source = sourceBadge(state.selected);
    const cwdText = state.selected.cwd ?? '';
    const fullPrefix = state.selected.wsl ? `${source?.label ?? 'WSL'} · ${state.selected.wsl}` : source?.label;
    $('cwd').textContent = [fullPrefix, cwdText].filter(Boolean).join(' · ');
    $('cwd-short').textContent = [source?.label, cwdText && folderName(cwdText)].filter(Boolean).join(' · ');
    const choice = modelChoices.get(state.selected.id);
    const model = choice?.name ?? state.selected.model;
    const effort = choice?.reasoningEffort ?? (choice?.id && choice.id !== state.selected.model ? null : state.selected.reasoningEffort);
    const modelButton = $('choose-model');
    $('model-name').textContent = model || '模型';
    $('model-effort').textContent = effort ? (choice?.reasoningEffort ? '下轮 · ' : '') + effortLabel(effort) : '';
    $('model-effort').classList.toggle('inherited', !choice?.reasoningEffort);
    $('model-effort').hidden = !effort;
    const settings = [model, effort && '推理等级 ' + effortLabel(effort)].filter(Boolean).join('，');
    modelButton.title = settings ? (choice ? '下一轮使用 ' : '当前使用 ') + settings : '模型设置';
    modelButton.setAttribute('aria-label', settings ? '模型设置，' + modelButton.title : '模型设置');
    modelButton.hidden = state.archived || (isAgy && Boolean(state.selected.desktop));
    modelButton.disabled = historyUnavailable || state.sending;
    $('older').hidden = !state.cursor || state.chatLoading;
    const target = composerRun();
    const busy = isRunning(target) || state.sending;
    const status = state.run;
    const canSteer = target?.status === 'inProgress' && Boolean(target.turnId) &&
      (!isAgy || (state.selected.desktop && target.turnId.startsWith('step-')));
    $('run-status').textContent = target?.error || target?.notice ||
      (busy ? (target?.status === 'starting' ? '正在连接…' :
        state.steered ? '已补充，处理中…' : '正在处理…') :
        target?.status === 'interrupted' ? '本轮已停止' : '');
    if (target?.fileAccess && busy) $('run-status').textContent += target.fileAccess === 'readOnly' ? ' · 只读' : ' · 工作区可写';
    $('run-status').hidden = !$('run-status').textContent;
    $('run-status').classList.toggle('working', busy);
    $('composer').hidden = state.archived;
    $('archived-note').hidden = !state.archived;
    const sendLabel = state.sending ? '发送中' : canSteer ? '补充' : '发送';
    const showSendIcon = !state.sending && !canSteer;
    $('send-label').textContent = sendLabel;
    $('send-label').hidden = showSendIcon;
    $('send-icon').toggleAttribute('hidden', !showSendIcon);
    $('send').setAttribute('aria-label', sendLabel);
    $('send').classList.toggle('send-arrow', showSendIcon);
    $('send').disabled = historyUnavailable || state.sending || state.stopping || state.readingImages || (busy && !canSteer);
    $('attach-image').hidden = false;
    $('attach-image').disabled = historyUnavailable || state.sending || state.readingImages || state.attachments.length >= 3;
    $('message').placeholder = canSteer ? '补充本轮指令' : '发送消息给 ' + agent;
    $('stop').hidden = !isRunning(status) || Boolean(state.selected.desktop);
    $('stop').disabled = !status?.turnId || !isRunning(status) || state.stopping || Boolean(status?.cancelling);
    $('run-row').hidden = $('run-status').hidden && $('stop').hidden;
    renderPermission(status?.permission);

    const messages = conversationMessages(state.turns, status);
    if (!copyRequest && !$('manage-save').disabled) {
      $('copy-thread').disabled = historyUnavailable || (!state.cursor && !messages.length);
    }
    const nodes = messages.map(renderMessage);
    $('messages').replaceChildren(...(nodes.length ? nodes
      : [element('p', 'empty', state.chatLoading ? '正在读取会话…' : historyUnavailable ? '未能读取会话' : '还没有消息')]));
    if (scrollDown) followEnd = true;
    if (followEnd) transcript.scrollTop = transcript.scrollHeight;
    watchThumbnails();
  }

  function renderPermission(permission) {
    const panel = $('permission');
    panel.hidden = !permission;
    if (panel.dataset.key === (permission?.key ?? '')) return;
    panel.dataset.key = permission?.key ?? '';
    $('permission-options').replaceChildren();
    if (!permission) return;
    $('permission-title').textContent = permission.title;
    $('permission-detail').textContent = permission.detail;
    const id = state.selected.id;
    for (const { optionId, name } of permission.options) {
      const button = element('button', 'secondary', name);
      button.type = 'button';
      button.onclick = async () => {
        const buttons = [...$('permission-options').children];
        buttons.forEach((item) => { item.disabled = true; });
        try { await api(threadPath(id, 'permission'), { key: permission.key, optionId }); }
        catch (error) {
          if (id === state.selected?.id) $('chat-error').textContent = error.message;
          buttons.forEach((item) => { item.disabled = false; });
        }
      };
      $('permission-options').append(button);
    }
  }

  function watchThumbnails() {
    thumbnailObserver?.disconnect();
    if (document.hidden || paused) return;
    for (const image of $('messages').querySelectorAll('img[data-thumbnail]')) {
      if (thumbnailObserver) {
        thumbnailObserver.observe(image.parentElement);
      } else {
        image.loading = 'lazy';
        image.src = image.dataset.thumbnail;
        delete image.dataset.thumbnail;
      }
    }
  }

  function openOriginal(src, alt) {
    const dialog = $('image-dialog');
    const status = $('image-viewer-status');
    const image = element('img');
    image.alt = alt;
    image.decoding = 'async';
    image.hidden = true;
    status.textContent = '正在加载原图…';
    image.addEventListener('load', () => {
      if (!image.isConnected) return;
      image.hidden = false;
      status.textContent = '';
    }, { once: true });
    image.addEventListener('error', () => {
      if (image.isConnected) status.textContent = '原图加载失败，请关闭后重试。';
    }, { once: true });
    $('image-viewer-body').replaceChildren(image);
    dialog.showModal();
    void loadMessageImage(image, src, true);
  }

  function messageImage(src, alt = '消息图片') {
    const stored = /^\/api\/images\/[a-f0-9]{64}\.(jpeg|png|webp|gif)$/.test(src);
    if (!stored && src !== '/codex-link.png' && !/^data:image\/(jpeg|png|webp|gif);base64,/i.test(src)) {
      if (/^https?:\/\//i.test(src)) {
        const link = element('a', '', alt);
        link.href = src;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        return link;
      }
      return element('span', '', alt);
    }
    if (src.startsWith('/')) src = '.' + src;
    const button = element('button', 'secondary message-media');
    button.type = 'button';
    button.setAttribute('aria-label', '查看原图：' + alt);
    const label = element('span', '', '查看原图');
    const image = element('img', 'message-image');
    image.alt = '';
    image.decoding = 'async';
    image.hidden = true;
    const thumbnail = stored ? src + '?thumbnail=1' : src;
    image.dataset.thumbnail = thumbnail;
    let retried = false;
    image.addEventListener('error', () => {
      label.textContent = '预览加载失败，点此查看原图';
      if (!stored) return;
      if (document.hidden || paused) {
        image.dataset.thumbnail = thumbnail;
        return;
      }
      if (retried) return;
      retried = true;
      setTimeout(() => {
        if (!image.isConnected || !image.hidden) return;
        image.dataset.thumbnail = thumbnail;
        watchThumbnails();
      }, 1500);
    });
    image.addEventListener('load', () => {
      image.hidden = false;
      label.hidden = true;
    }, { once: true });
    button.append(label, image);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      openOriginal(src, alt);
    });
    return button;
  }

  function renderMarkdown(content, text, imageSources) {
    const apply = () => {
      const template = document.createElement('template');
      template.innerHTML = markdown.render(text);
      const images = template.content.querySelectorAll('img');
      for (const link of template.content.querySelectorAll('a[href]')) {
        const href = link.getAttribute('href');
        if (imageSources && Object.hasOwn(imageSources, href) && !link.querySelector('img')) {
          link.replaceWith(messageImage(imageSources[href], link.textContent || '消息图片'));
        } else if (/^https?:\/\//i.test(href)) {
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
      }
      for (const image of images) {
        const source = image.getAttribute('src');
        const reference = imageSources && Object.hasOwn(imageSources, source) ? imageSources[source] : source;
        image.replaceWith(messageImage(reference, image.alt || '消息图片'));
      }
      content.classList.remove('plain-message');
      content.replaceChildren(template.content);
      if (content.isConnected) watchThumbnails();
    };
    if (markdown) {
      apply();
      return;
    }
    content.textContent = text;
    content.classList.add('plain-message');
    markdownRequest ??= import('./markdown-it.mjs')
      .then(({ default: markdownit }) => { markdown = messageMarkdown(markdownit); })
      .catch(() => { markdownRequest = undefined; });
    void markdownRequest.then(() => { if (markdown && content.isConnected) apply(); });
  }

  function renderMessage(message) {
    const previous = renderedMessages.get(message);
    if (previous) return previous;
    const row = element('div', 'message ' + message.role);
    const bubble = element('article', 'bubble ' + message.role);
    if (message.role === 'assistant') bubble.append(element('span', 'speaker', agent));
    for (const src of message.images ?? []) {
      bubble.append(messageImage(src));
    }
    if (message.text) {
      const content = element('div', 'markdown');
      renderMarkdown(content, message.text, message.imageSources);
      bubble.append(content);
    }
    const date = new Date(message.timestamp ?? NaN);
    let stamp;
    if (Number.isNaN(date.getTime())) {
      stamp = element('span', 'message-time', '时间未知');
    } else {
      const format = date.toDateString() === new Date().toDateString() ? messageClock : messageDateTime;
      stamp = element('time', 'message-time', (message.approximateTime ? '约 ' : '') + format.format(date));
      stamp.dateTime = date.toISOString();
    }
    const tools = element('div', 'message-tools');
    tools.append(stamp);
    if (message.text?.trim()) {
      const copy = element('button', 'quiet icon-button copy-message');
      copy.type = 'button';
      copy.title = '复制消息';
      copy.setAttribute('aria-label', copy.title);
      copy.append(icon('copy'));
      copy.addEventListener('click', () => void copyMessage(message.text, copy));
      tools.append(copy);
    }
    row.append(bubble, tools);
    renderedMessages.set(message, row);
    return row;
  }

  let copyRequest;
  let copyTimer;
  let messageTimer;
  function selectCopyContent() {
    const text = $('copy-content');
    text.focus();
    text.select();
    text.setSelectionRange(0, text.value.length);
  }
  $('copy-select').addEventListener('click', selectCopyContent);
  $('copy-dialog').addEventListener('close', () => { $('copy-content').value = ''; });

  async function writeCopy(text, host, current) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return current();
      }
    } catch { /* Permission denied or the user gesture expired while loading history. */ }
    if (!current()) return false;
    if (copySelection(text, host)) return true;
    $('copy-content').value = text;
    $('copy-dialog').showModal();
    selectCopyContent();
    return false;
  }

  async function copyMessage(text, button) {
    const selection = state.selection;
    const current = () => selection === state.selection && !document.hidden &&
      getComputedStyle(root).visibility === 'visible' && !document.querySelector('dialog[open]');
    if (!await writeCopy(text, document.body, current)) return;
    clearTimeout(messageTimer);
    $('copy-status').textContent = '已复制';
    button.replaceChildren(icon('check'));
    messageTimer = setTimeout(() => { $('copy-status').textContent = ''; }, 1600);
    setTimeout(() => button.replaceChildren(icon('copy')), 1600);
  }

  function resetCopyButton() {
    clearTimeout(copyTimer);
    copyTimer = undefined;
    $('copy-label').textContent = '复制整段对话';
    $('copy-thread').querySelector('use').setAttribute('href', './icons.svg#copy');
    $('copy-error').textContent = '';
  }
  $('manage-dialog').addEventListener('close', () => {
    copyRequest?.abort();
    copyRequest = null;
    resetCopyButton();
  });

  $('copy-thread').addEventListener('click', async () => {
    if (copyRequest || !state.selected || state.chatLoading || !$('retry-history').hidden) return;
    const request = copyRequest = new AbortController();
    const dialog = $('manage-dialog');
    const selection = state.selection;
    const current = () => selection === state.selection && dialog.open && !document.hidden &&
      !request.signal.aborted && !document.querySelector('#desktop-dialog[open]');
    resetCopyButton();
    $('copy-thread').disabled = true;
    $('copy-label').textContent = state.cursor ? '正在读取完整对话…' : '正在复制…';
    try {
      // Snapshot the visible stream at the tap. Fetch older pages without
      // expanding the transcript, disturbing scroll position or loading images.
      const { turns, run, selected } = state;
      const pages = [conversationMessages(turns, run)];
      const seen = new Set(turns.map(turn => turn.id));
      const cursors = new Set();
      let cursor = state.cursor;
      while (cursor) {
        if (cursors.has(cursor)) throw new Error('历史记录分页异常，请重试。');
        cursors.add(cursor);
        const page = await api(threadPath(selected.id) + '?cursor=' + encodeURIComponent(cursor), undefined, request.signal);
        if (!current()) return;
        const older = [];
        for (const turn of page.turns) {
          if (seen.has(turn.id)) continue;
          seen.add(turn.id);
          older.push(...turn.messages);
        }
        pages.push(older);
        cursor = page.cursor;
      }
      const text = pages.reverse().flat().map(message => {
        const body = [message.images?.length && '[图片]', message.text].filter(Boolean).join('\n');
        return body ? (message.role === 'user' ? '我' : agent) + '：\n' + body : '';
      }).filter(Boolean).join('\n\n');
      if (!text) throw new Error('暂无可复制的对话。');
      if (!current() || !await writeCopy(text, dialog, current)) return;
      $('copy-label').textContent = '已复制整段对话';
      $('copy-thread').querySelector('use').setAttribute('href', './icons.svg#check');
      copyTimer = setTimeout(resetCopyButton, 2200);
    } catch (error) {
      if (current()) $('copy-error').textContent = '未复制。' + historyError(error);
    } finally {
      if (copyRequest === request) {
        copyRequest = null;
        $('copy-thread').disabled = false;
        if (!copyTimer) $('copy-label').textContent = '复制整段对话';
      }
    }
  });

  function renderAttachments() {
    const preview = $('attachment-preview');
    preview.hidden = !state.attachments.length;
    preview.replaceChildren(...state.attachments.map((attachment) => {
      const tile = element('div', 'attachment-tile');
      const image = element('img');
      image.src = attachment.url;
      image.alt = attachment.name;
      const remove = element('button', 'attachment-remove icon-button');
      remove.type = 'button';
      remove.setAttribute('aria-label', '移除图片');
      remove.append(icon('x'));
      remove.addEventListener('click', () => {
        clearSendError();
        state.attachments = state.attachments.filter((item) => item !== attachment);
        renderAttachments();
        renderChat();
      });
      tile.append(image, remove);
      return tile;
    }));
  }

  async function addAttachments(files) {
    if (!files.length || state.readingImages || state.sending) return;
    if (state.attachments.length + files.length > 3) {
      $('chat-error').textContent = '每条消息最多发送 3 张图片。';
      return;
    }
    if (files.some((file) => !isImageFile(file))) {
      $('chat-error').textContent = '请选择有效的图片文件。';
      return;
    }
    const selection = state.selection;
    clearSendError();
    state.readingImages = true;
    $('chat-error').textContent = '';
    renderChat();
    try {
      const attachments = [];
      for (const file of files) {
        if (selection !== state.selection) return;
        attachments.push(await readAttachment(file));
      }
      if (selection === state.selection) state.attachments.push(...attachments);
    } catch (error) {
      if (selection === state.selection) $('chat-error').textContent = error.message;
    } finally {
      if (selection === state.selection) {
        state.readingImages = false;
        renderAttachments();
        renderChat();
      }
    }
  }

  function clearSelection() {
    followEnd = true;
    if (state.selected && state.attachments.length) imageDrafts.set(state.selected.id, state.attachments);
    disconnectEvents();
    state.conversationRequest?.abort();
    state.conversationRequest = null;
    state.selection++;
    state.selected = null;
    state.turns = [];
    state.cursor = null;
    state.run = null;
    state.sending = false;
    state.stopping = false;
    state.steered = false;
    state.chatLoading = false;
    $('retry-history').hidden = true;
    $('retry-history').disabled = false;
    state.readingImages = false;
    state.attachments = [];
    $('image-picker').value = '';
    renderAttachments();
    $('message').value = '';
    $('messages').replaceChildren();
    clearTimeout(messageTimer);
    $('copy-status').textContent = '';
    if ($('copy-dialog').open) $('copy-dialog').close();
    if ($('manage-dialog').open) $('manage-dialog').close();
    if ($('image-dialog').open) $('image-dialog').close();
    if ($('model-dialog').open) $('model-dialog').close();
    $('older').disabled = false;
    $('conversation').hidden = true;
    root.dataset.view = 'list';
    $('chat-error').textContent = '';
  }

  async function readLatest(id, selection, preserveOlder = false, latestOnly = false) {
    const query = latestOnly ? '?latest=1' : '?stream=1';
    const result = await api(threadPath(id) + query, undefined, state.conversationRequest.signal);
    if (selection !== state.selection) return;
    state.selected = result.thread;
    const ids = new Set(result.turns.map((turn) => turn.id));
    if (preserveOlder && (latestOnly || !ids.size || state.turns.some((turn) => ids.has(turn.id)))) {
      // A persisted AGY step replaces its transient ACP turn, including its old ID.
      const overlap = state.turns.findIndex(turn => ids.has(turn.id));
      const older = isAgy && !latestOnly && overlap >= 0 ? state.turns.slice(0, overlap) : state.turns;
      state.turns = [...older.filter((turn) => !ids.has(turn.id)), ...result.turns];
    } else {
      state.turns = result.turns;
      state.cursor = result.cursor;
    }
    if (!state.events && 'run' in result) setThreadRun(result.run);
    renderChat();
  }

  async function syncCompleted(id, selection, run) {
    if (!run.turnId) return;
    // History can be committed just after the completion notification.
    for (const wait of [0, 250, 750]) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      if (document.hidden || paused || selection !== state.selection || state.run?.key !== run.key) return;
      if (state.turns.some((turn) => turn.id === run.turnId && turn.status !== 'inProgress')) break;
      await readLatest(id, selection, true, true).catch(() => {});
    }
  }

  function observe(id, selection, recovering = false) {
    clearTimeout(state.reconnect);
    state.reconnect = null;
    const events = new EventSource('./api/events?id=' + id + '&incremental=1');
    state.events = events;
    const current = () => selection === state.selection && state.events === events;
    let historyPending = false;
    let historyReading = false;
    let historySyncError;
    const refreshObservedHistory = async () => {
      if (!current()) return;
      if (historyReading) return;
      historyReading = true;
      try {
        while (historyPending && current()) {
          historyPending = false;
          await readLatest(id, selection, true);
          if (current() && historySyncError && $('chat-error').textContent === historySyncError) {
            $('chat-error').textContent = '';
          }
          historySyncError = undefined;
        }
      } catch (error) {
        if (current()) {
          historyPending = true;
          historySyncError = historyError(error);
          $('chat-error').textContent = historySyncError;
        }
      } finally {
        historyReading = false;
      }
    };
    events.addEventListener('history', () => {
      historyPending = true;
      void refreshObservedHistory();
    });
    events.addEventListener('heartbeat', () => {
      if (historyPending) void refreshObservedHistory();
    });
    const update = (run) => {
      const previous = state.run;
      setThreadRun(run);
      if (previous?.key !== state.run?.key) state.steered = false;
      renderChat();
      if (state.run && !isRunning(state.run) &&
          (isRunning(previous) || previous?.key !== state.run.key)) {
        void syncCompleted(id, selection, state.run);
      }
    };
    events.addEventListener('run', (event) => {
      if (current()) update(JSON.parse(event.data));
    });
    events.addEventListener('run-patch', (event) => {
      if (!current()) return;
      const { key, fields, updates } = JSON.parse(event.data);
      if (state.run?.key !== key) {
        // A delta without its baseline is not usable. A fresh stream starts with a full run.
        resyncRun();
        return;
      }
      const messages = new Map(state.run.messages.map((message) => [message.id, message]));
      // Desktop confirmation replaces the temporary Antigravity turn and its placeholder.
      if (id.startsWith('agy-') && fields.turnId && fields.turnId !== state.run.turnId) {
        messages.delete(state.run.turnId);
      }
      for (const { append, ...message } of updates) {
        const text = append === undefined ? message.text : (messages.get(message.id)?.text ?? '') + append;
        messages.set(message.id, { ...message, text });
      }
      update({ ...state.run, ...fields, messages: [...messages.values()] });
    });
    events.addEventListener('open', () => {
      if (!current() || !recovering) return;
      recovering = false;
      void readLatest(id, selection, true).catch(() => {});
    });
    events.addEventListener('error', () => {
      if (!current()) return;
      recovering = true;
      if (events.readyState !== EventSource.CLOSED) return;
      state.events = null;
      state.reconnect = setTimeout(() => {
        state.reconnect = null;
        if (selection === state.selection && !document.hidden && !paused && !state.events) observe(id, selection, true);
      }, 2_000);
    });
  }

  async function refreshChatHistory(id, selection, preserveOlder = true) {
    await readLatest(id, selection, preserveOlder);
    if (selection !== state.selection) return;
    if (!$('retry-history').hidden) {
      $('chat-error').textContent = '';
      $('retry-history').hidden = true;
      renderChat();
    }
    if (!document.hidden && !paused && !state.events) observe(id, selection);
  }

  $('retry-history').addEventListener('click', async () => {
    const selection = state.selection;
    $('retry-history').disabled = true;
    try { await refreshChatHistory(state.selected.id, selection); }
    catch (error) { if (selection === state.selection) $('chat-error').textContent = historyError(error); }
    finally { if (selection === state.selection) $('retry-history').disabled = false; }
  });

  async function openThread(thread, recordHistory = true) {
    if (recordHistory) navigate(provider, { id: thread.id, archived: state.archived }, !state.selected);
    clearSelection();
    const selection = state.selection;
    state.conversationRequest = new AbortController();
    state.selected = thread;
    $('message').value = readDraft(thread.id);
    state.sending = sendingThreads.has(thread.id);
    state.attachments = imageDrafts.get(thread.id) ?? [];
    imageDrafts.delete(thread.id);
    renderAttachments();
    $('chat-error').textContent = sendErrors.get(thread.id) ?? '';
    state.chatLoading = true;
    root.dataset.view = 'chat';
    $('conversation').hidden = false;
    renderList();
    renderChat();
    try {
      await refreshChatHistory(thread.id, selection, false);
    } catch (error) {
      if (selection === state.selection) {
        $('chat-error').textContent = historyError(error);
        $('retry-history').hidden = false;
      }
    } finally {
      if (selection === state.selection) {
        state.chatLoading = false;
        renderChat(true);
      }
    }
  }

  async function switchList(archived) {
    if (state.archived === archived) return;
    clearSelection();
    state.archived = archived;
    resetList();
    syncListView();
    await refreshList();
  }

  async function during(form, task, errorId) {
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach((button) => { button.disabled = true; });
    $(errorId).textContent = '';
    try {
      await task();
    } catch (error) {
      $(errorId).textContent = errorId === 'new-error' ? messageError(error) : error.message;
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
    }
  }

  $('threads').addEventListener('click', (event) => {
    const id = event.target.closest('button[data-thread-id]')?.dataset.threadId;
    const thread = state.threads.find((entry) => entry.id === id);
    if (thread) void openThread(thread);
  });

  function backToList() {
    navigate(provider, { archived: state.archived }, false);
    clearSelection();
    renderList();
    void refreshList().catch(() => {});
  }
  $('back').addEventListener('click', backToList);
  recentLimit.addEventListener('change', () => {
    try { localStorage.setItem(recentLimitPreference + '.' + provider, recentLimit.value); } catch {}
    if (state.archived) return;
    resetList();
    void refreshList().catch(() => {});
  });
  let refreshFeedbackTimer;
  $('refresh').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    const feedback = $('refresh-status');
    clearTimeout(refreshFeedbackTimer);
    button.disabled = true;
    feedback.textContent = '正在刷新…';

    const selection = state.selection;
    loadListProjects(true);
    const list = refreshList();
    const sequence = state.refreshing;
    let chat;
    if (state.selected && !state.chatLoading) {
      $('chat-error').textContent = '';
      chat = refreshChatHistory(state.selected.id, selection);
    }
    const [listResult, chatResult] = await Promise.allSettled([list, chat]);
    button.disabled = false;
    if (sequence !== state.refreshing || !connected) {
      feedback.textContent = '';
      return;
    }
    const chatFailed = chatResult.status === 'rejected' && selection === state.selection;
    if (chatFailed) $('chat-error').textContent = historyError(chatResult.reason);
    feedback.textContent = listResult.status === 'rejected' || chatFailed ? '刷新失败' : '已刷新';
    refreshFeedbackTimer = setTimeout(() => { feedback.textContent = ''; }, 2500);
  });

  const outsideProjectValue = 'outside-of-project';
  const customWorkspaceValue = '__custom__';
  const customWorkspaceKey = 'codex-link.agy-custom-cwd';

  function projectPath(value) {
    if (/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(value)) return value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    return value.startsWith('/') ? value.replace(/\/+$/, '') || '/' : '';
  }

  function normalizeDirKey(path) {
    return projectPath(path) || path;
  }

  function populateAgyProjects(select, projects, wsl = []) {
    select.replaceChildren(new Option('不选项目（桌面会话）', outsideProjectValue));
    const named = document.createElement('optgroup');
    named.label = '电脑上的桌面项目';
    const paths = document.createElement('optgroup');
    paths.label = '以完整路径命名的独立项目';
    const multiProject = Boolean(state.desktop?.multiProject);
    for (const project of projects) {
      const path = projectPath(project.name);
      const group = path ? paths : named;
      const base = path ? '独立项目 · ' + project.name : project.name;
      const label = project.bound && !multiProject ? base + '（已绑定）' : base;
      group.append(new Option(label, project.id));
    }
    if (named.children.length) select.append(named);
    if (paths.children.length) select.append(paths);
    select.append(new Option('CLI Project（按目录新建）', ''));
    for (const entry of wsl) {
      select.append(new Option('WSL CLI · ' + entry.distro, 'wsl:' + entry.distro));
    }
    select.selectedIndex = 0;
    try {
      const previous = localStorage.getItem('codex-link.agy-project');
      if (listSource === 'cli') {
        select.value = previous?.startsWith('wsl:') && wsl.some(w => 'wsl:' + w.distro === previous) ? previous : '';
      } else if (previous === outsideProjectValue) select.value = previous;
      else if (projects.some(p => p.id === previous)) select.value = previous;
      else if (wsl.some(w => 'wsl:' + w.distro === previous)) select.value = previous;
    } catch {}
  }

  function isWslTargetSelected() {
    const value = $('project').value;
    if (value.startsWith('wsl:')) return true;
    return Boolean(state.projects.find(({ id }) => id === value)?.wsl);
  }

  function syncCustomWorkspace() {
    const input = $('workspace-custom');
    const custom = $('workspace').value === customWorkspaceValue;
    const path = $('workspace-path');
    path.textContent = custom ? '' : $('workspace').value;
    path.hidden = !path.textContent || $('workspace').hidden;
    input.hidden = input.labels[0].hidden = !custom;
    input.required = custom;
    input.disabled = !custom;
    input.placeholder = isWslTargetSelected() ? '例如 /home/user/my-project' : '例如 D:\\aidev\\my-project';
    if (custom && !input.value.trim()) {
      try { input.value = localStorage.getItem(customWorkspaceKey) ?? ''; } catch {}
    }
    if (!custom) input.setCustomValidity('');
  }

  function setDirectories(options) {
    // Disambiguate equal folder names in the native picker.
    const labels = new Set();
    const repeated = new Set();
    for (const option of options) {
      if (labels.has(option.text)) repeated.add(option.text);
      labels.add(option.text);
    }
    for (const option of options) {
      if (repeated.has(option.text) && option.value !== customWorkspaceValue) option.text = option.value;
    }
    $('workspace').replaceChildren(...options);
    syncCustomWorkspace();
  }

  function updateWorkspaceOptions() {
    const projectValue = $('project').value;
    const wslDistro = projectValue.startsWith('wsl:') && !projectValue.slice(4).includes(':')
      ? projectValue.slice(4) : null;
    const wslEntry = wslDistro ? state.wsl.find(entry => entry.distro === wslDistro) : null;
    const ungroupedDesktop = isAgy && projectValue === outsideProjectValue;
    const project = state.projects.find(({ id }) => id === projectValue);
    const native = Boolean(isAgy && (ungroupedDesktop || project));
    const selectedDisabled = $('project').selectedOptions[0]?.disabled === true;
    $('agy-mode').hidden = $('agy-mode').labels[0].hidden = !isAgy || native || selectedDisabled;
    $('desktop-permissions').hidden = !native || selectedDisabled;
    $('desktop-model').hidden = $('desktop-model').labels[0].hidden = !native;
    const note = $('project-destination');
    const startAgyButton = $('start-agy-desktop');
    note.hidden = !isAgy || (state.projects.length > 0 && selectedDisabled);
    startAgyButton.hidden = !(isAgy && native && !state.desktop?.connected);
    if (isAgy) {
      if (ungroupedDesktop) {
        if (state.desktop?.connected && state.desktop.multiProject) {
          note.textContent = '工作目录由桌面端决定。';
        } else if (state.desktop?.connected) {
          note.textContent = '请在 Automations 重启桌面组件，或改选 CLI Project。';
        } else {
          note.textContent = '桌面端未连接，请先启动或改选 CLI Project。';
        }
      } else if (project) {
        if (state.desktop?.connected && (state.desktop.multiProject || project.bound)) {
          note.textContent = projectPath(project.name) ? project.name : '工作目录由桌面项目决定。';
        } else if (state.desktop?.connected && !project.bound) {
          note.textContent = '该项目未绑定，请在 Automations 重启「sanRelay 桌面会话」或改选 CLI Project。';
        } else {
          note.textContent = state.desktop?.boundProjectId
            ? '桌面端未连接，请先启动或改选 CLI Project。'
            : '请启动 Antigravity 并在 Automations 启用「sanRelay 桌面会话」，或改选 CLI Project。';
        }
      } else if (wslEntry) {
        note.textContent = '会话保存在 WSL (' + wslEntry.distro + ') CLI。';
      } else {
        note.textContent = state.projects.length
          ? '会话保存在 CLI。'
          : '会话保存在 CLI。使用桌面项目需先启用并绑定「sanRelay 桌面会话」。';
      }
    }
    const workspaceSelect = $('workspace');
    workspaceSelect.disabled = workspaceSelect.hidden = workspaceSelect.labels[0].hidden = native;
    workspaceSelect.required = !isAgy;
    if (native) {
      workspaceSelect.replaceChildren();
      syncCustomWorkspace();
      return;
    }
    if (isAgy) {
      const options = [];
      const seen = new Set();
      const addDirectory = (path, label = folderName(path)) => {
        if (!path) return;
        const key = normalizeDirKey(path);
        if (seen.has(key)) return;
        seen.add(key);
        options.push(new Option(label, path));
      };
      if (wslEntry) {
        for (const rootPath of wslEntry.roots ?? []) addDirectory(rootPath);
        addDirectory(wslEntry.home);
        for (const thread of state.threads) {
          if (thread.wsl === wslEntry.distro) addDirectory(thread.cwd);
        }
      } else {
        for (const item of state.projects) {
          for (const rootPath of item.roots ?? []) {
            addDirectory(rootPath, projectPath(item.name) || item.name === folderName(rootPath)
              ? folderName(rootPath) : item.name + ' · ' + folderName(rootPath));
          }
        }
        addDirectory(state.workspace);
        for (const thread of state.threads) {
          if (!thread.wsl) addDirectory(thread.cwd);
        }
      }
      if (!options.length) options.push(new Option('服务工作目录', ''));
      options.push(new Option('手动输入其他目录…', customWorkspaceValue));
      setDirectories(options);
      return;
    }
    if (wslEntry) {
      const known = new Set([wslEntry.home, ...state.threads.filter(t => t.wsl === wslEntry.distro).map(t => t.cwd)].filter(Boolean));
      const options = [...known].map((path) => new Option(folderName(path), path));
      options.push(new Option('手动输入其他目录…', customWorkspaceValue));
      setDirectories(options);
      return;
    }
    const roots = project?.roots.length ? project.roots : [state.workspace, ...state.threads.filter(t => !t.wsl).slice(0, 100).map(({ cwd }) => cwd)];
    const known = new Set(roots);
    setDirectories([...known].filter(Boolean).map((path) => new Option(folderName(path), path)));
  }

  async function openNewDialog() {
    const load = ++projectLoad;
    const dialog = $('new-dialog');
    const select = $('project');
    const active = () => load === projectLoad && dialog.open;
    select.disabled = true;
    select.replaceChildren(new Option('正在读取项目…', ''));
    $('workspace').disabled = true;
    $('workspace').replaceChildren();
    $('workspace-path').hidden = true;
    $('workspace-custom').disabled = true;
    $('workspace-custom').hidden = $('workspace-custom').labels[0].hidden = true;
    $('workspace-custom').required = false;
    $('new-create').disabled = true;
    $('new-error').textContent = '';
    $('project-destination').hidden = true;
    $('start-agy-desktop').hidden = true;
    $('start-agy-desktop').disabled = false;
    $('desktop-model').value = '';
    $('desktop-model').hidden = $('desktop-model').labels[0].hidden = true;
    dialog.showModal();
    let projects = [];
    let desktop = null;
    let wsl = [];
    try {
      const result = await api(isAgy ? '/api/projects/antigravity' : '/api/projects');
      projects = result.projects ?? [];
      wsl = result.wsl ?? [];
      if (active()) {
        listProjects = projects;
        if (listMode === 'project') renderList();
      }
      desktop = result.desktop ?? null;
    } catch (error) {
      if (active()) $('new-error').textContent = isAgy && error.status === 404
        ? '当前电脑服务只支持建到 CLI Project。更新并重启 sanRelay 后可选桌面项目。'
        : '项目列表读取失败，请关闭后重新打开。';
      if (isAgy && error.status !== 404) return;
    }
    if (!active()) return;
    state.projects = projects;
    state.wsl = wsl;
    state.desktop = desktop;
    if (isAgy) populateAgyProjects(select, projects, wsl);
    else {
      select.replaceChildren(new Option('未分组', ''), ...projects.map(project =>
        new Option(project.wsl ? `${project.name} (WSL · ${project.wsl})` : project.name, project.id)));
      if (wsl.length) {
        const wslGroup = document.createElement('optgroup');
        wslGroup.label = 'WSL';
        for (const entry of wsl) wslGroup.append(new Option('WSL · ' + entry.distro, 'wsl:' + entry.distro));
        select.append(wslGroup);
      }
    }
    updateWorkspaceOptions();
    select.hidden = $('project').labels[0].hidden = false;
    select.disabled = false;
    $('new-create').disabled = select.selectedOptions[0]?.disabled === true;
  }

  for (const button of [$('new'), $('list-new')]) {
    button.setAttribute('aria-label', '新建 ' + agent + ' 会话');
    button.addEventListener('click', () => { void openNewDialog(); });
  }
  let agyLaunchWatch = 0;
  $('new-dialog').addEventListener('close', () => { agyLaunchWatch++; });
  $('start-agy-desktop').addEventListener('click', async () => {
    const button = $('start-agy-desktop');
    const dialog = $('new-dialog');
    const watch = ++agyLaunchWatch;
    button.disabled = true;
    $('new-error').textContent = '';
    $('project-destination').hidden = false;
    $('project-destination').textContent = '正在启动电脑上的 Antigravity，等待桌面会话组件连接…';
    try {
      let job = await api('/api/desktop/antigravity/start', {}, AbortSignal.timeout(8000));
      while (watch === agyLaunchWatch && dialog.open && job.state === 'running') {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (watch !== agyLaunchWatch || !dialog.open) return;
        job = await api('/api/desktop/antigravity', undefined, AbortSignal.timeout(8000));
      }
      if (watch !== agyLaunchWatch || !dialog.open) return;
      const refreshed = await api('/api/projects/antigravity').catch(() => null);
      if (watch !== agyLaunchWatch || !dialog.open) return;
      if (refreshed) {
        state.projects = refreshed.projects ?? state.projects;
        state.desktop = refreshed.desktop ?? state.desktop;
      }
      updateWorkspaceOptions();
      if (job.state === 'done') {
        $('new-error').textContent = '';
        if (job.message) $('project-destination').textContent = job.message;
      } else if (job.message) {
        $('new-error').textContent = job.message;
      }
    } catch (error) {
      if (watch === agyLaunchWatch && dialog.open) {
        $('new-error').textContent = error.status === 404
          ? '请更新并重启电脑上的 sanRelay 后再远程启动 Antigravity。'
          : error.message;
      }
    } finally {
      if (watch === agyLaunchWatch && dialog.open) button.disabled = false;
    }
  });
  $('project').addEventListener('change', () => {
    updateWorkspaceOptions();
    $('new-create').disabled = false;
  });
  $('workspace').addEventListener('change', () => {
    syncCustomWorkspace();
    if (!$('workspace-custom').hidden) $('workspace-custom').focus();
  });
  $('workspace-custom').addEventListener('input', () => {
    $('workspace-custom').setCustomValidity('');
    $('new-error').textContent = '';
  });
  $('new-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if ($('new-create').disabled || $('project').selectedOptions[0]?.disabled) return;
    const isCustomWorkspace = $('workspace').value === customWorkspaceValue;
    const cwd = isCustomWorkspace ? $('workspace-custom').value.trim() : $('workspace').value;
    if (isCustomWorkspace && !cwd) {
      $('new-error').textContent = isWslTargetSelected() ? '请输入 WSL 中的绝对目录路径。' : '请输入电脑上的绝对目录路径。';
      $('workspace-custom').focus();
      return;
    }
    const projectId = $('project').value === '__placeholder__' ? '' : $('project').value;
    const desktopProject = isAgy && projectId && !projectId.startsWith('wsl:');
    void during(event.currentTarget, async () => {
      const { thread } = await api(listPath, {
        projectId: projectId || undefined,
        fileAccess: isAgy ? undefined : $('new-file-access').value || undefined,
        cwd: desktopProject ? undefined : cwd || undefined,
        permissionMode: isAgy && !desktopProject ? $('agy-mode').value || undefined : undefined,
        model: desktopProject ? $('desktop-model').value || undefined : undefined,
      });
      if (!isAgy && $('new-file-access').value) {
        try { localStorage.setItem(draftPrefix + 'access:' + thread.id, $('new-file-access').value); } catch {}
      }
      if (isAgy) {
        try {
          localStorage.setItem('codex-link.agy-project', projectId);
          if (isCustomWorkspace && cwd) localStorage.setItem(customWorkspaceKey, cwd);
        } catch {}
      }
      $('new-dialog').close();
      if (isAgy) setListSource(desktopProject ? 'desktop' : 'cli');
      if (state.archived) await switchList(false);
      else void refreshList().catch(() => {});
      await openThread(thread);
      if (state.selected?.id === thread.id && (root.contains(document.activeElement) || document.activeElement === document.body)) $('message').focus();
    }, 'new-error');
  });

  const modelOption = $('model-option');
  const effortOption = $('reasoning-effort');
  let modelCatalog;
  function showEfforts(selectedEffort) {
    const modelId = modelOption.value || modelCatalog?.current;
    const model = modelCatalog?.models.find(entry => entry.id === modelId);
    const levels = model?.supportedReasoningEfforts ?? [];
    const sameModel = modelId === modelCatalog?.current;
    const inherited = sameModel && modelCatalog?.currentReasoningEffort;
    const automatic = inherited ? '沿用当前等级' : '跟随模型设置';
    effortOption.replaceChildren(new Option(automatic, ''), ...levels.map(level =>
      new Option(effortLabel(level) + (level === model.defaultReasoningEffort ? '（模型默认）' : ''), level)));
    effortOption.value = levels.includes(selectedEffort) ? selectedEffort : '';
    effortOption.disabled = effortOption.hidden = effortOption.labels[0].hidden = !levels.length;
  }
  modelOption.addEventListener('change', () => showEfforts(effortOption.value));

  $('choose-model').addEventListener('click', async () => {
    const { id } = state.selected;
    const load = ++modelLoad;
    const selection = state.selection;
    const dialog = $('model-dialog');
    const apply = $('model-apply');
    const current = () => dialog.open && selection === state.selection && load === modelLoad;
    $('model-current').textContent = '';
    $('model-error').textContent = '';
    modelCatalog = null;
    modelOption.replaceChildren(new Option('正在读取模型…', ''));
    modelOption.disabled = apply.disabled = true;
    showEfforts();
    dialog.showModal();
    try {
      const result = await api(threadPath(id, 'models'), undefined, state.conversationRequest.signal);
      if (!current()) return;
      modelCatalog = result;
      const activeModel = result.models.find(({ id }) => id === result.current)?.name ?? result.current;
      $('model-current').textContent = '当前：' + (activeModel || '电脑默认模型') +
        (result.currentReasoningEffort ? ' · ' + effortLabel(result.currentReasoningEffort) : '');
      state.selected.model = result.current;
      state.selected.reasoningEffort = result.currentReasoningEffort;
      const choice = modelChoices.get(id);
      modelOption.replaceChildren(new Option('沿用当前模型', ''),
        ...result.models.map(({ id, name }) => new Option(name, id)));
      modelOption.value = choice?.id ?? '';
      if (modelOption.selectedIndex < 0) modelOption.value = '';
      showEfforts(!choice?.id || modelOption.value === choice.id ? choice?.reasoningEffort : undefined);
      modelOption.disabled = apply.disabled = false;
      renderChat();
    } catch (error) {
      if (current()) $('model-error').textContent = error.message;
    }
  });

  $('model-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if ($('model-apply').disabled || !state.selected) return;
    const id = state.selected.id;
    const model = modelOption.value;
    const reasoningEffort = effortOption.value || undefined;
    if (model || reasoningEffort) modelChoices.set(id, {
      id: model || undefined, name: model ? modelOption.selectedOptions[0].text : undefined, reasoningEffort,
    });
    else modelChoices.delete(id);
    $('model-dialog').close();
    renderChat();
  });

  $('actions').addEventListener('click', () => {
    if (!state.selected) return;
    $('name').value = state.selected.title.slice(0, 160);
    $('file-access').value = savedAccess(state.selected.id);
    $('manage-project-path').textContent = state.selected.wsl
      ? `WSL (${state.selected.wsl}): ${state.selected.cwd || '未记录'}`
      : state.selected.cwd || '未记录';
    $('archive-action').textContent = state.archived ? '恢复' : '归档';
    $('manage-error').textContent = '';
    $('copy-thread').disabled = state.chatLoading || !$('retry-history').hidden ||
      (!state.cursor && !conversationMessages(state.turns, state.run).length);
    $('manage-dialog').showModal();
  });
  $('manage-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (isAgy) return;
    void during(event.currentTarget, async () => {
      const id = state.selected.id;
      const name = $('name').value.trim();
      const access = $('file-access').value;
      if (name !== state.selected.title) await api(threadPath(id, 'rename'), { name });
      localStorage.setItem(draftPrefix + 'access:' + id, access);
      if (state.selected?.id === id) {
        state.selected.title = name;
        renderChat();
      }
      $('manage-dialog').close();
      await refreshList();
    }, 'manage-error');
  });
  $('archive-action').addEventListener('click', () => {
    if (isAgy) return;
    void during($('manage-form'), async () => {
      await api(threadPath(state.selected.id, state.archived ? 'restore' : 'archive'), {});
      $('manage-dialog').close();
      backToList();
    }, 'manage-error');
  });
  for (const button of root.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }
  $('image-dialog').addEventListener('close', () => {
    const body = $('image-viewer-body');
    body.querySelector('img')?.removeAttribute('src');
    body.replaceChildren();
  });

  async function sendMessage() {
    const draft = $('message').value;
    const text = draft.trim();
    const attachments = state.attachments;
    if ((!text && !attachments.length) || state.archived || !state.selected ||
        state.sending || state.stopping || state.chatLoading || !$('retry-history').hidden || state.readingImages) return;
    const target = composerRun();
    const running = isRunning(target);
    const turnId = target?.turnId;
    if (running && (!turnId || target.status !== 'inProgress' ||
        (isAgy && (!state.selected.desktop || !turnId.startsWith('step-'))))) return;
    const { id } = state.selected;
    const selection = state.selection;
    const submission = { attachments, version: runVersion };
    sendingThreads.set(id, submission);
    sendErrors.delete(id);
    state.sending = true;
    if (!running) state.steered = false;
    $('chat-error').textContent = '';
    state.attachments = [];
    renderAttachments();
    renderChat(true);
    const payload = { text, images: attachments.map(({ url }) => url) };
    try {
      if (running && !isAgy) {
        await api(threadPath(id, 'steer'), { ...payload, turnId });
        if (selection === state.selection && composerRun()?.turnId === turnId && isRunning(composerRun())) {
          state.steered = true;
        }
      } else {
        const selectedModel = running ? undefined : modelChoices.get(id);
        const { run, modelApplied, reasoningEffortApplied } = await api(threadPath(id, 'send'), {
          ...payload, turnId: running ? turnId : undefined, model: selectedModel?.id,
          reasoningEffort: selectedModel?.reasoningEffort, fileAccess: isAgy ? undefined : savedAccess(id) || undefined,
        });
        if (sendingThreads.get(id) !== submission) return;
        if (selectedModel && (!selectedModel.id || modelApplied) && (!selectedModel.reasoningEffort || reasoningEffortApplied) &&
            modelChoices.get(id) === selectedModel) modelChoices.delete(id);
        if (selection === state.selection) {
          // HTTP confirms submission; a newer SSE snapshot always owns the display.
          const unchanged = runVersion === submission.version;
          const sameRun = state.run?.key === run?.key;
          if ((unchanged || sameRun) && modelApplied && selectedModel?.id && state.selected.model !== selectedModel.id) {
            state.selected.model = selectedModel.id;
            state.selected.reasoningEffort = null;
          }
          if ((unchanged || sameRun) && reasoningEffortApplied) state.selected.reasoningEffort = selectedModel?.reasoningEffort;
          if (unchanged && !sameRun) setThreadRun(run);
          if (running) void readLatest(id, selection, true).catch(() => {});
        }
      }
      if (sendingThreads.get(id) !== submission) return;
      if (readDraft(id) === draft) writeDraft(id, '');
      if (state.selected?.id === id && $('message').value === draft) $('message').value = '';
    } catch (error) {
      if (sendingThreads.get(id) !== submission) return;
      sendErrors.set(id, messageError(error));
      if (state.selected?.id !== id) {
        if (attachments.length) imageDrafts.set(id, attachments);
        renderList();
        return;
      }
      state.attachments = attachments;
      renderAttachments();
      $('chat-error').textContent = sendErrors.get(id);
      if (error.status === 409) resyncRun();
    } finally {
      if (sendingThreads.get(id) === submission) {
        sendingThreads.delete(id);
        if (state.selected?.id === id) {
          state.sending = false;
          renderChat(true);
        }
      }
    }
  }

  $('attach-image').addEventListener('click', () => $('image-picker').click());
  $('image-picker').addEventListener('change', (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    void addAttachments(files);
  });

  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    void sendMessage();
  });

  $('stop').addEventListener('click', async () => {
    const selection = state.selection;
    const { key: expectedRunKey, turnId } = state.run ?? {};
    if (!expectedRunKey || !turnId) return;
    state.stopping = true;
    renderChat();
    try {
      await api(threadPath(state.selected.id, 'stop'), { expectedRunKey, turnId });
    } catch (error) {
      if (selection === state.selection) {
        $('chat-error').textContent = error.message;
        if (error.status === 409) resyncRun();
      }
    } finally {
      if (selection === state.selection) {
        state.stopping = false;
        renderChat();
      }
    }
  });

  $('older').addEventListener('click', loadOlder);
  async function loadOlder() {
    if (!state.selected || !state.cursor || state.chatLoading || $('older').disabled) return;
    const selection = state.selection;
    const scroller = $('transcript');
    $('older').disabled = true;
    try {
      const result = await api(threadPath(state.selected.id) + '?cursor=' + encodeURIComponent(state.cursor),
        undefined, state.conversationRequest.signal);
      if (selection !== state.selection) return;
      const height = scroller.scrollHeight;
      const top = scroller.scrollTop;
      const ids = new Set(state.turns.map((turn) => turn.id));
      state.turns = [...result.turns.filter((turn) => !ids.has(turn.id)), ...state.turns];
      state.cursor = result.cursor;
      followEnd = false;
      renderChat();
      scroller.scrollTop = top + scroller.scrollHeight - height;
    } catch (error) {
      if (selection === state.selection) $('chat-error').textContent = historyError(error);
    } finally {
      if (selection === state.selection) $('older').disabled = false;
    }
  }

  function resyncRun() {
    disconnectEvents();
    if (state.selected && !document.hidden && !paused) observe(state.selected.id, state.selection, true);
  }

  function disconnectEvents() {
    thumbnailObserver?.disconnect();
    state.events?.close();
    state.events = null;
    clearTimeout(state.reconnect);
    state.reconnect = null;
  }

  async function resume() {
    if (document.hidden) return disconnectEvents();
    if (!connected || paused) return;
    if (state.selected && !state.chatLoading) {
      const { id } = state.selected;
      const selection = state.selection;
      watchThumbnails();
      await refreshChatHistory(id, selection).catch(error => {
        if (selection !== state.selection || paused) return;
        if (isAgy && error.code === 'agy_history_unavailable') {
          $('chat-error').textContent = historyError(error);
          $('retry-history').hidden = false;
          renderChat();
        } else if (!document.hidden && !state.events && $('retry-history').hidden) {
          observe(id, selection, true);
        }
      });
    } else if (!state.selected) {
      void refreshList().catch(() => {});
    }
  }

  function restore(route, initial = false) {
    const archived = !isAgy && Boolean(route?.archived);
    const id = typeof route?.id === 'string' && route.id.startsWith('agy-') === isAgy ? route.id : null;
    if (!initial && archived === state.archived && id === (state.selected?.id ?? null)) return false;
    if (state.archived !== archived) resetList();
    state.archived = archived;
    syncListView();
    if (id) void openThread(state.threads.find(thread => thread.id === id) ?? { id, title: '' }, false);
    else clearSelection();
    void refreshList().catch(() => {});
    return true;
  }

  return {
    restore, resume,
    activate(route) {
      const initial = !connected;
      paused = false;
      connected = true;
      if (!restore(route, initial)) void resume();
    },
    pause() {
      paused = true;
      disconnectEvents();
    },
    reset() {
      connected = false;
      state.refreshing++;
      listPending = false;
      resetList();
      catalogRequest = null;
      listProjects = undefined;
      state.projects = [];
      state.wsl = [];
      state.desktop = null;
      state.workspace = '';
      clearSelection();
      imageDrafts.clear();
      sendErrors.clear();
      sendingThreads.clear();
      renderList();
    },
    pollList() {
      if (connected && !paused && !state.selected && !state.archived) void refreshList(true).catch(() => {});
    },
    setWslWaking(text) {
      const banner = $('wsl-banner');
      if (!banner) return;
      banner.textContent = text || '';
      banner.hidden = !text;
    },
    refreshWslState() {
      listProjects = undefined;
      if (!connected || paused) return;
      void refreshList(false).catch(() => {});
    },
  };
}

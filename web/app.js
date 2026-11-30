import { messageMarkdown } from './message-markdown.mjs';

const $ = (id) => document.getElementById(id);
// WebKit exposes a separate pinch gesture on touch devices.
for (const type of ['gesturestart', 'gesturechange']) {
  document.addEventListener(type, event => event.preventDefault(), { passive: false });
}
let markdown;
let markdownRequest;
const renderedMessages = new WeakMap();
const modelChoices = new Map();
const recentLimit = $('recent-limit');
const recentLimitPreference = 'codex-link.recent-limit';
try {
  const saved = localStorage.getItem(recentLimitPreference);
  if ([...recentLimit.options].some((option) => option.value === saved)) recentLimit.value = saved;
} catch {}
const imageLimit = 3 * 1024 * 1024;
const imageType = /^image\/(jpeg|png|webp)$/;
const messageClock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const messageDateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const state = {
  archived: false, threads: [], projects: [], workspace: '', selected: null, turns: [],
  cursor: null, events: null, reconnect: null, run: null, selection: 0, refreshing: 0, conversationRequest: null,
  sending: false, stopping: false, steered: false, chatLoading: false, readingImages: false, attachments: [],
};
const isRunning = (run) => run?.status === 'starting' || run?.status === 'inProgress';
const threadPath = (id, action = '') => '/api/threads/' + id + (action ? '/' + action : '');
const remotePage = location.pathname.startsWith('/link/');
let connectionRetry;
const viewId = [...crypto.getRandomValues(new Uint8Array(12))]
  .map((byte) => byte.toString(16).padStart(2, '0')).join('');
const draftPrefix = 'codex-link.draft:' + location.pathname + ':';
const memoryDrafts = new Map();
const sendingThreads = new Set();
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
$('message').addEventListener('input', () => {
  if (state.selected) writeDraft(state.selected.id, $('message').value);
});
let sequence = 0;
let presenceTimer;
let computerName = '';
let projectLoad = 0;
let modelLoad = 0;
const imageCacheLimit = 32 * 1024 * 1024;
const cachedImages = new Map();
const pendingImages = new Map();
let cachedImageBytes = 0;
let imageRequests = new AbortController();

function clearImageCache() {
  imageRequests.abort();
  imageRequests = new AbortController();
  pendingImages.clear();
  cachedImages.clear();
  cachedImageBytes = 0;
}

async function downloadImage(src, signal) {
  const response = await fetch(src, { signal });
  if (!response.ok) throw new Error('Image request failed: ' + response.status);
  const blob = await response.blob();
  if (!blob.size || !/^image\/(jpeg|png|gif|webp)$/i.test(blob.type)) throw new Error('Invalid image response');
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

async function loadMessageImage(image, src) {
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
      request = downloadImage(src, signal).finally(() => {
        if (!signal.aborted) pendingImages.delete(src);
      });
      pendingImages.set(src, request);
    }
    const data = await request;
    if (!signal.aborted) image.src = data;
  } catch {
    if (!signal.aborted) image.dispatchEvent(new Event('error'));
  }
}

const thumbnailObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
  if (document.hidden) return;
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

async function api(path, data, signal) {
  const response = await fetch("." + path, data === undefined ? { signal } : {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/pair') showGate();
    const error = new Error(result.error || '操作失败，请再试一次。');
    error.status = response.status;
    error.code = result.code;
    throw error;
  }
  return result;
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
  return path?.split(/[\\/]/).filter(Boolean).at(-1) ?? '本机';
}

function rowDate(timestamp) {
  const date = new Date(timestamp * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', date.toDateString() === new Date().toDateString()
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric' }).format(date);
}

function setThreadRun(run) {
  state.run = run;
  const thread = state.threads.find(entry => entry.id === state.selected?.id);
  if (!thread || !run) return;
  const running = isRunning(run);
  if ((thread.status === 'active') === running) return;
  thread.status = running ? 'active' : 'idle';
  renderList();
}

function renderList() {
  const focusedId = document.activeElement?.dataset.threadId;
  const ordered = state.archived ? state.threads : [...state.threads].sort((left, right) =>
    Number(right.status === 'active') - Number(left.status === 'active') || right.updatedAt - left.updatedAt);
  const rows = ordered.map((thread) => {
    const button = element('button', 'thread');
    button.type = 'button';
    button.dataset.threadId = thread.id;
    button.setAttribute('aria-current', String(state.selected?.id === thread.id));
    const title = element('span', 'thread-title', thread.title);
    if (readDraft(thread.id).trim()) title.prepend(element('span', 'thread-draft', '草稿'));
    const sub = element('span', 'thread-sub');
    const project = element('span', 'thread-project', folderName(thread.cwd));
    sub.append(project, element('time', '', rowDate(thread.updatedAt)));
    if (thread.status === 'active') {
      sub.append(element('span', 'thread-running', '执行中'));
    }
    const arrow = icon('chevron-right');
    arrow.classList.add('thread-chevron');
    button.append(title, sub, arrow);
    return button;
  });
  $('threads').replaceChildren(...(rows.length ? rows
    : [element('p', 'empty', state.archived ? '暂无归档会话' : '暂无会话')]));
  if (focusedId) rows.find((row) => row.dataset.threadId === focusedId)?.focus({ preventScroll: true });
}

let listPending = false;
async function refreshList(background = false) {
  if (background && listPending) return;
  listPending = true;
  const seq = ++state.refreshing;
  const path = '/api/threads?' + (state.archived ? 'archived=1' : 'limit=' + recentLimit.value);
  try {
    const result = await api(path);
    if (seq !== state.refreshing) return;
    state.workspace = result.workspace;
    $('list-error').textContent = '';
    if (background && JSON.stringify(state.threads) === JSON.stringify(result.threads)) return;
    state.threads = result.threads;
    renderList();
  } catch (error) {
    if (seq === state.refreshing) $('list-error').textContent = error.message;
    throw error;
  } finally {
    if (seq === state.refreshing) listPending = false;
  }
}

function showGate(checking = false) {
  clearTimeout(connectionRetry);
  connectionRetry = undefined;
  clearImageCache();
  setComputerName('');
  if (remotePage) {
    const form = $('pair-form');
    form.querySelector('p').textContent = checking ? '正在连接电脑…' :
      '请在电脑控制面板打开远程访问，生成二维码并用这部手机扫码。';
    for (const item of form.querySelectorAll('label,input,button')) item.hidden = true;
  }
  clearInterval(presenceTimer);
  presenceTimer = undefined;
  clearSelection();
  document.querySelectorAll('dialog[open]').forEach((dialog) => dialog.close());
  $('app').hidden = true;
  $('gate').hidden = false;
}

function showApp() {
  $('gate').hidden = true;
  $('app').hidden = false;
  startPresence();
  if (history.state?.codexThread && !state.selected) restoreThread();
}

function updateChatLocation() {
  $('cwd').textContent = [computerName, state.selected?.cwd].filter(Boolean).join(' · ');
}

function setComputerName(name) {
  computerName = name;
  $('connected-computer').textContent = name || 'Codex Link';
  $('connected-computer').title = name;
  $('desktop-computer-heading').textContent = name ? '电脑上的 Codex · ' + name : '电脑上的 Codex';
  document.title = name ? name + ' · Codex Link' : 'Codex Link';
  updateChatLocation();
}

function heartbeat() {
  if (document.hidden || $('app').hidden) return;
  const sent = ++sequence;
  void api('/api/presence', { viewId, sequence: sent, online: true }).then(({ computerName: name }) => {
    if (!$('app').hidden && sent === sequence && typeof name === 'string' && name !== computerName)
      setComputerName(name);
  }).catch(() => {});
}

function startPresence() {
  if (presenceTimer || $('app').hidden) return;
  heartbeat();
  presenceTimer = setInterval(heartbeat, 6_000);
}

function renderChat(scrollDown = false) {
  if (!state.selected) return;
  const historyUnavailable = state.chatLoading || !$('retry-history').hidden;
  $('title').textContent = state.selected.title;
  updateChatLocation();
  const model = modelChoices.get(state.selected.id)?.name ?? state.selected.model;
  const modelButton = $('choose-model');
  modelButton.textContent = model || '模型';
  modelButton.setAttribute('aria-label', model ? '切换模型，当前选择 ' + model : '切换模型');
  modelButton.title = model || '切换模型';
  modelButton.hidden = state.archived;
  modelButton.disabled = historyUnavailable || state.sending;
  $('older').hidden = !state.cursor || state.chatLoading;
  const busy = isRunning(state.run) || state.sending;
  const status = state.run;
  const canSteer = status?.status === 'inProgress' && Boolean(status.turnId);
  $('run-status').textContent = status?.error || status?.notice ||
    (busy ? (status?.status === 'starting' ? '正在连接 Codex…' :
      state.steered ? '已提交补充指令，Codex 正在处理…' : 'Codex 正在处理…') :
      status?.status === 'interrupted' ? '本轮已停止，可在这条会话继续发送。' : '');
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
  $('attach-image').disabled = historyUnavailable || state.sending || state.readingImages || state.attachments.length >= 3;
  $('message').placeholder = canSteer ? '补充本轮指令' : '发送消息给 Codex';
  $('stop').hidden = !isRunning(status);
  $('stop').disabled = !status?.turnId || !isRunning(status) || state.stopping;
  $('run-row').hidden = $('run-status').hidden && $('stop').hidden;

  const scroller = $('transcript');
  const nearEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  const messages = state.turns.flatMap((turn) => turn.messages);
  const saved = state.turns.find((turn) => turn.id === status?.turnId);
  if (status && (!saved || saved.status === 'inProgress' || isRunning(status))) {
    const ids = new Set(messages.map((message) => message.id));
    if ((status.prompt || status.images?.length) && !saved?.messages.some((message) => message.role === 'user') &&
        !status.messages.some((message) => message.role === 'user')) {
      messages.push({ role: 'user', text: status.prompt, images: status.images, timestamp: status.promptTimestamp });
    }
    for (const message of status.messages) {
      if (ids.has(message.id)) {
        const existing = messages.findIndex((entry) => entry.id === message.id);
        const savedMessage = messages[existing];
        messages[existing] = (message.timestamp == null || message.approximateTime) &&
          savedMessage.timestamp != null && !savedMessage.approximateTime
          ? { ...message, timestamp: savedMessage.timestamp, approximateTime: false }
          : message;
      } else {
        messages.push(message);
      }
    }
  }
  const nodes = messages.map(renderMessage);
  $('messages').replaceChildren(...(nodes.length ? nodes
    : [element('p', 'empty', state.chatLoading ? '正在读取会话…' : historyUnavailable ? '未能读取会话' : '还没有消息')]));
  if (scrollDown || nearEnd) scroller.scrollTop = scroller.scrollHeight;
  watchThumbnails();
}

function watchThumbnails() {
  thumbnailObserver?.disconnect();
  if (document.hidden) return;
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
  void loadMessageImage(image, src);
}

function messageImage(src, alt = '消息图片') {
  const stored = /^\/api\/images\/[a-f0-9]{64}\.(jpeg|png|webp|gif)$/.test(src);
  if (!stored && src !== '/codex-link.png' && !/^data:image\/(jpeg|png|webp);base64,/.test(src)) {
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
    if (!stored || retried) return;
    retried = true;
    setTimeout(() => {
      image.dataset.thumbnail = thumbnail;
      if (image.isConnected) watchThumbnails();
    }, 1000);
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
      if (imageSources && Object.hasOwn(imageSources, href) && !link.querySelector('img'))
        link.replaceWith(messageImage(imageSources[href], link.textContent || '消息图片'));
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
  if (message.role === 'assistant') bubble.append(element('span', 'speaker', 'Codex'));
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
  row.append(bubble, stamp);
  renderedMessages.set(message, row);
  return row;
}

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
      state.attachments = state.attachments.filter((item) => item !== attachment);
      renderAttachments();
      renderChat();
    });
    tile.append(image, remove);
    return tile;
  }));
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
  const image = file.size > imageLimit ? await compressImage(file) : file;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, url: reader.result });
    reader.onerror = () => reject(new Error('读取图片失败，请重试。'));
    reader.readAsDataURL(image);
  });
}

async function addAttachments(files) {
  if (!files.length || state.readingImages || state.sending) return;
  if (state.attachments.length + files.length > 3) {
    $('chat-error').textContent = '每条消息最多发送 3 张图片。';
    return;
  }
  if (files.some((file) => !imageType.test(file.type))) {
    $('chat-error').textContent = '请选择 JPG、PNG 或 WebP 图片。';
    return;
  }
  const selection = state.selection;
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
  state.events?.close();
  state.events = null;
  clearTimeout(state.reconnect);
  state.reconnect = null;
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
  thumbnailObserver?.disconnect();
  if ($('image-dialog').open) $('image-dialog').close();
  if ($('model-dialog').open) $('model-dialog').close();
  $('older').disabled = false;
  $('conversation').hidden = true;
  $('blank').hidden = false;
  $('app').dataset.view = 'list';
  $('chat-error').textContent = '';
}

async function readLatest(id, selection, preserveOlder = false, latestOnly = false) {
  const query = latestOnly ? '?latest=1' : '?stream=1';
  const result = await api(threadPath(id) + query, undefined, state.conversationRequest.signal);
  if (selection !== state.selection) return;
  state.selected = result.thread;
  const ids = new Set(result.turns.map((turn) => turn.id));
  if (preserveOlder && (latestOnly || !ids.size || state.turns.some((turn) => ids.has(turn.id)))) {
    state.turns = [...state.turns.filter((turn) => !ids.has(turn.id)), ...result.turns];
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
    if (document.hidden || selection !== state.selection || state.run?.key !== run.key) return;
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
    if (state.run?.key !== key) return;
    const messages = new Map(state.run.messages.map((message) => [message.id, message]));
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
      if (selection === state.selection && !document.hidden && !state.events) observe(id, selection, true);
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
  if (!document.hidden && !state.events) observe(id, selection);
}

$('retry-history').addEventListener('click', async () => {
  const selection = state.selection;
  $('retry-history').disabled = true;
  try { await refreshChatHistory(state.selected.id, selection); }
  catch (error) { if (selection === state.selection) $('chat-error').textContent = error.message; }
  finally { if (selection === state.selection) $('retry-history').disabled = false; }
});

async function openThread(thread, recordHistory = true) {
  if (recordHistory) {
    const route = { codexThread: thread.id, archived: state.archived };
    if (history.state?.codexThread) history.replaceState(route, '');
    else history.pushState(route, '');
  }
  clearSelection();
  const selection = state.selection;
  state.conversationRequest = new AbortController();
  state.selected = thread;
  $('message').value = readDraft(thread.id);
  state.sending = sendingThreads.has(thread.id);
  state.chatLoading = true;
  $('app').dataset.view = 'chat';
  $('blank').hidden = true;
  $('conversation').hidden = false;
  renderList();
  renderChat();
  try {
    await refreshChatHistory(thread.id, selection, false);
  } catch (error) {
    if (selection === state.selection) {
      $('chat-error').textContent = error.message;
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
  clearSelection();
  state.archived = archived;
  state.threads = [];
  $('recent').setAttribute('aria-pressed', String(!archived));
  $('archived').setAttribute('aria-pressed', String(archived));
  recentLimit.hidden = archived;
  renderList();
  await refreshList();
}

async function during(form, task, errorId) {
  const buttons = [...form.querySelectorAll('button')];
  buttons.forEach((button) => { button.disabled = true; });
  $(errorId).textContent = '';
  try {
    await task();
  } catch (error) {
    $(errorId).textContent = error.message;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

$('pair-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void during(event.currentTarget, async () => {
    await api('/api/pair', { pin: $('pin').value });
    $('pin').value = '';
    showApp();
    await refreshList();
  }, 'pair-error');
});

$('threads').addEventListener('click', (event) => {
  const id = event.target.closest('button[data-thread-id]')?.dataset.threadId;
  const thread = state.threads.find((entry) => entry.id === id);
  if (thread) void openThread(thread);
});
function showList() {
  clearSelection();
  renderList();
  void refreshList().catch(() => {});
}
function restoreThread() {
  const { codexThread, archived } = history.state;
  state.archived = Boolean(archived);
  $('recent').setAttribute('aria-pressed', String(!state.archived));
  $('archived').setAttribute('aria-pressed', String(state.archived));
  recentLimit.hidden = state.archived;
  const thread = state.threads.find(entry => entry.id === codexThread);
  void openThread(thread ?? { id: codexThread, title: '' }, false);
}
function backToList() {
  if (history.state?.codexThread) history.back();
  else showList();
}
window.addEventListener('popstate', () => {
  if ($('app').hidden) return;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  if (history.state?.codexThread) restoreThread();
  else showList();
});
$('back').addEventListener('click', backToList);
for (const tab of ['recent', 'archived']) {
  $(tab).addEventListener('click', () => {
    if (history.state?.codexThread) history.back();
    void switchList(tab === 'archived').catch(() => {});
  });
}
recentLimit.addEventListener('change', () => {
  try { localStorage.setItem(recentLimitPreference, recentLimit.value); } catch {}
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
  const list = refreshList();
  const sequence = state.refreshing;
  let chat;
  if (state.selected && !state.chatLoading) {
    $('chat-error').textContent = '';
    chat = refreshChatHistory(state.selected.id, selection);
  }
  const [listResult, chatResult] = await Promise.allSettled([list, chat]);
  button.disabled = false;
  if (sequence !== state.refreshing || $('app').hidden) {
    feedback.textContent = '';
    return;
  }
  const chatFailed = chatResult.status === 'rejected' && selection === state.selection;
  if (chatFailed) $('chat-error').textContent = chatResult.reason.message;
  feedback.textContent = listResult.status === 'rejected' || chatFailed ? '刷新失败' : '已刷新';
  refreshFeedbackTimer = setTimeout(() => { feedback.textContent = ''; }, 2500);
});

function updateWorkspaceOptions() {
  const project = state.projects.find(({ id }) => id === $('project').value);
  const roots = project?.roots.length ? project.roots : [state.workspace, ...state.threads.map(({ cwd }) => cwd)];
  const known = new Set(roots);
  $('workspace').replaceChildren(...[...known].filter(Boolean).map((path) => new Option(path, path)));
}

async function openNewDialog() {
  const load = ++projectLoad;
  const dialog = $('new-dialog');
  const select = $('project');
  const active = () => load === projectLoad && dialog.open;
  select.disabled = true;
  select.replaceChildren(new Option('正在读取项目…', ''));
  $('workspace').disabled = true;
  $('new-create').disabled = true;
  $('new-error').textContent = '';
  dialog.showModal();
  let projects = [];
  try {
    ({ projects } = await api('/api/projects'));
  } catch {
    if (active()) $('new-error').textContent = '项目列表读取失败，请关闭后重新打开。';
  }
  if (!active()) return;
  state.projects = projects;
  select.replaceChildren(new Option('未分组', ''), ...projects.map(({ id, name }) => new Option(name, id)));
  updateWorkspaceOptions();
  select.disabled = false;
  $('workspace').disabled = false;
  $('new-create').disabled = false;
}

$('new').addEventListener('click', () => { void openNewDialog(); });
$('project').addEventListener('change', updateWorkspaceOptions);
$('new-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('new-create').disabled) return;
  void during(event.currentTarget, async () => {
    const { thread } = await api('/api/threads', {
      projectId: $('project').value || undefined,
      cwd: $('workspace').value || undefined,
    });
    $('new-dialog').close();
    if (state.archived) await switchList(false);
    else void refreshList().catch(() => {});
    await openThread(thread);
    $('message').focus();
  }, 'new-error');
});

$('choose-model').addEventListener('click', async () => {
  const { id } = state.selected;
  const load = ++modelLoad;
  const selection = state.selection;
  const dialog = $('model-dialog');
  const option = $('model-option');
  const apply = $('model-apply');
  const current = () => dialog.open && selection === state.selection && load === modelLoad;
  $('model-current').textContent = '';
  $('model-error').textContent = '';
  option.replaceChildren(new Option('正在读取模型…', ''));
  option.disabled = apply.disabled = true;
  dialog.showModal();
  try {
    const result = await api(threadPath(id, 'models'), undefined, state.conversationRequest.signal);
    if (!current()) return;
    const activeModel = result.models.find(({ id }) => id === result.current)?.name ?? result.current;
    $('model-current').textContent = activeModel ? '当前使用 ' + activeModel : '当前使用电脑的默认模型';
    option.replaceChildren(new Option('沿用当前模型', ''),
      ...result.models.map(({ id, name }) => new Option(name, id)));
    option.value = modelChoices.get(id)?.id ?? '';
    if (option.selectedIndex < 0) option.value = '';
    option.disabled = apply.disabled = false;
  } catch (error) {
    if (current()) $('model-error').textContent = error.message;
  }
});

$('model-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('model-apply').disabled || !state.selected) return;
  const option = $('model-option');
  const id = state.selected.id;
  if (option.value) modelChoices.set(id, { id: option.value, name: option.selectedOptions[0].text });
  else modelChoices.delete(id);
  $('model-dialog').close();
  renderChat();
});

$('actions').addEventListener('click', () => {
  if (!state.selected) return;
  $('name').value = state.selected.title.slice(0, 160);
  $('manage-project-path').textContent = state.selected.cwd || '未记录';
  $('archive-action').textContent = state.archived ? '恢复' : '归档';
  $('manage-error').textContent = '';
  $('manage-dialog').showModal();
});
$('manage-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void during(event.currentTarget, async () => {
    const id = state.selected.id;
    const name = $('name').value.trim();
    await api(threadPath(id, 'rename'), { name });
    if (state.selected?.id === id) {
      state.selected.title = name;
      renderChat();
    }
    $('manage-dialog').close();
    await refreshList();
  }, 'manage-error');
});
$('archive-action').addEventListener('click', () => {
  void during($('manage-form'), async () => {
    await api(threadPath(state.selected.id, state.archived ? 'restore' : 'archive'), {});
    $('manage-dialog').close();
    backToList();
  }, 'manage-error');
});
for (const button of document.querySelectorAll('[data-close]')) {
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
  const running = isRunning(state.run);
  const turnId = state.run?.turnId;
  if (running && (!turnId || state.run.status !== 'inProgress')) return;
  const { id } = state.selected;
  const selection = state.selection;
  sendingThreads.add(id);
  state.sending = true;
  if (!running) state.steered = false;
  $('chat-error').textContent = '';
  state.attachments = [];
  renderAttachments();
  renderChat(true);
  const payload = { text, images: attachments.map(({ url }) => url) };
  try {
    if (running) {
      await api(threadPath(id, 'steer'), { ...payload, turnId });
      if (selection === state.selection) {
        state.steered = true;
      }
    } else {
      const selectedModel = modelChoices.get(id);
      const { run, modelApplied } = await api(threadPath(id, 'send'), { ...payload, model: selectedModel?.id });
      if (modelApplied && modelChoices.get(id) === selectedModel) modelChoices.delete(id);
      if (selection === state.selection) {
        if (modelApplied && selectedModel) state.selected.model = selectedModel.id;
        if (state.run?.key !== run.key) setThreadRun(run);
      }
    }
    if (readDraft(id) === draft) writeDraft(id, '');
    if (state.selected?.id === id && $('message').value === draft) $('message').value = '';
  } catch (error) {
    if (selection !== state.selection) return;
    state.attachments = attachments;
    renderAttachments();
    if (error.code === 'thread_in_use') state.run = null;
    $('chat-error').textContent = error.message;
  } finally {
    sendingThreads.delete(id);
    if (state.selected?.id === id) {
      state.sending = false;
      renderChat(true);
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
  state.stopping = true;
  renderChat();
  try {
    await api(threadPath(state.selected.id, 'stop'), {});
  } catch (error) {
    if (selection === state.selection) $('chat-error').textContent = error.message;
  } finally {
    if (selection === state.selection) {
      state.stopping = false;
      renderChat();
    }
  }
});

$('older').addEventListener('click', async () => {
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
    renderChat();
    scroller.scrollTop = top + scroller.scrollHeight - height;
  } catch (error) {
    if (selection === state.selection) $('chat-error').textContent = error.message;
  } finally {
    if (selection === state.selection) $('older').disabled = false;
  }
});

document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {
    thumbnailObserver?.disconnect();
    state.events?.close();
    state.events = null;
    return;
  }
  if ($('app').hidden) {
    if (connectionRetry !== undefined) void connectApp();
    return;
  }
  heartbeat();
  if (state.selected && !state.chatLoading) {
    const { id } = state.selected;
    const selection = state.selection;
    await refreshChatHistory(id, selection).catch(() => {
      if (selection === state.selection && !document.hidden && !state.events && $('retry-history').hidden)
        observe(id, selection, true);
    });
  } else if (!state.selected) {
    void refreshList().catch(() => {});
  }
});

window.addEventListener('pagehide', () => {
  if (!presenceTimer) return;
  clearInterval(presenceTimer);
  presenceTimer = undefined;
  const payload = new Blob([JSON.stringify({ viewId, sequence: ++sequence, online: false })],
    { type: 'application/json' });
  navigator.sendBeacon('./api/presence', payload);
});
window.addEventListener('pageshow', startPresence);

setInterval(() => {
  if (!document.hidden && !$('app').hidden && !state.selected && !state.archived) {
    void refreshList(true).catch(() => {});
  }
}, 12000);

const desktopDialog = $('desktop-dialog');
let desktopWatch = 0;
let desktopTimer;

function desktopView(message, mode) {
  $('desktop-status').textContent = message;
  for (const action of ['start', 'restart']) {
    $('desktop-' + action).hidden = mode === 'confirm';
    $('desktop-' + action).disabled = mode === 'busy';
  }
  $('desktop-confirm').hidden = mode !== 'confirm';
}

async function checkDesktop(action, polling = false) {
  clearTimeout(desktopTimer);
  const watch = ++desktopWatch;
  if (!polling) desktopView(action ? '正在发送指令…' : '正在连接电脑…', 'busy');
  try {
    const job = await api('/api/desktop' + (action ? '/' + action : ''), action ? {} : undefined, AbortSignal.timeout(8000));
    if (watch !== desktopWatch) return;
    if (job.state !== 'running') {
      desktopView(job.message || 'Codex 关闭或崩溃后，可以从这里启动。', 'ready');
      if (job.state === 'done') void refreshList().catch(() => {});
      return;
    }
    desktopView(job.action === 'restart' ? '正在重启，等待电脑重新连接…' : '正在启动，等待 Codex 连接…', 'busy');
  } catch (error) {
    if (watch !== desktopWatch) return;
    if (error.status && error.status < 500) {
      desktopView(error.status === 404 ? '请更新电脑上的 Codex Link。' : error.message, 'busy');
      return;
    }
    desktopView('暂时无法确认电脑状态，正在重新连接…', 'busy');
  }
  desktopTimer = setTimeout(() => void checkDesktop(undefined, true), 2500);
}

$('desktop-controls').addEventListener('click', () => {
  desktopDialog.showModal();
  void checkDesktop();
});
desktopDialog.addEventListener('close', () => { desktopWatch++; clearTimeout(desktopTimer); });
$('desktop-start').addEventListener('click', () => void checkDesktop('start'));
$('desktop-restart').addEventListener('click', () => {
  desktopView('重启会关闭电脑上的 Codex，可能中断正在执行的任务。手机会短暂断开。', 'confirm');
});
$('desktop-confirm').addEventListener('click', () => void checkDesktop('restart'));

if (remotePage) {
  showGate(true);
  if (window.isSecureContext && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(error => console.warn('远程应用注册失败', error));
  }
}
async function connectApp() {
  clearTimeout(connectionRetry);
  connectionRetry = undefined;
  try {
    await api('/api/desktop', undefined, AbortSignal.timeout?.(8000)).catch(error => {
      if (error.status === 404) return refreshList();
      throw error;
    });
    $('pair-error').textContent = '';
    showApp();
    void refreshList().catch(() => {});
  } catch (error) {
    if (error.status === 401) { $('pair-error').textContent = ''; return; }
    if (remotePage && (!error.status || error.status >= 500 || error.status === 429)) {
      $('pair-form').querySelector('p').textContent = '暂时连不上电脑，正在等待重新连接…';
      connectionRetry = setTimeout(() => { if (!document.hidden) void connectApp(); }, 3000);
    }
    $('pair-error').textContent = error.message;
  }
}
void connectApp();

import { clearImageCache, mountChatPane } from './chat-pane.mjs';

const $ = (id) => document.getElementById(id);
const remotePage = location.pathname.startsWith('/link/');
let connectionRetry;
const viewId = [...crypto.getRandomValues(new Uint8Array(12))]
  .map((byte) => byte.toString(16).padStart(2, '0')).join('');
let sequence = 0;
let presenceTimer;
let computerName = '';

function routes() {
  const current = history.state;
  if (current?.chats) return current.chats;
  if (typeof current?.codexThread === 'string') {
    const provider = current.codexThread.startsWith('agy-') ? 'antigravity' : 'codex';
    return { [provider]: { id: current.codexThread, archived: current.archived } };
  }
  return {};
}

const agentSwitch = $('agent-switch');
const agentButtons = [...agentSwitch.querySelectorAll('[data-agent]')];

function routedAgent() {
  const active = history.state?.activeAgent;
  if (agentButtons.some(button => button.dataset.agent === active)) return active;
  const chats = routes();
  return chats.antigravity?.id && !chats.codex?.id ? 'antigravity' : 'codex';
}

function showAgent(provider) {
  $('panes').dataset.active = provider;
  for (const button of agentButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.agent === provider));
  }
}

function navigate(provider, route, push) {
  const next = { chats: { ...routes(), [provider]: route }, activeAgent: provider };
  if (push) history.pushState(next, '');
  else history.replaceState(next, '');
  showAgent(provider);
  syncAntigravityPane();
}

function addPane(provider) {
  const root = $('pane-template').content.firstElementChild.cloneNode(true);
  root.id = 'pane-' + provider;
  const pane = mountChatPane(root, provider, api, navigate);
  root.querySelector('[data-ui="chat-settings"]').addEventListener('click', showSettings);
  $('panes').append(root);
  return pane;
}

const codexPane = addPane('codex');
let agyPane;
let agyVisible = false;

function syncAntigravityPane(restoreRoute = false) {
  if ($('app').hidden) return;
  const route = routes().antigravity;
  const visible = $('panes').dataset.active === 'antigravity' || getComputedStyle(agentSwitch).display === 'none';
  if (!agyPane && (visible || route?.id)) agyPane = addPane('antigravity');
  if (visible && !agyVisible) agyPane.activate(route);
  else if (!visible && agyVisible) agyPane.pause();
  else if (visible && restoreRoute) agyPane.restore(route);
  agyVisible = visible;
}

showAgent(routedAgent());
for (const button of agentButtons) {
  button.addEventListener('click', () => {
    const provider = button.dataset.agent;
    if (provider === $('panes').dataset.active) return;
    history.pushState({ chats: routes(), activeAgent: provider }, '');
    showAgent(provider);
    syncAntigravityPane();
  });
}

window.addEventListener('resize', () => syncAntigravityPane());
window.addEventListener('popstate', () => {
  if ($('app').hidden) return;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  const current = routes();
  showAgent(routedAgent());
  codexPane.restore(current.codex);
  syncAntigravityPane(true);
});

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

function showGate() {
  clearTimeout(connectionRetry);
  connectionRetry = undefined;
  clearTimeout(wslTimer);
  wslTimer = undefined;
  wslWatch++;
  wslWasWaking = false;
  clearImageCache();
  setComputerName('');
  if (remotePage) {
    const form = $('pair-form');
    form.querySelector('p').textContent = '请在电脑控制面板打开远程访问，生成二维码并用这部手机扫码。';
    for (const item of form.querySelectorAll('label,input,button')) item.hidden = true;
  }
  clearInterval(presenceTimer);
  presenceTimer = undefined;
  codexPane.setWslWaking('');
  agyPane?.setWslWaking('');
  codexPane.reset();
  agyPane?.reset();
  agyVisible = false;
  document.querySelectorAll('dialog[open]').forEach((dialog) => dialog.close());
  $('app').hidden = true;
  $('connection').hidden = true;
  $('gate').hidden = false;
}

function showApp() {
  $('connection').hidden = true;
  $('gate').hidden = true;
  $('app').hidden = false;
  startPresence();
  codexPane.activate(routes().codex);
  syncAntigravityPane();
  void checkWsl();
}

function setComputerName(name) {
  computerName = name;
  document.querySelector('meta[name="apple-mobile-web-app-title"]').content = name || 'sanRelay';
  const manifest = document.querySelector('link[rel="manifest"]');
  if (manifest) {
    const url = new URL('./manifest.webmanifest', document.baseURI);
    if (name) url.searchParams.set('name', name);
    if (manifest.href !== url.href) manifest.href = url.href;
  }
  $('connected-computer').textContent = name || 'sanRelay';
  $('connected-computer').title = name;
  $('settings-computer').textContent = name;
  document.title = name ? name + ' · sanRelay' : 'sanRelay';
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


$('pair-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  $('pair-error').textContent = '';
  try {
    await api('/api/pair', { pin: $('pin').value });
    $('pin').value = '';
    showApp();
  } catch (error) { $('pair-error').textContent = error.message; }
  finally { button.disabled = false; }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && $('app').hidden && connectionRetry !== undefined) void connectApp();
  if (!$('app').hidden) {
    heartbeat();
    void codexPane.resume();
    if (agyVisible) void agyPane.resume();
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
  if (!document.hidden && !$('app').hidden) codexPane.pollList();
}, 12000);

setInterval(() => {
  if (!document.hidden && !$('app').hidden && agyVisible) agyPane.pollList();
}, 3000);

const desktopDialog = $('desktop-dialog');
const restartButton = $('desktop-restart');
const restartConfirmation = $('desktop-restart-confirmation');
let desktopWatch = 0;
let desktopTimer;

function showRestartConfirmation(show) {
  $('desktop-actions').hidden = show;
  restartConfirmation.hidden = !show;
}

function desktopView(message, mode) {
  showRestartConfirmation(false);
  $('desktop-status').textContent = message;
  restartButton.disabled = mode === 'busy';
}

async function checkDesktop(action, polling = false) {
  clearTimeout(desktopTimer);
  const watch = ++desktopWatch;
  if (!polling) desktopView(action ? '正在发送指令…' : '正在连接电脑…', 'busy');
  try {
    const job = await api('/api/desktop' + (action ? '/' + action : ''), action ? {} : undefined, AbortSignal.timeout(8000));
    if (watch !== desktopWatch) return;
    if (job.state !== 'running') {
      desktopView(job.message || 'Codex 未运行时，重启也会启动它。', 'ready');
      if (job.state === 'done') codexPane.pollList();
      return;
    }
    desktopView(job.action === 'restart' ? '正在重启，等待电脑重新连接…' : '正在启动，等待 Codex 连接…', 'busy');
  } catch (error) {
    if (watch !== desktopWatch) return;
    if (error.status && error.status < 500) {
      desktopView(error.status === 404 ? '请更新电脑上的 sanRelay。' : error.message, 'busy');
      return;
    }
    desktopView('暂时无法确认电脑状态，正在重新连接…', 'busy');
  }
  desktopTimer = setTimeout(() => void checkDesktop(undefined, true), 2500);
}

const agyRestartButton = $('agy-desktop-restart');
const agyRestartConfirmation = $('agy-desktop-restart-confirmation');
let agyDesktopWatch = 0;
let agyDesktopTimer;

function showAgyRestartConfirmation(show) {
  $('agy-desktop-actions').hidden = show;
  agyRestartConfirmation.hidden = !show;
}

function agyDesktopView(message, mode) {
  showAgyRestartConfirmation(false);
  $('agy-desktop-status').textContent = message;
  agyRestartButton.disabled = mode === 'busy';
}

async function checkAgyDesktop(action, polling = false) {
  clearTimeout(agyDesktopTimer);
  const watch = ++agyDesktopWatch;
  if (!polling) agyDesktopView(action ? '正在发送指令…' : '正在检查状态…', 'busy');
  try {
    const signal = AbortSignal.timeout(8000);
    const job = await api('/api/desktop/antigravity' + (action ? '/' + action : ''), action ? {} : undefined, signal);
    if (watch !== agyDesktopWatch) return;
    if (job.state !== 'running') {
      let message = job.message;
      if (!action && (job.state === 'idle' || job.state === 'done')) {
        const info = await api('/api/projects/antigravity', undefined, signal).catch(() => null);
        if (watch !== agyDesktopWatch) return;
        if (info?.desktop) {
          message = info.desktop.connected
            ? 'Antigravity 已连接，可直接新建和续聊桌面项目。'
            : info.desktop.boundProjectId
              ? 'Antigravity 未运行时，重启也会启动它。'
              : '桌面会话组件尚未连接。Antigravity 未运行时重启会启动它，请在 Automations 中启用「sanRelay 桌面会话」。';
        }
      }
      agyDesktopView(message || 'Antigravity 未运行时，重启也会启动它。', 'ready');
      if (job.state === 'done') agyPane?.pollList();
      return;
    }
    agyDesktopView(job.action === 'restart'
      ? '正在重启 Antigravity，等待桌面会话组件连接…'
      : '正在启动 Antigravity，等待桌面会话组件连接…', 'busy');
  } catch (error) {
    if (watch !== agyDesktopWatch) return;
    if (error.status && error.status < 500) {
      agyDesktopView(error.status === 404 ? '请更新并重启电脑上的 sanRelay。' : error.message, 'busy');
      return;
    }
    agyDesktopView('暂时无法确认 Antigravity 状态，正在重新连接…', 'busy');
  }
  agyDesktopTimer = setTimeout(() => void checkAgyDesktop(undefined, true), 2500);
}

const wslSection = $('wsl-section');
const wslToggle = $('wsl-toggle');
const wslStatus = $('wsl-status');
let wslWatch = 0;
let wslTimer;
let wslWasWaking = false;

function wslWakingMessage(status) {
  if (!status?.waking) return '';
  const names = (status.wakingDistros?.length ? status.wakingDistros : status.installed || []).join('、');
  return names ? `正在唤醒 WSL（${names}）…` : '正在唤醒 WSL…';
}

function renderWsl(status) {
  const wakingText = wslWakingMessage(status);
  codexPane.setWslWaking(wakingText);
  agyPane?.setWslWaking(wakingText);
  if (!status?.available) {
    wslSection.hidden = true;
    return;
  }
  wslSection.hidden = false;
  wslToggle.checked = Boolean(status.enabled);
  wslToggle.disabled = Boolean(status.waking);
  if (status.waking) {
    wslStatus.textContent = wakingText;
  } else if (status.error) {
    wslStatus.textContent = status.error;
  } else if (status.active) {
    wslStatus.textContent = `已连接 ${status.running.join('、')}，会话列表与新建会话已包含 WSL。`;
  } else if (status.running?.length) {
    wslStatus.textContent = `已关闭 WSL 会话连接（${status.running.join('、')} 仍在后台运行）。`;
  } else {
    wslStatus.textContent = `检测到 ${status.installed.join('、')} 当前未运行。开启后将唤醒并加载会话。`;
  }
}

async function checkWsl(enabled) {
  clearTimeout(wslTimer);
  const watch = ++wslWatch;
  const toggling = typeof enabled === 'boolean';
  if (toggling) {
    wslToggle.disabled = true;
    wslStatus.textContent = enabled ? '正在唤醒 WSL…' : '正在关闭 WSL 会话连接…';
  }
  try {
    const status = await api('/api/projects/wsl', toggling ? { enabled } : undefined, AbortSignal.timeout(8000));
    if (watch !== wslWatch) return;
    renderWsl(status);
    const finishedWake = wslWasWaking && !status.waking;
    wslWasWaking = Boolean(status.waking);
    if (status.waking) {
      wslTimer = setTimeout(() => void checkWsl(), 1200);
      return;
    }
    if (toggling || finishedWake) {
      codexPane.refreshWslState();
      agyPane?.refreshWslState();
    }
  } catch (error) {
    if (watch !== wslWatch) return;
    if (error.status === 404) {
      wslSection.hidden = true;
      codexPane.setWslWaking('');
      agyPane?.setWslWaking('');
      return;
    }
    if (toggling) {
      wslToggle.checked = !enabled;
      wslToggle.disabled = false;
      wslStatus.textContent = error.message;
    }
  }
}
wslToggle.addEventListener('change', () => {
  void checkWsl(wslToggle.checked);
});

const settingsLimit = $('settings-limit');
for (const option of $('codex-recent-limit').options) settingsLimit.add(option.cloneNode(true));
function activeLimit() {
  return $($('panes').dataset.active + '-recent-limit');
}
settingsLimit.addEventListener('change', () => {
  const limit = activeLimit();
  limit.value = settingsLimit.value;
  limit.dispatchEvent(new Event('change'));
});
function showSettings() {
  settingsLimit.value = activeLimit().value;
  $('limit-setting').querySelector('label').textContent =
    ($('panes').dataset.active === 'codex' ? 'Codex' : 'Antigravity') + ' 最近会话';
  desktopDialog.showModal();
  $('desktop-heading').focus({ preventScroll: true });
  void checkDesktop();
  void checkAgyDesktop();
  void checkWsl();
}
$('desktop-controls').addEventListener('click', showSettings);
desktopDialog.addEventListener('close', () => {
  desktopDialog.returnValue = '';
  desktopWatch++;
  agyDesktopWatch++;
  clearTimeout(desktopTimer);
  clearTimeout(agyDesktopTimer);
});
restartButton.addEventListener('click', () => {
  showRestartConfirmation(true);
  $('desktop-cancel-restart').focus();
});
function cancelRestart() {
  showRestartConfirmation(false);
  restartButton.focus();
}
$('desktop-cancel-restart').addEventListener('click', cancelRestart);
agyRestartButton.addEventListener('click', () => {
  showAgyRestartConfirmation(true);
  $('agy-desktop-cancel-restart').focus();
});
function cancelAgyRestart() {
  showAgyRestartConfirmation(false);
  agyRestartButton.focus();
}
$('agy-desktop-cancel-restart').addEventListener('click', cancelAgyRestart);
desktopDialog.addEventListener('cancel', event => {
  if (!restartConfirmation.hidden) {
    event.preventDefault();
    cancelRestart();
    return;
  }
  if (!agyRestartConfirmation.hidden) {
    event.preventDefault();
    cancelAgyRestart();
  }
});
$('desktop-confirm').addEventListener('click', () => {
  if (!desktopDialog.open || restartConfirmation.hidden) return;
  void checkDesktop('restart');
  $('desktop-heading').focus({ preventScroll: true });
});
$('agy-desktop-confirm').addEventListener('click', () => {
  if (!desktopDialog.open || agyRestartConfirmation.hidden) return;
  void checkAgyDesktop('restart');
  $('desktop-heading').focus({ preventScroll: true });
});

if (remotePage && window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(error => console.warn('远程应用注册失败', error));
}
async function connectApp() {
  clearTimeout(connectionRetry);
  connectionRetry = undefined;
  try {
    const signal = AbortSignal.timeout?.(8000);
    await api('/api/desktop', undefined, signal).catch(error => {
      if (error.status === 404) return api('/api/threads?limit=10', undefined, signal);
      throw error;
    });
    $('pair-error').textContent = '';
    showApp();
  } catch (error) {
    if (error.status === 401) return;
    const status = $('connection-status');
    if (!error.status || error.status >= 500 || error.status === 429) {
      status.textContent = '暂时连不上电脑，正在等待重新连接…';
      connectionRetry = setTimeout(() => { if (!document.hidden) void connectApp(); }, 3000);
    } else {
      status.textContent = error.message;
    }
  }
}
void connectApp();

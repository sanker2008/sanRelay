import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { antigravityExecutable, desktopBridgeStatus, installDesktopBridge } from './agy-desktop.mjs';
import { runtimeFile, writeState } from './service-control.mjs';

const messages = {
  20: '共享服务未就绪，可以选择重启 Codex。',
  21: 'Codex 已在电脑上运行。如需重新连接，请选择重启。',
  22: 'Codex 已运行并连接。',
  23: '电脑上未找到 Codex 桌面应用。',
  24: 'Codex 未能退出。',
  25: '已发出启动命令，但未等到桌面连接。',
  26: '共享服务未能重新启动。',
  27: '电脑未能启动 Codex。',
  31: 'Antigravity 已在电脑上运行，但桌面会话组件暂未连接。请检查 Automations 或选择重启。',
  32: 'Antigravity 已运行并连接。',
  33: '电脑上未找到 Antigravity 桌面应用。',
  34: 'Antigravity 未能退出。',
  35: 'Antigravity 已启动，但未等到桌面会话组件连接，请检查 Automations。',
  36: 'Antigravity 已启动，但尚未在 Automations 中启用「sanRelay 桌面会话」。',
  37: '电脑未能启动 Antigravity。',
};

function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function launch(port, address, action, id, target = 'codex') {
  const args = target === 'antigravity'
    ? [fileURLToPath(import.meta.url), 'agy', port, address, action, id]
    : [fileURLToPath(import.meta.url), port, address, action, id];
  const child = spawn(process.execPath, args, {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  const resultName = target === 'antigravity' ? 'agy-desktop-result' : 'desktop-result';
  const failCode = target === 'antigravity' ? 37 : 27;
  child.once('error', () => writeState(runtimeFile(resultName, port), { id, code: failCode }));
  child.unref();
}

export function desktopControl(port, address, run = launch) {
  const codexFile = runtimeFile('desktop-action', port);
  const agyFile = runtimeFile('agy-desktop-action', port);

  function statusFor(target) {
    const isAgy = target === 'antigravity';
    const file = isAgy ? agyFile : codexFile;
    const resultFile = runtimeFile(isAgy ? 'agy-desktop-result' : 'desktop-result', port);
    const job = read(file);
    if (!job) return { state: 'idle' };
    const result = read(resultFile);
    if (result?.id === job.id) {
      const code = result.code;
      const okCodes = isAgy ? [0, 32] : [0, 22];
      return {
        ...job,
        state: okCodes.includes(code) ? 'done' : 'error',
        message: code === 0
          ? (isAgy ? 'Antigravity 已连接。' : 'Codex 已连接。')
          : messages[code] || '操作未完成，请检查电脑上的 sanRelay。',
      };
    }
    if (Date.now() - job.time > 150000) return { ...job, state: 'error', message: '等待结果超时，请检查电脑连接。' };
    return { ...job, state: 'running' };
  }

  return (method, path) => {
    if (method === 'GET' && path === '/api/desktop') {
      const job = statusFor('codex');
      if (job.state === 'running' || job.state === 'error') return [200, job];
      const desktop = read(runtimeFile('desktop', port));
      const web = read(runtimeFile('web', port));
      const connected = Boolean(web?.ready && desktop?.desktop > 0 && desktop.pid === web.pid);
      return [200, { ...job, connected, message: connected ? '共享 Codex 已连接。'
        : '桌面尚未连接共享 Codex。要从手机补充指令，请等电脑任务结束后点「重启 Codex」。' }];
    }
    if (method === 'GET' && path === '/api/desktop/antigravity') return [200, statusFor('antigravity')];

    let target = 'codex';
    let action = null;
    if (path === '/api/desktop/start') action = 'start';
    else if (path === '/api/desktop/restart') action = 'restart';
    else if (path === '/api/desktop/antigravity/start') { target = 'antigravity'; action = 'start'; }
    else if (path === '/api/desktop/antigravity/restart') { target = 'antigravity'; action = 'restart'; }

    if (method !== 'POST' || !action) return [404, { error: '地址无效。' }];
    const current = statusFor(target);
    if (current.state === 'running') return [202, current];
    const job = { action, id: randomUUID(), time: Date.now() };
    writeState(target === 'antigravity' ? agyFile : codexFile, job);
    run(port, address, action, job.id, target);
    return [202, { ...job, state: 'running' }];
  };
}

function isAntigravityRunning() {
  const result = spawnSync('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'], {
    windowsHide: true, encoding: 'utf8', timeout: 8000,
  });
  return /^"Antigravity\.exe"/im.test(result.stdout ?? '');
}

async function stopAntigravity() {
  spawnSync('taskkill', ['/IM', 'Antigravity.exe'], { windowsHide: true, stdio: 'ignore', timeout: 8000 });
  for (let i = 0; i < 16; i++) {
    if (!isAntigravityRunning()) return true;
    await delay(500);
  }
  spawnSync('taskkill', ['/F', '/IM', 'Antigravity.exe'], { windowsHide: true, stdio: 'ignore', timeout: 8000 });
  for (let i = 0; i < 10; i++) {
    if (!isAntigravityRunning()) return true;
    await delay(500);
  }
  return !isAntigravityRunning();
}

async function runAntigravityAction(action) {
  await installDesktopBridge().catch(() => {});
  const exe = antigravityExecutable();
  if (!exe) return 33;
  if (action === 'restart' && isAntigravityRunning()) {
    if (!(await stopAntigravity())) return 34;
  }
  if (action === 'start' && isAntigravityRunning()) {
    const initial = await desktopBridgeStatus();
    if (initial.connected) return 32;
    if (!initial.boundProjectId) return 36;
    for (let i = 0; i < 6; i++) {
      await delay(1500);
      if ((await desktopBridgeStatus()).connected) return 0;
    }
    return 31;
  }
  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch {
    return 37;
  }
  const deadline = Date.now() + 45_000;
  const startedAt = Date.now();
  while (Date.now() < deadline) {
    await delay(1500);
    const st = await desktopBridgeStatus();
    if (st.connected) return 0;
    if (Date.now() - startedAt >= 12_000 && isAntigravityRunning() && !st.boundProjectId) return 36;
  }
  return isAntigravityRunning() ? 35 : 37;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === 'agy') {
    const [port, , action, id] = process.argv.slice(3);
    const code = await runAntigravityAction(action).catch(() => 37);
    writeState(runtimeFile('agy-desktop-result', port), { id, code });
  } else {
    const [port, address, action, id] = process.argv.slice(2);
    const script = fileURLToPath(new URL('../open-desktop.ps1', import.meta.url));
    const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-Port', port, '-Address', address, '-WaitForDesktop'];
    if (action === 'restart') args.push('-Restart');
    const result = spawnSync(powershell, args, { windowsHide: true, stdio: 'ignore', timeout: 120000 });
    writeState(runtimeFile('desktop-result', port), { id, code: result.status ?? 27 });
  }
}

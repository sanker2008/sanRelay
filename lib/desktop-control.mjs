import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
};

function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function launch(port, address, action, id) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), port, address, action, id], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  child.once('error', () => writeState(runtimeFile('desktop-result', port), { id, code: 27 }));
  child.unref();
}

export function desktopControl(port, address, run = launch) {
  const file = runtimeFile('desktop-action', port);
  function status() {
    const job = read(file);
    if (!job) return { state: 'idle' };
    const result = read(runtimeFile('desktop-result', port));
    if (result?.id === job.id) {
      const code = result.code;
      return { ...job, state: [0, 22].includes(code) ? 'done' : 'error',
        message: code === 0 ? 'Codex 已连接。' : messages[code] || '操作未完成，请检查电脑上的 Codex Link。' };
    }
    if (Date.now() - job.time > 150000) return { ...job, state: 'error', message: '等待结果超时，请检查电脑连接。' };
    return { ...job, state: 'running' };
  }
  return (method, path) => {
    if (method === 'GET' && path === '/api/desktop') return [200, status()];
    const action = path === '/api/desktop/start' ? 'start' : path === '/api/desktop/restart' ? 'restart' : null;
    if (method !== 'POST' || !action) return [404, { error: '地址无效。' }];
    const current = status();
    if (current.state === 'running') return [202, current];
    const job = { action, id: randomUUID(), time: Date.now() };
    writeState(file, job);
    run(port, address, action, job.id);
    return [202, { ...job, state: 'running' }];
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [port, address, action, id] = process.argv.slice(2);
  const script = fileURLToPath(new URL('../open-desktop.ps1', import.meta.url));
  const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Port', port, '-Address', address, '-WaitForDesktop'];
  if (action === 'restart') args.push('-Restart');
  const result = spawnSync(powershell, args, { windowsHide: true, stdio: 'ignore', timeout: 120000 });
  writeState(runtimeFile('desktop-result', port), { id, code: result.status ?? 27 });
}

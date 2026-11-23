import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { runtimeFile } from './service-control.mjs';

export async function remoteConfig(port) {
  let pointer;
  try {
    pointer = await readFile(runtimeFile('remote', port), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const { configFile } = JSON.parse(pointer);
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  if (!/^[a-z0-9.-]+$/.test(config.hostName) || !/^[a-z0-9_-]+@[a-z0-9.-]+$/i.test(config.sshTarget) ||
      !Number.isInteger(config.remotePort) || config.remotePort < 1024 || config.remotePort > 65535 ||
      !config.identityFile || !/^[a-f0-9]{64}$/.test(config.token)) throw new Error('远程配置无效');
  return config;
}

export function connectTunnel(config, address, port) {
  let child;
  let retry;
  let stopped = false;
  let delay = 1000;
  function connect() {
    const started = Date.now();
    child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'IdentitiesOnly=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-i', config.identityFile,
      '-R', '127.0.0.1:' + config.remotePort + ':' + address + ':' + port, config.sshTarget, 'cat'],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] });
    // The forced remote cat exits when this gateway's stdin pipe closes.
    child.on('error', err => console.error('远程 SSH 启动失败', err.code));
    child.once('close', () => {
      if (stopped) return;
      if (Date.now() - started > 60_000) delay = 1000;
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    });
  }
  connect();
  return () => { stopped = true; clearTimeout(retry); child.stdin?.end(); child.kill(); };
}

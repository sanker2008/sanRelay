import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function runtimeFile(name, port) {
  return fileURLToPath(new URL('../.runtime/' + name + '-' + port + '.json', import.meta.url));
}

export function serviceSocket(port) {
  const key = createHash('sha256').update(runtimeFile('service', port)).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? '\\\\.\\pipe\\codex-link-' + key : join(tmpdir(), 'codex-link-' + key + '.sock');
}

export function writeState(file, state) {
  const temporary = file + '.' + process.pid + '.tmp';
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function control(action, port, address) {
  let token;
  try { ({ token } = JSON.parse(readFileSync(runtimeFile('service', port), 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return 2; throw error; }
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('服务状态文件无效。');

  const payload = JSON.stringify({ action, address });
  return new Promise((resolve, reject) => {
    const call = request({
      socketPath: serviceSocket(port), path: '/_control', method: 'POST',
      headers: { 'X-Codex-Link-Control': token, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload) },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode === 204) return resolve(0);
        if (response.statusCode === 403) return resolve(2);
        let reason;
        try { reason = JSON.parse(Buffer.concat(chunks).toString('utf8')).error; } catch {}
        reject(new Error(reason || '网页服务操作失败。'));
      });
    });
    call.setTimeout(3500, () => call.destroy(new Error('共享后端请求超时。')));
    call.on('error', (error) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(2);
      else reject(error);
    });
    call.end(payload);
  });
}

if (process.argv[1] && basename(process.argv[1]) === 'service-control.mjs' &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, port, address] = process.argv.slice(2);
  if (!['start', 'stop'].includes(action) || !/^\d{4,5}$/.test(port)) {
    process.exitCode = 1;
  } else {
    try { process.exitCode = await control(action, port, address); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}

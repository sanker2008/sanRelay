import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, posix } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const wslSharePattern = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)(?:[\\/]|$)/i;

const probeScript = [
  'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
  'printf "%s\\n" "$HOME"',
  'command -v codex 2>/dev/null || true',
  'printf "%s\\n" "---"',
  'command -v agy 2>/dev/null || true',
].join('; ');

const distroTtlMs = 60_000;
const stateTtlMs = 3_000;
const dockerDistroPattern = /^(?:docker-desktop|docker-desktop-data)$/i;
let cachedDistros;
let cachedAt = 0;
let pendingDiscovery;

function wslDisabledByEnv() {
  return process.platform !== 'win32' || /^(?:0|false|off)$/i.test(process.env.CODEX_LINK_WSL || '');
}

function parseDistroNames(output) {
  return String(output)
    .replaceAll('\0', '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(name => Boolean(name) && !/[:\\/]/.test(name) && !dockerDistroPattern.test(name));
}

export function wslUncRoot(distro) {
  return '\\\\wsl.localhost\\' + distro;
}

export function isPosixAbsolute(value) {
  return typeof value === 'string' && /^\/(?!\/)/.test(value.trim());
}

function decodeFileUri(value) {
  const fixed = value.replaceAll('\\', '/').replace(/^file:\/\/([a-z]:\/)/i, 'file:///$1').replace(/%5c/gi, '/');
  let url;
  try {
    url = new URL(fixed);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (host === 'wsl.localhost' || host === 'wsl$') {
    return '\\\\' + url.hostname + decodeURIComponent(url.pathname).replaceAll('/', '\\');
  }
  if (host && host !== 'localhost') return undefined;
  return decodeURIComponent(url.pathname);
}

export function wslToHostPath(value, distro) {
  if (typeof value !== 'string') return undefined;
  let path = value.trim();
  if (!path) return undefined;
  if (/^file:/i.test(path)) {
    path = decodeFileUri(path);
    if (!path) return undefined;
  }
  if (wslSharePattern.test(path) || /^[a-z]:[\\/]/i.test(path)) {
    return normalize(path);
  }
  if (/^\/[a-z]:[\\/]/i.test(path)) {
    return normalize(path.slice(1));
  }
  const mntMatch = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(path);
  if (mntMatch) {
    const drive = mntMatch[1].toUpperCase() + ':\\';
    const rest = (mntMatch[2] || '').replaceAll('/', '\\');
    return rest ? join(drive, rest) : drive;
  }
  if (isPosixAbsolute(path)) {
    if (!distro) return undefined;
    const clean = path.replace(/^\/+/, '').replaceAll('/', '\\');
    return clean ? join(wslUncRoot(distro), clean) : wslUncRoot(distro);
  }
  return undefined;
}

export function hostToWslPath(value, distro) {
  if (typeof value !== 'string') return undefined;
  let path = value.trim();
  if (!path) return undefined;
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1).trim();
    if (!path) return undefined;
  }
  if (/^file:/i.test(path)) {
    path = decodeFileUri(path);
    if (!path) return undefined;
  }
  const shareMatch = wslSharePattern.exec(path);
  if (shareMatch) {
    if (distro && shareMatch[1].toLowerCase() !== distro.toLowerCase()) return undefined;
    const rest = path.slice(shareMatch[0].length).replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    return rest ? '/' + rest : '/';
  }
  const driveMatch = /^\/?([a-z]):(?:[\\/](.*))?$/i.exec(path);
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase();
    const rest = (driveMatch[2] || '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }
  if (isPosixAbsolute(path)) {
    return posix.normalize(path).replace(/\/+$/, '') || '/';
  }
  return undefined;
}

async function defaultRunCommand(args, encoding = 'utf8', timeout = 8000) {
  const { stdout } = await execFileAsync('wsl.exe', args, {
    encoding,
    timeout,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

async function probeDistro(distro, runCommand) {
  let stdout;
  try {
    stdout = await runCommand(['-d', distro, '--', 'sh', '-c', probeScript], 'utf8', 8000);
  } catch {
    return null;
  }
  const lines = String(stdout).replaceAll('\r', '').split('\n');
  const home = lines.shift()?.trim();
  if (!isPosixAbsolute(home)) return null;
  const separator = lines.indexOf('---');
  const codexLines = separator >= 0 ? lines.slice(0, separator) : lines;
  const agyLines = separator >= 0 ? lines.slice(separator + 1) : [];
  const codexPath = codexLines.map(line => line.trim()).find(Boolean) || null;
  const agyPath = agyLines.map(line => line.trim()).find(Boolean) || null;
  const uncRoot = wslUncRoot(distro);
  const uncHome = wslToHostPath(home, distro);
  return { distro, home, uncRoot, uncHome, codexPath, agyPath };
}

export async function listWslState({ runCommand } = {}) {
  if (!runCommand && wslDisabledByEnv()) return { installed: [], running: [] };
  const runner = runCommand ?? defaultRunCommand;
  const [installedOut, runningOut] = await Promise.all([
    runner(['--list', '--quiet'], 'utf16le', 5000).catch(() => ''),
    runner(['--list', '--running', '--quiet'], 'utf16le', 5000).catch(() => ''),
  ]);
  const installed = parseDistroNames(installedOut);
  if (!installed.length) return { installed: [], running: [] };
  const installedSet = new Set(installed);
  const running = parseDistroNames(runningOut).filter(name => installedSet.has(name));
  return { installed, running };
}

export async function discoverWslDistros({ force = false, runCommand } = {}) {
  const useCache = !runCommand;
  if (!runCommand && wslDisabledByEnv()) {
    return [];
  }
  if (useCache && !force && cachedDistros && Date.now() - cachedAt < distroTtlMs) {
    return cachedDistros;
  }
  if (useCache && pendingDiscovery) return pendingDiscovery;

  const runner = runCommand ?? defaultRunCommand;
  const discover = (async () => {
    let listOut;
    try {
      listOut = await runner(['--list', '--quiet'], 'utf16le', 5000);
    } catch {
      return [];
    }
    const names = parseDistroNames(listOut);
    if (!names.length) return [];
    const results = await Promise.all(names.map(distro => probeDistro(distro, runner)));
    return results.filter(Boolean);
  })();

  if (!useCache) return discover;
  pendingDiscovery = discover.then((result) => {
    cachedDistros = result;
    cachedAt = Date.now();
    return result;
  }).finally(() => {
    pendingDiscovery = undefined;
  });
  return pendingDiscovery;
}

export function resetWslCache() {
  cachedDistros = undefined;
  cachedAt = 0;
}

export class WslManager {
  #stateFile;
  #runner;
  #onDisable;
  #disabled = false;
  #stateCache = null;
  #pendingState = null;
  #probedCache = new Map();
  #pendingProbes = new Map();
  #waking = false;
  #wakingDistros = [];
  #wakeGeneration = 0;
  #error = null;

  constructor({ stateFile = null, runCommand = null, onDisable = null } = {}) {
    this.#stateFile = stateFile;
    this.#runner = runCommand;
    this.#onDisable = onDisable;
    if (stateFile) {
      try {
        const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
        this.#disabled = Boolean(saved?.disabled);
      } catch {}
    }
  }

  #saveState() {
    if (!this.#stateFile) return;
    const temp = this.#stateFile + '.' + process.pid + '.tmp';
    try {
      mkdirSync(dirname(this.#stateFile), { recursive: true });
      writeFileSync(temp, JSON.stringify({ disabled: this.#disabled }), { mode: 0o600 });
      renameSync(temp, this.#stateFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  async #readState(force = false) {
    if (!this.#runner && wslDisabledByEnv()) return { installed: [], running: [] };
    if (!force && this.#stateCache && Date.now() - this.#stateCache.at < stateTtlMs) {
      return this.#stateCache;
    }
    if (!force && this.#pendingState) return this.#pendingState;
    const job = listWslState({ runCommand: this.#runner }).then((state) => {
      this.#stateCache = { ...state, at: Date.now() };
      return this.#stateCache;
    }).finally(() => {
      if (this.#pendingState === job) this.#pendingState = null;
    });
    this.#pendingState = job;
    return job;
  }

  async #probe(distro) {
    const cached = this.#probedCache.get(distro);
    if (cached) return cached;
    let pending = this.#pendingProbes.get(distro);
    if (!pending) {
      const runner = this.#runner ?? defaultRunCommand;
      pending = probeDistro(distro, runner).then((info) => {
        if (info && !this.#disabled) this.#probedCache.set(distro, info);
        return info;
      }).finally(() => {
        this.#pendingProbes.delete(distro);
      });
      this.#pendingProbes.set(distro, pending);
    }
    return pending;
  }

  async getActiveDistros() {
    if (this.#disabled || this.#waking) return [];
    const { running } = await this.#readState();
    const runningSet = new Set(running);
    for (const key of this.#probedCache.keys()) {
      if (!runningSet.has(key)) this.#probedCache.delete(key);
    }
    if (!running.length) return [];
    const results = await Promise.all(running.map(distro => this.#probe(distro)));
    return results.filter(Boolean);
  }

  async status() {
    const { installed, running } = await this.#readState();
    if (!installed.length) {
      return {
        available: false,
        enabled: false,
        active: false,
        waking: false,
        wakingDistros: [],
        installed: [],
        running: [],
        error: null,
      };
    }
    const active = !this.#disabled && !this.#waking && running.length > 0;
    const enabled = !this.#disabled && (this.#waking || running.length > 0);
    return {
      available: true,
      enabled,
      active,
      waking: this.#waking,
      wakingDistros: this.#waking ? [...this.#wakingDistros] : [],
      installed,
      running,
      error: this.#error,
    };
  }

  async setEnabled(enable) {
    if (!enable) {
      this.#disabled = true;
      this.#saveState();
      this.#wakeGeneration++;
      this.#waking = false;
      this.#wakingDistros = [];
      this.#error = null;
      this.#probedCache.clear();
      await this.#onDisable?.();
      return this.status();
    }

    this.#disabled = false;
    this.#saveState();
    this.#error = null;
    const { installed, running } = await this.#readState(true);
    if (!installed.length) {
      const error = new Error('这台电脑未安装 WSL 发行版。');
      error.status = 404;
      throw error;
    }
    const targets = running.length ? running : installed;
    const runningSet = new Set(running);
    if (targets.every(distro => runningSet.has(distro) && this.#probedCache.has(distro))) {
      return this.status();
    }
    if (this.#waking) return this.status();

    const generation = ++this.#wakeGeneration;
    this.#waking = true;
    this.#wakingDistros = [...targets];
    void (async () => {
      try {
        const results = await Promise.all(targets.map(distro => this.#probe(distro)));
        if (generation !== this.#wakeGeneration || this.#disabled) return;
        if (!results.some(Boolean)) {
          this.#error = '未能唤醒 WSL，请检查电脑上的 WSL 状态。';
        }
        await this.#readState(true);
      } catch {
        if (generation === this.#wakeGeneration && !this.#disabled) {
          this.#error = '唤醒 WSL 失败，请检查电脑上的 WSL 状态。';
        }
      } finally {
        if (generation === this.#wakeGeneration) {
          this.#waking = false;
          this.#wakingDistros = [];
        }
      }
    })();
    return this.status();
  }
}

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { dirname } from 'node:path';

const sessionAge = 7 * 24 * 60 * 60;
const pinPattern = /^\d{8}$/;
const tokenPattern = /^[a-f0-9]{64}$/;
const digest = (token) => createHash('sha256').update(token).digest('hex');
const generatePin = () => String(randomInt(100_000_000)).padStart(8, '0');
const addressNumber = (ip) => ip.split('.').reduce((result, part) => (result << 8) + Number(part), 0);

export function readPairingInvite(body) {
  try {
    const invite = JSON.parse(body)?.invite;
    return typeof invite === 'string' && /^[a-f0-9]{48}$/.test(invite) ? invite : null;
  } catch {
    return null;
  }
}

export function setWebHeaders(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
}

export function acceptsGzip(req) {
  return (req.headers['accept-encoding'] ?? '').split(',').some((value) => {
    const [encoding, quality] = value.trim().toLowerCase().split(/\s*;\s*/, 2);
    return encoding === 'gzip' && (quality === undefined || Number(quality.split('=')[1]) > 0);
  });
}

function isPrivate(ip) {
  if (!isIPv4(ip)) return false;
  const [first, second] = ip.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

export function selectListener(host) {
  if (host === '127.0.0.1') return { address: host, accepts: (ip) => ip === host };
  const interfaces = Object.entries(networkInterfaces());
  const candidates = interfaces.flatMap(([, entries]) => entries).filter((entry) =>
    !entry.internal && entry.family === 'IPv4' && isPrivate(entry.address));
  const lan = interfaces.filter(([name]) => !/virtual|vEthernet|wsl|tun|vpn|tailscale|docker|vmware|vbox/i.test(name))
    .flatMap(([, entries]) => entries).filter(entry => candidates.includes(entry));
  const adapter = host === 'auto'
    ? lan[0] ?? candidates[0]
    : candidates.find(({ address }) => address === host);
  if (!adapter) {
    const addresses = candidates.map(({ address }) => address).join(', ');
    throw new Error('请选择本机的局域网 IPv4 地址。可选地址：' + (addresses || '无'));
  }
  const mask = addressNumber(adapter.netmask);
  const subnet = addressNumber(adapter.address) & mask;
  return {
    address: adapter.address,
    accepts: (ip) => isPrivate(ip) && (addressNumber(ip) & mask) === subnet,
  };
}

export class Access {
  #file;
  #pin;
  #sessions = new Map();
  #attempts = { until: 0, count: 0 };

  constructor(file) {
    this.#file = file;
  }

  start(initialPin) {
    if (this.load()) return;
    const pin = typeof initialPin === 'string' && pinPattern.test(initialPin) ? initialPin : generatePin();
    this.#save(pin, this.#sessions);
    this.#pin = pin;
  }

  load() {
    let state;
    try {
      state = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
    if (!state || typeof state.pin !== 'string' || !pinPattern.test(state.pin) ||
        !Array.isArray(state.sessions) || !state.sessions.every((record) =>
          Array.isArray(record) && typeof record[0] === 'string' && tokenPattern.test(record[0]) &&
          Number.isSafeInteger(record[1]))) {
      throw new Error('配对状态文件无效。');
    }
    const now = Date.now();
    this.#pin = state.pin;
    this.#sessions = new Map(state.sessions.filter(([, expiry]) => expiry > now));
    return true;
  }

  printPin() {
    console.log('配对码 ' + this.#pin);
  }

  refreshPin() {
    let pin;
    do { pin = generatePin(); } while (pin === this.#pin);
    this.#save(pin, this.#sessions);
    this.#pin = pin;
    this.#attempts = { until: 0, count: 0 };
    this.printPin();
  }

  #save(pin, sessions) {
    const temporary = this.#file + '.' + process.pid + '.tmp';
    mkdirSync(dirname(this.#file), { recursive: true });
    try {
      writeFileSync(temporary, JSON.stringify({ pin, sessions: [...sessions] }), { mode: 0o600 });
      renameSync(temporary, this.#file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  authenticate(req) {
    const token = req.headers.cookie?.match(/(?:^|;\s*)codex_lan=([a-f0-9]{64})(?:;|$)/)?.[1];
    if (!token) return null;
    const key = digest(token);
    const expiry = this.#sessions.get(key);
    if (expiry > Date.now()) return { expiry, token: key };
    this.#sessions.delete(key);
    return null;
  }

  pair(pin) {
    const now = Date.now();
    if (this.#attempts.until <= now) this.#attempts = { until: now + 60_000, count: 0 };
    if (this.#attempts.count >= 12) return { status: 429, error: '配对尝试过多，请等一分钟再试。' };
    this.#attempts.count++;
    if (!this.#pin || typeof pin !== 'string' || !pinPattern.test(pin) ||
        !timingSafeEqual(Buffer.from(pin), Buffer.from(this.#pin))) {
      return { status: 401, error: '配对码有误，请查看电脑上的最新配对码。' };
    }
    const token = randomBytes(32).toString('hex');
    const sessions = new Map([...this.#sessions].filter(([, expiry]) => expiry > now));
    sessions.set(digest(token), now + sessionAge * 1000);
    this.#save(this.#pin, sessions);
    this.#sessions = sessions;
    this.#attempts.count = 0;
    return {
      status: 200,
      cookie: 'codex_lan=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + sessionAge,
    };
  }
}

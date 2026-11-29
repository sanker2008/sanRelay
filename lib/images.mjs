import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

export const imageLimit = 3 * 1024 * 1024;
export const imageCount = 3;
export const imageRequestLimit = imageLimit * imageCount * 4 / 3 + 96 * 1024;

const dataPattern = /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/]+={0,2})$/;
const filePattern = /^([a-f0-9]{64})\.(jpeg|png|webp|gif)$/;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const localImageLimit = 32 * 1024 * 1024;

const wslShare = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([\w.-]+)(?:[\\/]|$)/i;

function localPath(path, cwd) {
  if (typeof path !== 'string' || !path) return undefined;
  if (/^file:/i.test(path)) {
    const url = new URL(path);
    if (url.host) return undefined;
    path = fileURLToPath(url);
  }
  if (process.platform === 'win32') {
    path = path.replace(/^\/mnt\/([a-z])\//i, '$1:/').replace(/^\/([a-z]:\/)/i, '$1');
    if (/^\/(?!\/)/.test(path) && cwd && wslShare.test(cwd))
      path = join(cwd.match(wslShare)[0], path);
  }
  if (isAbsolute(path)) return path;
  return cwd && localAbsolute(cwd) && !/^[a-z][a-z\d+.-]*:/i.test(path) ? resolve(cwd, path) : undefined;
}

function localAbsolute(path) {
  return typeof path === 'string' && isAbsolute(path) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path) || wslShare.test(path));
}

function inside(root, path) {
  if (!localAbsolute(root)) return false;
  try {
    const remainder = relative(realpathSync.native(root), path);
    return remainder !== '..' && !remainder.startsWith('..' + sep) && !isAbsolute(remainder);
  } catch {
    return false;
  }
}

function validSignature(type, bytes) {
  if (type === 'gif') return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
  if (type === 'jpeg') return bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === 'png') return bytes.subarray(0, 8).equals(pngSignature);
  return bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP';
}

export class ImageStore {
  #directory;
  #pendingThumbnails = new Map();
  #localImages = new Map();

  constructor(directory) {
    this.#directory = directory;
  }

  store(url) {
    if (typeof url !== 'string' || url.length > imageLimit * 4 / 3 + 32) return null;
    const match = dataPattern.exec(url);
    if (!match || match[2].length % 4 !== 0) return null;
    const [, type, encoded] = match;
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > imageLimit || !validSignature(type, bytes)) return null;
    const name = createHash('sha256').update(bytes).digest('hex') + '.' + type;
    const path = join(this.#directory, name);
    if (!existsSync(path)) {
      const temporary = path + '.' + process.pid + '.tmp';
      mkdirSync(this.#directory, { recursive: true });
      try {
        writeFileSync(temporary, bytes, { mode: 0o600 });
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    return { url, src: '/api/images/' + name };
  }

  preview(url) {
    try { return this.store(url)?.src; }
    catch { return undefined; }
  }

  referenceLocal(path, roots, cwd) {
    try {
      cwd = localPath(cwd);
      path = localPath(path, cwd);
    } catch { return undefined; }
    if (!localAbsolute(path)) return undefined;
    const extension = extname(path).slice(1).toLowerCase();
    const type = extension === 'jpg' ? 'jpeg' : extension;
    if (!['jpeg', 'png', 'webp', 'gif'].includes(type)) return undefined;
    let fd;
    try {
      const canonical = realpathSync.native(path);
      if (!localAbsolute(canonical) || (roots && !roots.some((root) => inside(localPath(root), canonical)))) return undefined;
      fd = openSync(canonical, 'r');
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > localImageLimit) return undefined;
      const revision = JSON.stringify([canonical, stat.dev, stat.ino, stat.size, stat.mtimeMs]);
      const name = createHash('sha256').update('local-image\0' + revision).digest('hex') + '.' + type;
      this.#localImages.delete(name);
      this.#localImages.set(name, { path: canonical, type, dev: stat.dev, ino: stat.ino, size: stat.size, modified: stat.mtimeMs });
      if (this.#localImages.size > 4096) this.#localImages.delete(this.#localImages.keys().next().value);
      return '/api/images/' + name;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  async read(name) {
    const match = filePattern.exec(name);
    if (!match) return null;
    const local = this.#localImages.get(name);
    if (local) return this.#readLocal(local);
    try {
      return { bytes: await readFile(join(this.#directory, name)), type: 'image/' + match[2] };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readLocal(image) {
    let file;
    try {
      file = await open(image.path, 'r');
      const stat = await file.stat();
      if (!stat.isFile() || stat.dev !== image.dev || stat.ino !== image.ino ||
          stat.size !== image.size || stat.mtimeMs !== image.modified) return null;
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      return validSignature(image.type, bytes) ? { bytes, type: 'image/' + image.type } : null;
    } catch {
      return null;
    } finally {
      await file?.close().catch(() => {});
    }
  }

  thumbnail(name) {
    if (!filePattern.test(name)) return Promise.resolve(null);
    if (!this.#pendingThumbnails.has(name)) {
      const pending = this.#createThumbnail(name).finally(() => this.#pendingThumbnails.delete(name));
      this.#pendingThumbnails.set(name, pending);
    }
    return this.#pendingThumbnails.get(name);
  }

  async #createThumbnail(name) {
    const directory = join(this.#directory, 'thumbnails');
    const path = join(directory, name + '.webp');
    const cached = await readFile(path).catch(() => null);
    if (cached) return { bytes: cached, type: 'image/webp' };

    const original = await this.read(name);
    if (!original) return null;
    const bytes = await sharp(original.bytes, { limitInputPixels: 36_000_000 })
      .autoOrient()
      .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 74 })
      .toBuffer().catch(() => null);
    if (!bytes) return null;

    const temporary = path + '.' + process.pid + '.tmp';
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, path);
    } catch {
      // The thumbnail can still be served when the cache is unavailable.
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
    return { bytes, type: 'image/webp' };
  }
}

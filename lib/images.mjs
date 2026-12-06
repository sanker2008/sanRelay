import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import sharp from 'sharp';
import { messageMarkdown } from '../web/message-markdown.mjs';

export const imageLimit = 3 * 1024 * 1024;
export const imageCount = 3;
export const imageRequestLimit = imageLimit * imageCount * 4 / 3 + 96 * 1024;

const filePattern = /^([a-f0-9]{64})\.(jpeg|png|webp|gif)$/;
const dataBase64Pattern = /^data:image\/([a-z0-9.+-]+)(?:;[a-z0-9.+-]+=[^;,]+)*;base64,([a-zA-Z0-9+/=\s]+)$/i;
const dataSvgPattern = /^data:image\/svg\+xml(?:;[a-z0-9.+-]+=[^;,]+)*(?:;(utf8|utf-8))?,([\s\S]+)$/i;
const inlineDataMarkdown = /(!?\[[^\]\r\n]*\]\(<?)(data:image\/(?:jpeg|jpg|png|webp|gif|svg\+xml|bmp|avif|heic|heif|tiff?|x-icon|vnd\.microsoft\.icon)(?:;[a-z0-9.+-]+=[^;,)]+)*(?:;base64,[a-zA-Z0-9+/=\s]+|(?:;utf8|;utf-8)?,[^)\r\n>]+))(?=>?[)\s])/gi;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const localImageLimit = 64 * 1024 * 1024;
const maxOptimizeThreshold = 10 * 1024 * 1024;
const sharpPixels = 268_435_456;
const markdownImages = messageMarkdown(MarkdownIt);

const wslShare = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([\w.-]+)(?:[\\/]|$)/i;
const explicitPathPattern = /^(?:file:|\/{2}wsl(?:\.localhost|\$)|\\{2}wsl(?:\.localhost|\$)|[a-z]:[\\/]|\/[a-z]:[\\/]|\/[a-z]%3a[\\/]|\/mnt\/[a-z]\b)/i;

export function safeDecode(value) {
  if (typeof value !== 'string') return '';
  try { return decodeURIComponent(value); }
  catch { return value; }
}

function stripTrailingQueryOrHash(value) {
  return value.replace(/[?#][^\\/]*$/, '');
}

export function isExplicitLocalPath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (explicitPathPattern.test(trimmed)) return true;
  if (process.platform !== 'win32' && trimmed.startsWith('/')) return true;
  return false;
}

function decodeFileUrl(value) {
  const fixed = value.replaceAll('\\', '/').replace(/^file:\/\/([a-z]:\/)/i, 'file:///$1').replace(/%5c/gi, '/');
  const url = new URL(fixed);
  const host = url.hostname.toLowerCase();
  if (host === 'wsl.localhost' || host === 'wsl$') {
    return '\\\\' + url.hostname + decodeURIComponent(url.pathname).replaceAll('/', '\\');
  }
  if (host && host !== 'localhost') return undefined;
  try {
    return fileURLToPath(url);
  } catch {
    const pathname = decodeURIComponent(url.pathname);
    if (process.platform === 'win32' && /^\/[a-z]:[\\/]/i.test(pathname)) return pathname.slice(1);
    return pathname || undefined;
  }
}

export function localPath(path, cwd) {
  if (typeof path !== 'string' || !path) return undefined;
  path = path.trim();
  if (/^file:/i.test(path)) {
    path = decodeFileUrl(path);
    if (!path) return undefined;
  }
  if (process.platform === 'win32') {
    if (/^\/[a-z]%3a[\\/]/i.test(path)) {
      path = '/' + path[1] + ':' + path.slice(5);
    }
    path = path.replace(/^\/mnt\/([a-z])\//i, '$1:/').replace(/^\/([a-z]:[\\/])/i, '$1');
    if (/^\/(?!\/)/.test(path) && cwd && wslShare.test(cwd)) {
      path = join(cwd.match(wslShare)[0], path);
    }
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

export function detectImageFormat(bytes, hintExt = '') {
  if (!Buffer.isBuffer(bytes) || !bytes.length) return null;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(pngSignature)) {
    return { format: 'png', wireType: 'png', native: true };
  }
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { format: 'jpeg', wireType: 'jpeg', native: true };
  }
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) {
    return { format: 'gif', wireType: 'gif', native: true };
  }
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { format: 'webp', wireType: 'webp', native: true };
  }
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { format: 'bmp', wireType: 'png', native: false };
  }
  if (bytes.length >= 22 && bytes.readUInt16LE(0) === 0 && bytes.readUInt16LE(2) === 1 && bytes.readUInt16LE(4) >= 1) {
    return { format: 'ico', wireType: 'png', native: false };
  }
  if (bytes.length >= 8 && (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  )) {
    return { format: 'tiff', wireType: 'png', native: false };
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12).toLowerCase();
    if (['avif', 'avis', 'mif1', 'msf1', 'heic', 'heix', 'hevc', 'hevx'].includes(brand)) {
      return { format: 'heif', wireType: 'png', native: false };
    }
  }
  const head = bytes.subarray(0, Math.min(8192, bytes.length)).toString('utf8')
    .replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (head.startsWith('<svg') || ((hintExt === 'svg' || head.startsWith('<?xml') || head.startsWith('<!--') || head.startsWith('<!doctype svg')) && /<svg[\s>]/i.test(head))) {
    return { format: 'svg', wireType: 'png', native: false };
  }
  return null;
}

function maskShiftAndScale(mask) {
  if (!mask) return { shift: 0, scale: 0 };
  let shift = 0;
  let m = mask >>> 0;
  while ((m & 1) === 0 && shift < 32) { m >>>= 1; shift++; }
  let bits = 0;
  while ((m & 1) === 1 && bits < 32) { m >>>= 1; bits++; }
  const max = (1 << bits) - 1;
  return { shift, mask: mask >>> 0, max };
}

function decodeBmpToRgba(bytes, isIcoDib = false) {
  const dibStart = isIcoDib ? 0 : 14;
  if (!isIcoDib && (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d)) return null;
  if (bytes.length < dibStart + 12) return null;
  const dibSize = bytes.readUInt32LE(dibStart);
  if (dibSize < 12 || dibStart + dibSize > bytes.length) return null;

  let width, rawHeight, bpp, compression = 0, colorsUsed = 0;
  if (dibSize === 12) {
    width = bytes.readUInt16LE(dibStart + 4);
    rawHeight = bytes.readUInt16LE(dibStart + 6);
    bpp = bytes.readUInt16LE(dibStart + 10);
  } else {
    if (dibSize < 40) return null;
    width = bytes.readInt32LE(dibStart + 4);
    rawHeight = bytes.readInt32LE(dibStart + 8);
    bpp = bytes.readUInt16LE(dibStart + 14);
    compression = bytes.readUInt32LE(dibStart + 16);
    colorsUsed = bytes.readUInt32LE(dibStart + 32);
  }

  const topDown = rawHeight < 0;
  const absHeight = Math.abs(rawHeight);
  const height = isIcoDib ? Math.trunc(absHeight / 2) : absHeight;
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384 || width * height > 64_000_000) return null;
  if (![1, 4, 8, 16, 24, 32].includes(bpp) || (compression !== 0 && compression !== 3)) return null;

  let redMask = bpp === 16 ? 0x7c00 : 0x00ff0000;
  let greenMask = bpp === 16 ? 0x03e0 : 0x0000ff00;
  let blueMask = bpp === 16 ? 0x001f : 0x000000ff;
  let alphaMask = bpp === 32 ? 0xff000000 : 0;
  let extraMasksBytes = 0;
  if (compression === 3 && (bpp === 16 || bpp === 32)) {
    const maskOffset = dibStart + 40;
    if (dibSize === 40) {
      if (maskOffset + 12 > bytes.length) return null;
      redMask = bytes.readUInt32LE(maskOffset);
      greenMask = bytes.readUInt32LE(maskOffset + 4);
      blueMask = bytes.readUInt32LE(maskOffset + 8);
      extraMasksBytes = 12;
    } else if (dibSize >= 52) {
      redMask = bytes.readUInt32LE(maskOffset);
      greenMask = bytes.readUInt32LE(maskOffset + 4);
      blueMask = bytes.readUInt32LE(maskOffset + 8);
      alphaMask = dibSize >= 56 ? bytes.readUInt32LE(maskOffset + 12) : 0;
    }
  }
  const rInfo = maskShiftAndScale(redMask);
  const gInfo = maskShiftAndScale(greenMask);
  const bInfo = maskShiftAndScale(blueMask);
  const aInfo = maskShiftAndScale(alphaMask);

  const paletteOffset = dibStart + dibSize + extraMasksBytes;
  const paletteEntrySize = dibSize === 12 ? 3 : 4;
  const paletteCount = bpp <= 8 ? (colorsUsed || (1 << bpp)) : 0;
  const paletteEnd = paletteOffset + paletteCount * paletteEntrySize;
  if (paletteEnd > bytes.length) return null;

  const pixelStart = isIcoDib ? paletteEnd : bytes.readUInt32LE(10);
  const stride = Math.floor((width * bpp + 31) / 32) * 4;
  if (pixelStart + stride * height > bytes.length) return null;

  const rgba = Buffer.alloc(width * height * 4);
  let hasAlpha = false;
  for (let y = 0; y < height; y++) {
    const srcRow = pixelStart + (topDown ? y : height - 1 - y) * stride;
    const dstRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const dst = dstRow + x * 4;
      if (bpp <= 8) {
        const byteVal = bytes[srcRow + Math.floor((x * bpp) / 8)];
        let index;
        if (bpp === 8) index = byteVal;
        else if (bpp === 4) index = (x & 1) === 0 ? (byteVal >> 4) : (byteVal & 0x0f);
        else index = (byteVal >> (7 - (x & 7))) & 1;
        const entry = paletteOffset + Math.min(index, paletteCount - 1) * paletteEntrySize;
        rgba[dst] = bytes[entry + 2];
        rgba[dst + 1] = bytes[entry + 1];
        rgba[dst + 2] = bytes[entry];
        rgba[dst + 3] = 255;
      } else if (bpp === 16) {
        const px = bytes.readUInt16LE(srcRow + x * 2);
        rgba[dst] = rInfo.max ? Math.round((((px & rInfo.mask) >>> rInfo.shift) * 255) / rInfo.max) : 0;
        rgba[dst + 1] = gInfo.max ? Math.round((((px & gInfo.mask) >>> gInfo.shift) * 255) / gInfo.max) : 0;
        rgba[dst + 2] = bInfo.max ? Math.round((((px & bInfo.mask) >>> bInfo.shift) * 255) / bInfo.max) : 0;
        rgba[dst + 3] = aInfo.max ? Math.round((((px & aInfo.mask) >>> aInfo.shift) * 255) / aInfo.max) : 255;
        if (aInfo.max && rgba[dst + 3] !== 0) hasAlpha = true;
      } else if (bpp === 24) {
        const src = srcRow + x * 3;
        rgba[dst] = bytes[src + 2];
        rgba[dst + 1] = bytes[src + 1];
        rgba[dst + 2] = bytes[src];
        rgba[dst + 3] = 255;
      } else {
        const px = bytes.readUInt32LE(srcRow + x * 4);
        if (compression === 3) {
          rgba[dst] = rInfo.max ? Math.round((((px & rInfo.mask) >>> rInfo.shift) * 255) / rInfo.max) : 0;
          rgba[dst + 1] = gInfo.max ? Math.round((((px & gInfo.mask) >>> gInfo.shift) * 255) / gInfo.max) : 0;
          rgba[dst + 2] = bInfo.max ? Math.round((((px & bInfo.mask) >>> bInfo.shift) * 255) / bInfo.max) : 0;
          const a = aInfo.max ? Math.round((((px & aInfo.mask) >>> aInfo.shift) * 255) / aInfo.max) : 255;
          rgba[dst + 3] = a;
          if (aInfo.max && a !== 0) hasAlpha = true;
        } else {
          const src = srcRow + x * 4;
          rgba[dst] = bytes[src + 2];
          rgba[dst + 1] = bytes[src + 1];
          rgba[dst + 2] = bytes[src];
          const a = bytes[src + 3];
          rgba[dst + 3] = a;
          if (a !== 0) hasAlpha = true;
        }
      }
    }
  }

  if (isIcoDib) {
    const andStart = pixelStart + stride * height;
    const andStride = Math.floor((width + 31) / 32) * 4;
    if (bpp < 32 || !hasAlpha) {
      if (andStart + andStride * height <= bytes.length) {
        for (let y = 0; y < height; y++) {
          const andRow = andStart + (topDown ? y : height - 1 - y) * andStride;
          const dstRow = y * width * 4;
          for (let x = 0; x < width; x++) {
            const transparent = (bytes[andRow + (x >> 3)] >> (7 - (x & 7))) & 1;
            rgba[dstRow + x * 4 + 3] = transparent ? 0 : 255;
          }
        }
      } else if (bpp === 32 && !hasAlpha) {
        for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
      }
    }
  }
  return { width, height, rgba };
}

async function decodeIcoToPng(bytes) {
  if (bytes.length < 6 || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return null;
  const count = bytes.readUInt16LE(4);
  let best = null;
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    if (entryOffset + 16 > bytes.length) break;
    const width = bytes[entryOffset] || 256;
    const height = bytes[entryOffset + 1] || 256;
    const bpp = bytes.readUInt16LE(entryOffset + 6);
    const size = bytes.readUInt32LE(entryOffset + 8);
    const offset = bytes.readUInt32LE(entryOffset + 12);
    if (!size || offset + size > bytes.length) continue;
    const score = width * height * 100 + bpp;
    if (!best || score > best.score) best = { score, slice: bytes.subarray(offset, offset + size) };
  }
  if (!best) return null;
  if (best.slice.length >= 8 && best.slice.subarray(0, 8).equals(pngSignature)) {
    return sharp(best.slice, { limitInputPixels: sharpPixels, failOn: 'none' }).png().toBuffer().catch(() => null);
  }
  const decoded = decodeBmpToRgba(best.slice, true);
  if (!decoded) return null;
  return sharp(decoded.rgba, { raw: { width: decoded.width, height: decoded.height, channels: 4 } })
    .png().toBuffer().catch(() => null);
}

async function transcodeToWire(bytes, format, optimizeWebp = false) {
  if (format === 'bmp') {
    const decoded = decodeBmpToRgba(bytes, false);
    if (!decoded) return null;
    const pipeline = sharp(decoded.rgba, { raw: { width: decoded.width, height: decoded.height, channels: 4 } });
    return (optimizeWebp ? pipeline.webp({ quality: 86 }) : pipeline.png()).toBuffer().catch(() => null);
  }
  if (format === 'ico') {
    const png = await decodeIcoToPng(bytes);
    if (!png || !optimizeWebp) return png;
    return sharp(png).webp({ quality: 86 }).toBuffer().catch(() => png);
  }
  if (format === 'svg') {
    return sharp(bytes, { density: 144, limitInputPixels: sharpPixels, failOn: 'none' })
      .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
      .png().toBuffer().catch(() => null);
  }
  const pipeline = sharp(bytes, { limitInputPixels: sharpPixels, pages: 1, failOn: 'none' })
    .autoOrient()
    .resize(4096, 4096, { fit: 'inside', withoutEnlargement: true });
  return (optimizeWebp ? pipeline.webp({ quality: 86 }) : pipeline.png()).toBuffer().catch(() => null);
}

function decodeDataUrl(url) {
  if (typeof url !== 'string' || url.length > localImageLimit * 4 / 3 + 512) return null;
  const base64Match = dataBase64Pattern.exec(url);
  if (base64Match) {
    const clean = base64Match[2].replace(/\s+/g, '');
    if (!clean || clean.length % 4 !== 0) return null;
    const bytes = Buffer.from(clean, 'base64');
    if (!bytes.length || bytes.length > localImageLimit) return null;
    const hint = base64Match[1].toLowerCase().startsWith('svg') ? 'svg' : '';
    const detected = detectImageFormat(bytes, hint);
    return detected ? { bytes, cleanBase64: clean, detected } : null;
  }
  const svgMatch = dataSvgPattern.exec(url);
  if (svgMatch) {
    let raw = svgMatch[2];
    if (!raw.trimStart().startsWith('<')) {
      try { raw = decodeURIComponent(raw); } catch { return null; }
    }
    const bytes = Buffer.from(raw, 'utf8');
    if (!bytes.length || bytes.length > localImageLimit) return null;
    const detected = detectImageFormat(bytes, 'svg');
    return detected ? { bytes, detected } : null;
  }
  return null;
}

export class ImageStore {
  #directory;
  #pendingThumbnails = new Map();
  #pendingTranscodes = new Map();
  #localImages = new Map();
  #transcodes = new Map();

  constructor(directory) {
    this.#directory = directory;
  }

  store(url) {
    if (typeof url !== 'string' || url.length > imageLimit * 4 / 3 + 256) return null;
    const decoded = decodeDataUrl(url);
    if (!decoded || decoded.bytes.length > imageLimit || !decoded.detected.native || !decoded.cleanBase64) return null;
    const { bytes, cleanBase64, detected } = decoded;
    const name = createHash('sha256').update(bytes).digest('hex') + '.' + detected.wireType;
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
    return {
      url: 'data:image/' + detected.wireType + ';base64,' + cleanBase64,
      src: '/api/images/' + name,
      path,
    };
  }

  preview(url) {
    try {
      const decoded = decodeDataUrl(url);
      if (!decoded) return undefined;
      const { bytes, detected } = decoded;
      const optimize = detected.native && bytes.length > maxOptimizeThreshold;
      const wireType = optimize ? 'webp' : detected.wireType;
      const hasher = createHash('sha256');
      if (!detected.native || optimize) hasher.update('transcode\0' + wireType + '\0');
      const hash = hasher.update(bytes).digest('hex');
      const name = hash + '.' + wireType;
      const path = join(this.#directory, name);
      if (detected.native && !optimize) {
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
        return '/api/images/' + name;
      }
      if (!existsSync(path)) {
        const sourcesDir = join(this.#directory, 'sources');
        const sourcePath = join(sourcesDir, hash + '.src');
        if (!existsSync(sourcePath)) {
          const temporary = sourcePath + '.' + process.pid + '.tmp';
          mkdirSync(sourcesDir, { recursive: true });
          try {
            writeFileSync(temporary, bytes, { mode: 0o600 });
            renameSync(temporary, sourcePath);
          } finally {
            rmSync(temporary, { force: true });
          }
        }
        this.#transcodes.delete(name);
        this.#transcodes.set(name, { sourcePath, format: detected.format, wireType, optimize });
        if (this.#transcodes.size > 2048) this.#transcodes.delete(this.#transcodes.keys().next().value);
      }
      return '/api/images/' + name;
    } catch {
      return undefined;
    }
  }

  filePath(src) {
    if (typeof src !== 'string' || !src.startsWith('/api/images/')) return undefined;
    const name = src.slice('/api/images/'.length);
    return filePattern.test(name) ? join(this.#directory, name) : undefined;
  }

  hasLocal(src) {
    if (typeof src !== 'string' || !src.startsWith('/api/images/')) return true;
    const name = src.slice('/api/images/'.length);
    if (!filePattern.test(name)) return false;
    return this.#localImages.has(name) || this.#transcodes.has(name) || existsSync(join(this.#directory, name));
  }

  referenceLocal(rawPath, roots, cwdOrBases) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
    let cleaned = rawPath.trim();
    if (cleaned.startsWith('<') && cleaned.endsWith('>')) cleaned = cleaned.slice(1, -1).trim();
    const bases = (Array.isArray(cwdOrBases) ? cwdOrBases : [cwdOrBases])
      .filter(Boolean)
      .map((base) => {
        try { return localPath(base); } catch { return undefined; }
      })
      .filter((base) => localAbsolute(base));

    const explicit = isExplicitLocalPath(cleaned);
    let canonical;
    if (explicit) {
      const candidates = [cleaned];
      const stripped = stripTrailingQueryOrHash(cleaned);
      if (stripped !== cleaned) candidates.push(stripped);
      for (const candidate of candidates) {
        let resolved;
        try { resolved = localPath(candidate, bases[0]); } catch { continue; }
        if (!localAbsolute(resolved)) continue;
        try {
          const real = realpathSync.native(resolved);
          if (!localAbsolute(real)) continue;
          if (roots && !roots.some((root) => inside(localPath(root), real))) continue;
          canonical = real;
          break;
        } catch {}
      }
    } else {
      const candidates = [cleaned];
      const stripped = stripTrailingQueryOrHash(cleaned);
      if (stripped !== cleaned) candidates.push(stripped);
      outer: for (const base of bases) {
        for (const candidate of candidates) {
          let resolved;
          try { resolved = localPath(candidate, base); } catch { continue; }
          if (!localAbsolute(resolved)) continue;
          try {
            const real = realpathSync.native(resolved);
            if (!localAbsolute(real) || !inside(base, real)) continue;
            if (roots && !roots.some((root) => inside(localPath(root), real))) continue;
            canonical = real;
            break outer;
          } catch {}
        }
      }
    }
    if (!canonical) return undefined;

    let fd;
    try {
      fd = openSync(canonical, 'r');
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > localImageLimit) return undefined;
      const headerLen = Math.min(8192, stat.size);
      const header = Buffer.allocUnsafe(headerLen);
      let offset = 0;
      while (offset < headerLen) {
        const readBytes = readSync(fd, header, offset, headerLen - offset, offset);
        if (!readBytes) break;
        offset += readBytes;
      }
      const detected = detectImageFormat(header.subarray(0, offset), extname(canonical).slice(1).toLowerCase());
      if (!detected) return undefined;
      const optimize = detected.native && stat.size > maxOptimizeThreshold;
      const wireType = optimize ? 'webp' : detected.wireType;
      const revision = JSON.stringify([canonical, stat.dev, stat.ino, stat.size, stat.mtimeMs, wireType]);
      const name = createHash('sha256').update('local-image\0' + revision).digest('hex') + '.' + wireType;
      this.#localImages.delete(name);
      this.#localImages.set(name, {
        path: canonical,
        format: detected.format,
        wireType,
        native: detected.native && !optimize,
        optimize,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        modified: stat.mtimeMs,
      });
      if (this.#localImages.size > 16384) this.#localImages.delete(this.#localImages.keys().next().value);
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
    if (local) return this.#readLocal(name, local);
    const transcode = this.#transcodes.get(name);
    if (transcode) return this.#readTranscode(name, transcode);
    try {
      return { bytes: await readFile(join(this.#directory, name)), type: 'image/' + match[2] };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readExact(path, expectedStat) {
    let file;
    try {
      file = await open(path, 'r');
      const stat = await file.stat();
      if (!stat.isFile()) return null;
      if (expectedStat && (stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino ||
          stat.size !== expectedStat.size || stat.mtimeMs !== expectedStat.modified)) return null;
      if (stat.size === 0 || stat.size > localImageLimit) return null;
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      return bytes;
    } catch {
      return null;
    } finally {
      await file?.close().catch(() => {});
    }
  }

  async #cacheAndServe(name, wireType, rawBytes, format, optimize) {
    const cachedPath = join(this.#directory, name);
    const existing = await readFile(cachedPath).catch(() => null);
    if (existing) return { bytes: existing, type: 'image/' + wireType };
    if (!this.#pendingTranscodes.has(name)) {
      const pending = (async () => {
        const again = await readFile(cachedPath).catch(() => null);
        if (again) return { bytes: again, type: 'image/' + wireType };
        const converted = await transcodeToWire(rawBytes, format, optimize);
        if (!converted) return null;
        const temporary = cachedPath + '.' + process.pid + '.tmp';
        try {
          await mkdir(this.#directory, { recursive: true });
          await writeFile(temporary, converted, { mode: 0o600 });
          await rename(temporary, cachedPath);
        } catch {
          // Serve converted bytes even when disk cache write fails.
        } finally {
          await rm(temporary, { force: true }).catch(() => {});
        }
        return { bytes: converted, type: 'image/' + wireType };
      })().finally(() => this.#pendingTranscodes.delete(name));
      this.#pendingTranscodes.set(name, pending);
    }
    return this.#pendingTranscodes.get(name);
  }

  async #readLocal(name, image) {
    if (!image.native) {
      const cachedPath = join(this.#directory, name);
      const cached = await readFile(cachedPath).catch(() => null);
      if (cached) return { bytes: cached, type: 'image/' + image.wireType };
      const bytes = await this.#readExact(image.path, image);
      if (!bytes) return null;
      return this.#cacheAndServe(name, image.wireType, bytes, image.format, image.optimize);
    }
    const bytes = await this.#readExact(image.path, image);
    if (!bytes) return null;
    const detected = detectImageFormat(bytes);
    return detected?.wireType === image.wireType ? { bytes, type: 'image/' + image.wireType } : null;
  }

  async #readTranscode(name, entry) {
    const cachedPath = join(this.#directory, name);
    const cached = await readFile(cachedPath).catch(() => null);
    if (cached) return { bytes: cached, type: 'image/' + entry.wireType };
    const bytes = await readFile(entry.sourcePath).catch(() => null);
    if (!bytes) return null;
    const result = await this.#cacheAndServe(name, entry.wireType, bytes, entry.format, entry.optimize);
    if (result) await rm(entry.sourcePath, { force: true }).catch(() => {});
    return result;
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
    const bytes = await sharp(original.bytes, { limitInputPixels: sharpPixels, pages: 1, failOn: 'none' })
      .autoOrient()
      .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 74 })
      .toBuffer().catch(() => null);
    if (!bytes) {
      return original.bytes.length <= 4 * 1024 * 1024 ? original : null;
    }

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

export function prepareMessageContent(text, imageStore, { bases = [], roots } = {}) {
  if (typeof text !== 'string' || !text) return { text: text ?? '', imageSources: undefined };
  let rewritten = text;
  if (imageStore?.preview) {
    rewritten = rewritten.replace(inlineDataMarkdown, (_, prefix, url) => prefix + (imageStore.preview(url) ?? '#'));
    if (/<img\b/i.test(rewritten)) {
      rewritten = rewritten.replace(/(<img\b[^>]*\bsrc\s*=\s*)(?:"(data:image\/[^"]+)"|'(data:image\/[^']+)')([^>]*>)/gi,
        (_, pre, d1, d2, post) => pre + '"' + (imageStore.preview(d1 ?? d2) ?? '#') + '"' + post);
    }
  }
  if (!imageStore?.referenceLocal || (!rewritten.includes('[') && !/<img\b/i.test(rewritten))) {
    return { text: rewritten, imageSources: undefined };
  }
  const references = Object.create(null);
  for (const block of markdownImages.parse(rewritten, {})) {
    for (const token of block.children ?? []) {
      if (token.type !== 'image' && token.type !== 'link_open') continue;
      const source = token.attrGet(token.type === 'image' ? 'src' : 'href');
      if (!source || Object.hasOwn(references, source)) continue;
      if (/^(?:https?|mailto|blob|data):/i.test(source)) continue;
      const candidate = safeDecode(source);
      const effectiveRoots = isExplicitLocalPath(candidate) ? roots : undefined;
      const reference = imageStore.referenceLocal(candidate, effectiveRoots, bases);
      if (reference) references[source] = reference;
    }
  }
  return {
    text: rewritten,
    imageSources: Object.keys(references).length ? references : undefined,
  };
}

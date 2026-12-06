const imageDestPattern = /\.(?:png|jpe?g|jfif|jpe|webp|gif|svg|bmp|avif|heic|heif|tif|tiff|ico)(?:[?#][^)\s"']*)?$/i;
const externalOrDataScheme = /^(?:https?|mailto|data|blob):/i;
const localSchemeOrPath = /^(?:file:|\/{2}wsl(?:\.localhost|\$)|\\{2}wsl(?:\.localhost|\$)|[a-z]:[\\/])/i;

function isLocalCandidate(dest) {
  return Boolean(dest) && !externalOrDataScheme.test(dest) &&
    (localSchemeOrPath.test(dest) || imageDestPattern.test(dest));
}

function shouldWrapLocalDest(dest) {
  if (!isLocalCandidate(dest)) return false;
  if (localSchemeOrPath.test(dest)) return true;
  return /[\\\s()<>]/.test(dest);
}

function normalizeLocalDest(dest) {
  if (/^file:/i.test(dest)) {
    return dest.replaceAll('\\', '/').replace(/^file:\/\/([a-z]:\/)/i, 'file:///$1');
  }
  return dest.replaceAll('\\', '/');
}

function splitDestAndTitle(inner) {
  const trimmed = inner.trim();
  const titleMatch = /^(.*?)\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/.exec(trimmed);
  if (titleMatch) return [titleMatch[1].trim(), ' ' + titleMatch[2]];
  return [trimmed, ''];
}

function scanInlineCode(text, start) {
  let ticks = 0;
  while (text[start + ticks] === '`') ticks++;
  let i = start + ticks;
  while (i < text.length) {
    if (text[i] === '`') {
      let end = 0;
      while (text[i + end] === '`') end++;
      if (end === ticks) return i + end;
      i += end;
    } else {
      i++;
    }
  }
  return -1;
}

function scanBracketLabel(text, openBracket) {
  let i = openBracket + 1;
  let depth = 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') {
      const end = scanInlineCode(text, i);
      i = end >= 0 ? end : i + 1;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    } else if (ch === '\n' && text[i + 1] === '\n') {
      return -1;
    }
    i++;
  }
  return -1;
}

function scanLinkParens(text, openParen) {
  let i = openParen + 1;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (text[i] === '<') {
    const start = i + 1;
    let j = start;
    while (j < text.length) {
      if (text[j] === '\n') return null;
      if (text[j] === '>' && text[j - 1] !== '\\') break;
      j++;
    }
    if (j >= text.length || text[j] !== '>') return null;
    const dest = text.slice(start, j);
    let k = j + 1;
    while (k < text.length && text[k] !== '\n') {
      if (text[k] === ')' && text[k - 1] !== '\\') {
        const tail = text.slice(j + 1, k);
        return { angle: true, dest, tail, end: k };
      }
      k++;
    }
    return null;
  }
  let depth = 1;
  let j = openParen + 1;
  let quote = '';
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\n') return null;
    if (ch === '\\') {
      // Preserve Windows path separators (e.g. \(1)\) instead of skipping parens only on non-path escapes.
      const next = text[j + 1];
      if (next === '"' || next === "'") { j += 2; continue; }
      j++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      j++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; j++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        const inner = text.slice(openParen + 1, j);
        const [dest, tail] = splitDestAndTitle(inner);
        return { angle: false, dest, tail, end: j };
      }
    }
    j++;
  }
  return null;
}

function rewriteHtmlImgTag(tag) {
  const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  if (!srcMatch) return tag;
  const rawSrc = (srcMatch[1] ?? srcMatch[2] ?? '').trim();
  if (!rawSrc) return tag;
  const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  const alt = (altMatch?.[1] ?? altMatch?.[2] ?? '图片').replace(/[\[\]]/g, '');
  if (externalOrDataScheme.test(rawSrc)) {
    return '![' + alt + '](' + rawSrc + ')';
  }
  if (!isLocalCandidate(rawSrc)) return tag;
  const clean = normalizeLocalDest(rawSrc);
  return '![' + alt + '](<' + clean + '>)';
}

export function preprocessMarkdownImages(src) {
  if (typeof src !== 'string' || (!src.includes('](') && !/<img\b/i.test(src))) return src;
  const out = [];
  let i = 0;
  let lineStart = true;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < src.length) {
    if (lineStart) {
      const nl = src.indexOf('\n', i);
      const lineEnd = nl >= 0 ? nl : src.length;
      const line = src.slice(i, lineEnd);
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (!fenceChar && fenceMatch && (!fenceMatch[1].startsWith('`') || !fenceMatch[2].includes('`'))) {
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
        out.push(src.slice(i, nl >= 0 ? nl + 1 : lineEnd));
        i = nl >= 0 ? nl + 1 : lineEnd;
        lineStart = true;
        continue;
      }
      if (fenceChar) {
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          fenceChar = '';
          fenceLen = 0;
        }
        out.push(src.slice(i, nl >= 0 ? nl + 1 : lineEnd));
        i = nl >= 0 ? nl + 1 : lineEnd;
        lineStart = true;
        continue;
      }
    }

    const ch = src[i];
    if (ch === '\n') {
      out.push(ch);
      i++;
      lineStart = true;
      continue;
    }
    lineStart = false;

    if (ch === '\\' && i + 1 < src.length) {
      out.push(src.slice(i, i + 2));
      i += 2;
      continue;
    }

    if (ch === '`') {
      const end = scanInlineCode(src, i);
      if (end >= 0) {
        out.push(src.slice(i, end));
        i = end;
        continue;
      }
    }

    if (ch === '<' && /^<img\b/i.test(src.slice(i, i + 5))) {
      const tagEnd = src.indexOf('>', i);
      if (tagEnd >= 0 && !src.slice(i, tagEnd).includes('\n')) {
        const tag = src.slice(i, tagEnd + 1);
        out.push(rewriteHtmlImgTag(tag));
        i = tagEnd + 1;
        continue;
      }
    }

    if (ch === '[' || (ch === '!' && src[i + 1] === '[')) {
      const bracketStart = ch === '!' ? i + 1 : i;
      const bracketEnd = scanBracketLabel(src, bracketStart);
      if (bracketEnd >= 0 && src[bracketEnd + 1] === '(') {
        const parsed = scanLinkParens(src, bracketEnd + 1);
        if (parsed) {
          const { angle, dest, tail, end } = parsed;
          if (angle) {
            if (!externalOrDataScheme.test(dest) && dest.includes('\\') && isLocalCandidate(dest)) {
              out.push(src.slice(i, bracketEnd + 1), '(<', normalizeLocalDest(dest), '>', tail, ')');
              i = end + 1;
              continue;
            }
          } else if (shouldWrapLocalDest(dest)) {
            out.push(src.slice(i, bracketEnd + 1), '(<', normalizeLocalDest(dest), '>', tail, ')');
            i = end + 1;
            continue;
          }
        }
      }
    }

    out.push(ch);
    i++;
  }
  return out.join('');
}

// Both ends must use the same Markdown destination as the imageSources key.
export function messageMarkdown(MarkdownIt) {
  const parser = new MarkdownIt({ html: false, linkify: true, breaks: true });
  parser.core.ruler.after('normalize', 'local_image_paths', (state) => {
    state.src = preprocessMarkdownImages(state.src);
  });
  const normalize = parser.normalizeLink;
  parser.normalizeLink = (value) => {
    if (/^file:/i.test(value)) {
      try {
        const fixed = value.replace(/^file:\/\/([a-z]:[\\/])/i, 'file:///$1')
          .replace(/%5c/gi, '/').replaceAll('\\', '/');
        const url = new URL(fixed);
        const host = url.hostname.toLowerCase();
        if (imageDestPattern.test(url.pathname)) {
          if ((!host || host === 'localhost') && !url.pathname.startsWith('//')) {
            return normalize(url.pathname);
          }
          if (host === 'wsl.localhost' || host === 'wsl$') {
            return normalize('//' + url.hostname + url.pathname);
          }
        }
      } catch {}
    }
    return normalize(value);
  };
  return parser;
}

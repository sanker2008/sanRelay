import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import sharp from 'sharp';
import { Conversations } from '../lib/conversations.mjs';
import { ImageStore } from '../lib/images.mjs';
import { messageMarkdown } from '../web/message-markdown.mjs';

function makeBmp24(width, height) {
  const stride = Math.floor((width * 24 + 31) / 32) * 4;
  const pixelBytes = stride * height;
  const buf = Buffer.alloc(54 + pixelBytes);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(54 + pixelBytes, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = 54 + y * stride + x * 3;
      buf[off] = 255;
      buf[off + 1] = 128;
      buf[off + 2] = 0;
    }
  }
  return buf;
}

function makeIco32(width, height) {
  const dibSize = 40;
  const xorSize = width * height * 4;
  const andStride = Math.floor((width + 31) / 32) * 4;
  const andSize = andStride * height;
  const totalImage = dibSize + xorSize + andSize;
  const buf = Buffer.alloc(6 + 16 + totalImage);
  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(1, 2);
  buf.writeUInt16LE(1, 4);
  buf[6] = width;
  buf[7] = height;
  buf.writeUInt16LE(1, 10);
  buf.writeUInt16LE(32, 12);
  buf.writeUInt32LE(totalImage, 14);
  buf.writeUInt32LE(22, 18);
  buf.writeUInt32LE(dibSize, 22);
  buf.writeInt32LE(width, 26);
  buf.writeInt32LE(height * 2, 30);
  buf.writeUInt16LE(1, 34);
  buf.writeUInt16LE(32, 36);
  for (let i = 0; i < width * height; i++) {
    const off = 22 + dibSize + i * 4;
    buf[off] = 0;
    buf[off + 1] = 200;
    buf[off + 2] = 50;
    buf[off + 3] = 255;
  }
  return buf;
}

test('conversation image references lead to readable originals and thumbnails', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-link-images-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'project');
  await mkdir(cwd);
  const name = '图 (1).gif';
  const file = join(cwd, name);
  const excluded = join(directory, 'outside.gif');
  const pixel = sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } });
  await pixel.gif().toFile(file);
  await pixel.gif().toFile(excluded);
  const paths = [name, pathToFileURL(file).href, file.replaceAll('\\', '/')];
  if (process.platform === 'win32') {
    paths.push(file, '/mnt/' + file[0].toLowerCase() + file.slice(2).replaceAll('\\', '/'));
  }
  const text = paths.map((path) => '![图片](<' + path + '>)').concat(
    '[下载](<' + name + '>)', '![outside](../outside.gif)').join('\n\n');
  const items = [{ id: 'a', type: 'agentMessage', text }, { id: 'u', type: 'userMessage',
    content: [{ type: 'text', text }, { type: 'localImage', path: name }] }];
  const codex = new EventEmitter();
  codex.call = async (method) => method === 'thread/read' ? { thread: { cwd } } : { data: [{ id: 'turn', items }] };
  const store = new ImageStore(join(directory, 'cache'));
  const result = await new Conversations(codex, cwd, store).read('thread');
  for (const message of result.turns[0].messages) {
    const links = messageMarkdown(MarkdownIt).parse(message.text, {})
      .flatMap((block) => block.children || []).filter((token) => ['image', 'link_open'].includes(token.type));
    assert.equal(links.length, paths.length + 2);
    for (const token of links) {
      const source = token.attrGet(token.type === 'image' ? 'src' : 'href');
      const reference = message.imageSources[source];
      if (source === '../outside.gif') { assert.equal(reference, undefined); continue; }
      assert.match(reference, /^\/api\/images\/[a-f0-9]{64}\.gif$/, source);
      assert.equal((await store.read(basename(reference))).type, 'image/gif');
      assert.equal((await store.thumbnail(basename(reference))).type, 'image/webp');
    }
    if (message.role === 'user') assert.equal(message.images.length, 1);
  }
});

test('supports diverse local paths, HTML img tags, and external absolute paths while blocking relative traversal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-link-paths-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'project');
  const hiddenDir = join(cwd, '.hidden', 'dir (1)');
  const outsideAbsDir = join(directory, 'temp-abs');
  await mkdir(hiddenDir, { recursive: true });
  await mkdir(outsideAbsDir, { recursive: true });

  const pixel = sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } });
  const shot = join(hiddenDir, 'shot 1.png');
  const absOutside = join(outsideAbsDir, 'qr.png');
  const percentFile = join(cwd, '100%ready.png');
  const traversalTarget = join(directory, 'outside.gif');
  await pixel.png().toFile(shot);
  await pixel.png().toFile(absOutside);
  await pixel.png().toFile(percentFile);
  await pixel.gif().toFile(traversalTarget);

  const fileUrl = pathToFileURL(shot).href;
  const localhostUrl = fileUrl.replace('file:///', 'file://localhost/');
  const encodedBackslashUrl = process.platform === 'win32'
    ? 'file:///' + shot[0].toLowerCase() + '%3A' + shot.slice(2).replaceAll('\\', '%5C') + '#L1'
    : fileUrl + '#L1';
  const parts = [
    '![backslash](' + shot + ')',
    '![forward-spaces](' + shot.replaceAll('\\', '/') + ')',
    '![localhost](' + localhostUrl + ')',
    '![encoded-backslash](' + encodedBackslashUrl + ')',
    '<img src="' + absOutside + '" alt="二维码">',
    '![percent](100%25ready.png)',
    '![traversal](../outside.gif)',
  ];
  const text = parts.join('\n\n');
  const codex = new EventEmitter();
  codex.call = async (method) => method === 'thread/read'
    ? { thread: { cwd } }
    : { data: [{ id: 'turn', items: [{ id: 'a', type: 'agentMessage', text }] }] };

  const store = new ImageStore(join(directory, 'cache'));
  const result = await new Conversations(codex, cwd, store).read('thread');
  const msg = result.turns[0].messages[0];
  const links = messageMarkdown(MarkdownIt).parse(msg.text, {})
    .flatMap((block) => block.children || []).filter((token) => ['image', 'link_open'].includes(token.type));
  assert.equal(links.length, parts.length);

  for (const token of links) {
    const src = token.attrGet('src');
    const ref = msg.imageSources?.[src];
    if (src === '../outside.gif') {
      assert.equal(ref, undefined);
      continue;
    }
    assert.match(ref, /^\/api\/images\/[a-f0-9]{64}\.png$/, src);
    assert.equal((await store.read(basename(ref))).type, 'image/png');
  }
});

test('sniffs mismatched formats, transcodes svg/bmp/ico/tiff/avif and tall or oversized images to relay-safe formats', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-link-formats-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'project');
  await mkdir(cwd);
  const store = new ImageStore(join(directory, 'cache'));

  const jpegBytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const wrongExtFile = join(cwd, 'actually-jpeg.png');
  await writeFile(wrongExtFile, jpegBytes);
  const wrongExtSrc = store.referenceLocal(wrongExtFile, undefined, cwd);
  assert.match(wrongExtSrc, /^\/api\/images\/[a-f0-9]{64}\.jpeg$/);
  assert.equal((await store.read(basename(wrongExtSrc))).type, 'image/jpeg');

  const storedWrongMime = store.store('data:image/png;base64,' + jpegBytes.toString('base64'));
  assert.match(storedWrongMime.src, /^\/api\/images\/[a-f0-9]{64}\.jpeg$/);
  assert.ok(storedWrongMime.url.startsWith('data:image/jpeg;base64,'));

  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#e11"/></svg>';
  const svgFile = join(cwd, 'vector.svg');
  await writeFile(svgFile, svgText, 'utf8');
  const svgDataSrc = store.preview('data:image/svg+xml;utf8,' + encodeURIComponent(svgText));
  assert.match(svgDataSrc, /^\/api\/images\/[a-f0-9]{64}\.png$/);
  assert.equal((await store.read(basename(svgDataSrc))).type, 'image/png');

  const bmpFile = join(cwd, 'bitmap.bmp');
  const icoFile = join(cwd, 'app.ico');
  const tiffFile = join(cwd, 'scan.tiff');
  const avifFile = join(cwd, 'modern.avif');
  await writeFile(bmpFile, makeBmp24(4, 4));
  await writeFile(icoFile, makeIco32(4, 4));
  await sharp({ create: { width: 4, height: 4, channels: 3, background: 'yellow' } }).tiff().toFile(tiffFile);
  await sharp({ create: { width: 4, height: 4, channels: 3, background: 'purple' } }).avif().toFile(avifFile);

  for (const file of [svgFile, bmpFile, icoFile, tiffFile, avifFile]) {
    const src = store.referenceLocal(file, undefined, cwd);
    assert.match(src, /^\/api\/images\/[a-f0-9]{64}\.png$/, file);
    const read = await store.read(basename(src));
    assert.equal(read.type, 'image/png', file);
    assert.ok(read.bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), file);
    const thumb = await store.thumbnail(basename(src));
    assert.equal(thumb.type, 'image/webp', file);
  }

  // Inline >3MB data URL in preview() should succeed (not rejected by 3MB upload cap).
  const bigPng = await sharp(Buffer.alloc(1200 * 1200 * 3, 123), { raw: { width: 1200, height: 1200, channels: 3 } })
    .png({ compressionLevel: 0 }).toBuffer();
  assert.ok(bigPng.length > 3 * 1024 * 1024);
  const bigPreview = store.preview('data:image/png;base64,' + bigPng.toString('base64'));
  assert.match(bigPreview, /^\/api\/images\/[a-f0-9]{64}\.png$/);
  assert.equal((await store.read(basename(bigPreview))).type, 'image/png');

  // Tall full-page screenshot exceeding 36M pixels should still produce a thumbnail.
  const tallFile = join(cwd, 'tall.png');
  await sharp({ create: { width: 1000, height: 40000, channels: 3, background: 'white' } }).png().toFile(tallFile);
  const tallSrc = store.referenceLocal(tallFile, undefined, cwd);
  const tallThumb = await store.thumbnail(basename(tallSrc));
  assert.equal(tallThumb.type, 'image/webp');
});

test('extracts Codex imageGeneration items, mention parts, and deduplicates embedded generated images', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-link-codex-items-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'project');
  await mkdir(cwd);
  const pixel = sharp({ create: { width: 4, height: 4, channels: 3, background: 'orange' } });
  const gen1 = join(cwd, 'gen1.png');
  const gen2 = join(cwd, 'gen2.png');
  const mentionImg = join(cwd, 'mention.png');
  await pixel.png().toFile(gen1);
  await pixel.png().toFile(gen2);
  await pixel.png().toFile(mentionImg);

  const turns = [
    {
      id: 'turn-1',
      status: 'completed',
      items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'check' }, { type: 'mention', name: 'mention.png', path: mentionImg }] },
        { id: 'ig1', type: 'imageGeneration', status: 'completed', revisedPrompt: null, result: '', savedPath: gen1 },
        { id: 'a1', type: 'agentMessage', text: 'Here it is:\n\n![gen1](' + gen1 + ')' },
      ],
    },
    {
      id: 'turn-2',
      status: 'completed',
      items: [
        { id: 'ig2', type: 'imageGeneration', status: 'completed', revisedPrompt: null, result: '', savedPath: gen2 },
        { id: 'a2', type: 'agentMessage', text: 'Generated without repeating path.' },
      ],
    },
  ];
  const codex = new EventEmitter();
  codex.call = async (method) => method === 'thread/read' ? { thread: { cwd } } : { data: turns.slice().reverse() };
  const store = new ImageStore(join(directory, 'cache'));
  const result = await new Conversations(codex, cwd, store).read('thread');

  assert.equal(result.turns[0].messages.length, 2);
  assert.equal(result.turns[0].messages[0].images.length, 1);
  assert.match(Object.values(result.turns[0].messages[1].imageSources)[0], /^\/api\/images\/[a-f0-9]{64}\.png$/);

  assert.equal(result.turns[1].messages.length, 2);
  assert.match(result.turns[1].messages[0].images[0], /^\/api\/images\/[a-f0-9]{64}\.png$/);
  assert.equal(result.turns[1].messages[1].text, 'Generated without repeating path.');
});

test('large native images keep original bytes in both local and data URL paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sanrelay-original-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = await sharp({ create: { width: 4800, height: 800, channels: 3, background: 'white' } })
    .png({ compressionLevel: 0 }).toBuffer();
  assert.ok(bytes.length > 10 * 1024 * 1024);
  const store = new ImageStore(join(root, 'cache'));
  const file = join(root, 'full.png');
  await writeFile(file, bytes);
  for (const src of [store.referenceLocal(file, undefined, root), store.preview('data:image/png;base64,' + bytes.toString('base64'))]) {
    const name = basename(src);
    const thumb = await store.thumbnail(name);
    assert.equal(thumb.type, 'image/webp');
    assert.ok(thumb.bytes.length < bytes.length);
    const original = await store.read(name);
    assert.equal(original.type, 'image/png');
    assert.ok(original.bytes.equals(bytes));
  }
});

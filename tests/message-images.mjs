import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import sharp from 'sharp';
import { Conversations } from '../lib/conversations.mjs';
import { ImageStore } from '../lib/images.mjs';
import { messageMarkdown } from '../web/message-markdown.mjs';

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

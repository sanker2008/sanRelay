// Both ends must use the same Markdown destination as the imageSources key.
export function messageMarkdown(MarkdownIt) {
  const parser = new MarkdownIt({ html: false, linkify: true, breaks: true });
  const normalize = parser.normalizeLink;
  parser.normalizeLink = (value) => {
    if (/^file:\/\/\//i.test(value)) {
      try {
        const url = new URL(value);
        if (!url.host && !url.pathname.startsWith('//') && /\.(?:png|jpe?g|webp|gif)$/i.test(url.pathname))
          return normalize(url.pathname);
      } catch {}
    }
    return normalize(value);
  };
  return parser;
}

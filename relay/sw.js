// Let the browser handle API calls, pairing and conversation data normally.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.mode !== 'navigate' || request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin + url.pathname !== self.registration.scope) return;
  event.respondWith(fetch(request).catch(() => new Response(
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Codex Link</title>' +
    '<script>try{const t=localStorage.getItem("codex-link.appearance");if(t==="light"||t==="dark")document.documentElement.style.colorScheme=t}catch{}</script>' +
    '<main><h1>Codex Link</h1><p>无法连接远程服务。请检查网络后重试。</p><a href="./">重新连接</a></main></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )));
});

/* 只缓存外壳，数据在 localStorage 里，不走缓存 */
const VERSION = 'bulou-v21';
const SHELL = [
  './',
  './index.html',
  './demo.html',
  './styles.css',
  './app.js',
  './parser.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION).then((c) =>
      // 逐个缓存：某个文件缺失（比如只传了部分文件）也不至于整包装不上
      Promise.all(SHELL.map((u) => c.add(u).catch(() => null)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 后端接口和跨域请求一律不碰，否则同步永远拿到第一次的旧快照
  if (url.origin !== location.origin) return;
  if (url.pathname.indexOf('/api/') === 0) return;

  // 打开页面走"先联网、断网再用缓存"，否则装到桌面后永远看到旧版
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((res) => {
        // 托管方返回 401 / 404 / 5xx 时，HTTP 层算"成功"，不会进 catch。
        // 不主动判一下，桌面图标就会在服务器抽风时白屏 —— 这类响应同样要退回缓存。
        if (!res || res.status !== 200) throw new Error('bad status ' + (res && res.status));
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy));
        return res;
      }).catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
    );
    return;
  }

  // 静态资源：先给缓存，同时后台更新，下次打开就是新的
  e.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

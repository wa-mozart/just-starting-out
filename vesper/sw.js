const prefix = "quiet-practice-app-";
const version = prefix + "18";
const base = self.registration.scope;
const home = new URL(base);
const shell = new URL("./index.html", base).href;
const paths = ["index.html", "style.css", "app.js", "timing.js", "storage.js",
  "manifest.webmanifest", "icon.png", "moonlit-forest.jpg", "forest-rain.m4a", "surf.wav",
  "fonts/cinzel-medium.woff2"];
const assets = new Set(paths.map(path => new URL(path, base).href));

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(version);
    const requests = [...assets].map(url => new Request(url, { cache: "reload", redirect: "error" }));
    await cache.addAll(requests);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== version) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function mediaRange(cached, header, type) {
  const media = await cached.blob();
  const size = media.size;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  const start = match?.[1] ? Number(match[1]) : Math.max(size - Number(match?.[2]), 0);
  const last = match?.[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!match || !(start <= last && start < size)) {
    return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
  }
  return new Response(media.slice(start, last + 1), {
    status: 206,
    headers: {
      "Content-Type": type,
      "Content-Length": last - start + 1,
      "Content-Range": "bytes " + start + "-" + last + "/" + size,
      "Accept-Ranges": "bytes",
    },
  });
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const page = new URL(request.url);
  if (request.mode === "navigate" && page.origin === home.origin &&
      (page.pathname === home.pathname || page.pathname === new URL(shell).pathname)) {
    // Keep the HTML and its cached modules on the same installed version.
    // Registration checks the service worker script for updates separately.
    event.respondWith(caches.open(version).then(async cache => await cache.match(shell) || fetch(request)));
    return;
  }
  if (!assets.has(request.url)) return;
  event.respondWith(caches.open(version).then(async cache => {
    const cached = await cache.match(request.url);
    if (!cached) return fetch(request);
    const range = request.headers.get("range");
    if (!range) return cached;
    if (page.pathname.endsWith(".wav")) return mediaRange(cached, range, "audio/wav");
    if (page.pathname.endsWith(".m4a")) return mediaRange(cached, range, "audio/mp4");
    return cached;
  }));
});

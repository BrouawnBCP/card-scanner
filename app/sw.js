// Offline support: app files are served network-first (updates show up when online),
// the OCR engine is cache-first (large and versioned), the card data network-first.
const CACHE = "card-scanner-v86";
const SHELL = ["./", "index.html", "style.css", "theme-galaxy.css", "app.js", "manifest.webmanifest", "icons/icon-180.png", "icons/icon-192.png", "icons/logo.png", "icons/brands/cardmarket.png", "icons/brands/vinted.png", "icons/games/yugioh.png", "icons/games/riftbound.svg", "icons/games/onepiece.png", "data/cards.json"];
// ort-wasm.wasm (no SIMD) is only fetched by old phones, so it is cached on first use instead.
const VENDOR = ["vendor/ort/ort.min.js", "vendor/ort/ort-wasm-simd.wasm", "vendor/paddle/det.onnx", "vendor/paddle/rec.onnx", "vendor/paddle/keys.txt", "vendor/supabase/supabase.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([...SHELL, ...VENDOR]).then(() => Promise.all(["data/riftbound.json", "data/onepiece.json"].map((f) => c.add(f).catch(() => {}))))).then(() => self.skipWaiting()));
});
// Card thumbnails get their own cache, kept across app updates.
const IMG_CACHE = "card-scanner-img";
// Artwork-scanner models and index (≈ 40 MB): their own cache, kept across app updates; their URLs carry
// a version (?v=) that changes when they are rebuilt.
const MODEL_CACHE = "card-scanner-models";
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== IMG_CACHE && k !== MODEL_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
const cacheFirst = (req, name) => caches.match(req).then((r) => r || fetch(req).then((res) => {
  if (res.ok) { const cp = res.clone(); caches.open(name).then((c) => c.put(req, cp)); }
  return res;
}));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.includes("/img/")) { e.respondWith(cacheFirst(e.request, IMG_CACHE)); return; }
  // models and index: kept by URL (a new version gets a new ?v= / ?h=); index-ygo.json (the list of the
  // index's cards and its hash) goes the normal network-first way below
  if ((url.pathname.includes("/models/") && !url.pathname.endsWith(".json")) || url.pathname.includes("/vendor/ort-1.31/")) { e.respondWith(cacheFirst(e.request, MODEL_CACHE)); return; }
  if (url.pathname.includes("/vendor/")) { e.respondWith(cacheFirst(e.request, CACHE)); return; }
  // speed-test.html only: cross-origin isolation (COOP/COEP headers, which GitHub Pages cannot send), so
  // that ONNX Runtime may use several threads there. The app itself is not isolated: isolation blocks
  // pictures from other sites that do not allow it (Pokémon, One Piece, Riftbound thumbnails).
  // (?mode=worker: not isolated, exactly like the app, so its engine runs as it does in the app)
  if (url.pathname.endsWith("/speed-test.html") && !url.search.includes("mode=worker")) {
    e.respondWith(fetch(e.request.url, { cache: "no-cache" }).then((res) => {
      const h = new Headers(res.headers);
      h.set("Cross-Origin-Opener-Policy", "same-origin"); h.set("Cross-Origin-Embedder-Policy", "require-corp");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }));
    return;
  }
  // no-cache: always ask GitHub Pages whether the file changed (its HTTP cache lasts 10 min).
  e.respondWith(fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" }).then((res) => {
    if (res.ok) { const cp = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
});

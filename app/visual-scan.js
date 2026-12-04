import { CodeEvidence } from "./visual-scan/code-evidence.js";

/* Yu-Gi-Oh scanner by artwork (visual-scan/embed-worker.js finds the card and its closest cards),
   then the set code under the artwork is read, among the prints of those cards only. */

const MIN_SCORE = 0.38;   // below: no known card in front of the camera
const SURE_GAP = 0.07;    // top 1 ahead of top 2 by this much: the artwork alone is reliable
const NEAR = 0.07;        // otherwise, every candidate within this distance of the top 1 is kept (max 5)

/** readArea(canvas) = the app's set-code reader on an area (text finder + recognition): { lines, matches }. */
export function createVisualScanner(readArea, record = () => {}, { prints, cards, debug, readStrip } = {}) {
  const worker = new Worker(new URL("./visual-scan/embed-worker.js?v=1", import.meta.url));
  const evidence = new CodeEvidence(true);
  const native = document.createElement("canvas");
  const small = document.createElement("canvas");
  const context = native.getContext("2d", { willReadFrequently: true });
  const smallContext = small.getContext("2d", { willReadFrequently: true });
  const cardOfId = new Map();
  cards?.forEach((c, i) => { if (c[2]) cardOfId.set(c[2], i); });
  let pending, stopped = false, identity, frame = 0, attempt = 0, lastCode = null, absentSince = null;

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    worker.terminate();
    pending?.(null);
    if (reason) record("visual-error", { reason });
  }
  worker.onmessage = ({ data }) => {
    if (data.type === "error") stop(data.message);
    else pending?.(data);
  };
  worker.onerror = (event) => stop(event.message || "Erreur du worker");

  function request(data, transfer = []) {
    if (stopped) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => stop(`Délai dépassé : ${data.type}`), 20_000);
      pending = (result) => { clearTimeout(timeout); pending = null; resolve(result); };
      worker.postMessage(data, transfer);
    });
  }

  let initialized = false;
  const base = new URL("./", import.meta.url).href;
  request({ type: "init", base })
    .then((result) => {
      if (result && !stopped) { initialized = true; record("visual-ready"); } else stop();
    }).catch((error) => stop(String(error)));

  /** The part of the card around the set code (right, under the artwork), straightened, at full camera
      resolution. The corners found by the detector sit a little inside a Yu-Gi-Oh card, so the area is
      generous and the app's text finder locates the code line in it. */
  function codeArea(points, source) {
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = points;
    const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2, sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    let g = 0, h = 0;
    if (sx || sy) { const d = dx1 * dy2 - dx2 * dy1; g = (sx * dy2 - dx2 * sy) / d; h = (dx1 * sy - sx * dy1) / d; }
    const H = [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
    const map = (u, v) => { const w = H[6] * u + H[7] * v + 1; return [(H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w]; };
    const cardW = Math.max(Math.hypot(x1 - x0, y1 - y0), Math.hypot(x2 - x3, y2 - y3));
    const cardH = Math.max(Math.hypot(x3 - x0, y3 - y0), Math.hypot(x2 - x1, y2 - y1));
    const [left, right, top, bottom] = [0.45, 1.02, 0.6, 0.8];
    const corners = [map(left, top), map(right, top), map(right, bottom), map(left, bottom)];
    const bx = Math.max(0, Math.floor(Math.min(...corners.map((p) => p[0]))) - 2);
    const by = Math.max(0, Math.floor(Math.min(...corners.map((p) => p[1]))) - 2);
    const bw = Math.min(source.videoWidth, Math.ceil(Math.max(...corners.map((p) => p[0]))) + 3) - bx;
    const bh = Math.min(source.videoHeight, Math.ceil(Math.max(...corners.map((p) => p[1]))) + 3) - by;
    if (bw < 8 || bh < 8) return null;
    native.width = bw; native.height = bh;
    context.drawImage(source, bx, by, bw, bh, 0, 0, bw, bh);
    const src = context.getImageData(0, 0, bw, bh).data;
    // enlarged when small: the text finder needs the code bigger (as in the app's own code strip)
    const k = Math.max(1, Math.min(2.5, 960 / (cardW * (right - left))));
    const W = Math.round(cardW * (right - left) * k), Hh = Math.round(cardH * (bottom - top) * k);
    const out = new ImageData(W, Hh), o8 = out.data;
    for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) {
      let [px, py] = map(left + (right - left) * (x + 0.5) / W, top + (bottom - top) * (y + 0.5) / Hh);
      px = Math.min(bw - 1.001, Math.max(0, px - bx)); py = Math.min(bh - 1.001, Math.max(0, py - by));
      const ix = px | 0, iy = py | 0, fx = px - ix, fy = py - iy, i = (iy * bw + ix) * 4, j = i + bw * 4, o = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const a = src[i + c] + (src[i + 4 + c] - src[i + c]) * fx, b = src[j + c] + (src[j + 4 + c] - src[j + c]) * fx;
        o8[o + c] = a + (b - a) * fy;
      }
      o8[o + 3] = 255;
    }
    const canvas = document.createElement("canvas"); canvas.width = W; canvas.height = Hh;
    canvas.getContext("2d").putImageData(out, 0, 0);
    return canvas;
  }

  return {
    stop,
    accept(code) { lastCode = code; },
    async read(video) {
      if (!initialized || stopped || video.readyState < 2) return { handled: false };
      const width = video.videoWidth, height = video.videoHeight;
      if (!width || !height) return { handled: false };
      const atMs = performance.now();
      // no full-resolution copy of the frame (heavy in 4K): a 960 px copy for the worker, and later only the
      // pixels around the set code. The frame is frozen in `native` only when a card is about to be added.
      const scale = Math.min(1, 960 / Math.max(width, height));
      small.width = Math.round(width * scale); small.height = Math.round(height * scale);
      smallContext.imageSmoothingQuality = "high";
      smallContext.drawImage(video, 0, 0, small.width, small.height);
      const pixels = smallContext.getImageData(0, 0, small.width, small.height).data;
      const result = await request({ type: "frame", pixels, width: small.width, height: small.height }, [pixels.buffer]);
      if (!result) return { handled: false };
      const top = result.top.map((t) => ({ card: cardOfId.get(t.id), score: t.score })).filter((t) => t.card !== undefined);
      const best = top[0]?.score ?? 0, sure = top.length > 1 && best - top[1].score >= SURE_GAP;
      record("visual-frame", { best: +best.toFixed(3), sure, posed: result.posed, poseMs: result.poseMs, embedMs: result.embedMs });
      // the corners must outline something card-shaped and big enough: on an empty table the detector still
      // returns a shape, and a plain artwork can then look similar
      const pts = result.quad.map(([x, y]) => [x * width, y * height]);
      const side = (a, b) => Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]);
      const qw = (side(0, 1) + side(3, 2)) / 2, qh = (side(0, 3) + side(1, 2)) / 2;
      const cardLike = qh > 0 && qw / qh > 0.55 && qw / qh < 0.95 && qh > 0.2 * Math.max(width, height);
      if (best < MIN_SCORE || !cardLike) {
        absentSince ??= atMs;
        const released = atMs - absentSince >= 2000;
        if (released) lastCode = null;
        return { handled: false, released };
      }
      absentSince = null;
      const candidates = sure ? [top[0].card] : top.filter((t) => t.score >= best - NEAR).slice(0, 5).map((t) => t.card);
      if (candidates[0] !== identity) { identity = candidates[0]; evidence.reset(); }
      const points = result.quad.map(([x, y]) => [x * width, y * height]);
      const x = Math.max(0, Math.floor(Math.min(...points.map((p) => p[0]))));
      const y = Math.max(0, Math.floor(Math.min(...points.map((p) => p[1]))));
      const w = Math.min(width, Math.ceil(Math.max(...points.map((p) => p[0])))) - x;
      const h = Math.min(height, Math.ceil(Math.max(...points.map((p) => p[1])))) - y;
      if (w <= 0 || h <= 0) return { handled: false };
      const area = codeArea(points, video);
      if (!area) return { handled: false };
      const t2 = performance.now();
      // two ways to read the code: the app's own code strip (full camera resolution) on the card found, and the
      // straightened area under the artwork. On 44 recorded frames the strip read 15 codes, the area 7 (all
      // also read by the strip), so the strip runs 2 frames out of 3.
      const res = readStrip && ++attempt % 3 !== 0
        ? (await readStrip({ x, y, w, h })) || { lines: [], matches: [] }
        : await readArea(area);
      const ocrMs = Math.round(performance.now() - t2);
      // only real prints of a candidate card count
      const codes = [...new Set(res.matches.filter((m) => m.region && prints[m.key]?.some((row) => candidates.includes(row[0]))).map((m) => m.code))];
      if (debug) debug.last = { area, texts: res.lines.map((l) => l.text), quad: points };
      if (stopped) return { handled: false };
      const seen = evidence.observe(codes, ++frame, atMs);
      // artwork sure + one code of that very card read cleanly: one read is enough; otherwise two in a row
      const code = sure && codes.length === 1 ? codes[0] : seen;
      const confirmed = code && codes.includes(code) ? code : null;
      // the card whose prints contain the confirmed code
      const card = confirmed ? candidates.find((c) => matchCard(confirmed, c)) ?? candidates[0] : candidates[0];
      record("visual-read", { codes, confirmed, candidates: candidates.length });
      return { handled: true, confirmed, code: confirmed !== lastCode ? confirmed : null,
        card, candidates, sure, best, source: video, rect: { x, y, w, h }, quad: points,
        times: { pose: result.poseMs, embed: result.embedMs, ocr: ocrMs, total: Math.round(performance.now() - atMs) } };
    },
  };

  function matchCard(code, card) {
    const m = /^([A-Z0-9]+)-[A-Z]*(\d+)$/.exec(code);
    const rows = m && prints[`${m[1]}-${m[2]}`];
    return !!rows?.some((row) => row[0] === card);
  }
}

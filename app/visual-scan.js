import { CodeEvidence } from "./visual-scan/code-evidence.js";

/* Yu-Gi-Oh scanner by artwork (visual-scan/embed-worker.js finds the card and its closest cards),
   then the set code under the artwork is read, among the prints of those cards only. */

const MIN_SCORE = 0.38;   // below: no known card in front of the camera
const SURE_GAP = 0.07;    // top 1 ahead of top 2 by this much: the artwork alone is reliable
const NEAR = 0.07;        // otherwise, every candidate within this distance of the top 1 is kept (max 5)
const CODE_MIN_SCORE = 0.5; // below: likely the background, the code is not read
const LANGS = ["EN", "FR", "DE", "IT", "PT", "SP"]; // languages a set code can carry
let keysOfCard = null;    // card index -> its set-code keys (built once from the prints)
// characters the OCR mixes up: reading one for the other costs half a mistake when matching a code
const CONFUSED = new Set(["O0", "Q0", "D0", "U0", "I1", "L1", "J1", "T7", "Z2", "S5", "B8", "G6", "A4", "EF", "IL", "OQ", "OD", "CG"].flatMap((p) => [p, p[1] + p[0]]));

/** readArea(canvas) = the app's set-code reader on an area (text finder + recognition): { lines, matches }. */
export function createVisualScanner(readArea, record = () => {}, { prints, cards, debug, readStrip, gpu = true, after = null, stripOf3 = 1, game = "ygo", readCode = game === "ygo", minScore = MIN_SCORE } = {}) {
  // One engine at a time: where the browser has WebGPU, the graphics chip one (iPhone 16e: ready in ~4 s, then
  // ~0.1 s a frame), started once `after` (the app's code reader) is loaded; the ordinary one only if WebGPU fails.
  // Both at once, with the camera and the code reader loading too, used too much memory: iOS closed the page.
  // Until an engine is ready the app reads codes its usual way.
  const workerUrl = (gpu) => new URL(`./visual-scan/embed-worker.js?v=11${gpu ? "&gpu=1" : ""}`, import.meta.url);
  let worker = null, usingGpu = false, lastMem = null;
  const evidence = new CodeEvidence(true);
  const native = document.createElement("canvas");
  const small = document.createElement("canvas");
  const context = native.getContext("2d", { willReadFrequently: true });
  const smallContext = small.getContext("2d", { willReadFrequently: true });
  const cardOfId = new Map();
  // Yu-Gi-Oh index ids = YGOPRODeck card ids; other games: the card's index in their data
  if (game === "ygo") cards?.forEach((c, i) => { if (c[2]) cardOfId.set(c[2], i); });
  else cards?.forEach((c, i) => cardOfId.set(i, i));
  let pending, stopped = false, identity, frame = 0, attempt = 0, lastCode = null, absentSince = null;

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    worker?.terminate();
    pending?.(null);
    if (reason) record("visual-error", { reason });
  }
  // what a worker error does: stops the scanner, except while WebGPU is being prepared (then: ordinary engine)
  let onFail = stop;
  function listen(w) {
    w.onmessage = ({ data }) => {
      if (data.type === "error") onFail(data.message);
      else if (data.type === "step") record("visual-gpu-step", { step: data.step });
      else pending?.(data);
    };
    w.onerror = (event) => onFail(event.message || "Erreur du worker");
  }

  // one request at a time (frames and the code reader share the worker): they wait in line
  let line = Promise.resolve();
  function request(data, transfer = [], ms = 20_000) {
    const run = () => send(data, transfer, ms);
    const p = line.then(run, run);
    line = p.catch(() => {});
    return p;
  }
  function send(data, transfer, ms) {
    if (stopped || !worker) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => onFail(`Délai dépassé : ${data.type}`), ms);
      pending = (result) => { clearTimeout(timeout); pending = null; resolve(result); };
      worker.postMessage(data, transfer);
    });
  }

  let initialized = false;
  const base = new URL("./", import.meta.url).href;
  (async () => {
    if (gpu && typeof navigator !== "undefined" && navigator.gpu) {
      await Promise.resolve(after).catch(() => {});
      if (stopped) return;
      const t0 = performance.now();
      onFail = (reason) => { record("visual-gpu-failed", { reason }); const w = worker; worker = null; w?.terminate(); pending?.(null); };
      record("visual-gpu-start");
      worker = new Worker(workerUrl(true)); listen(worker);
      const ready = await request({ type: "init", base, game }, [], 60_000);
      if (stopped) return;
      if (ready) {
        onFail = stop; usingGpu = true; initialized = true;
        record("visual-gpu-ready", { ms: Math.round(performance.now() - t0) }); record("visual-gpu"); record("visual-ready");
        return;
      }
    }
    onFail = stop;
    worker = new Worker(workerUrl(false)); listen(worker);
    const ready = await request({ type: "init", base, game });
    if (ready && !stopped) { initialized = true; record("visual-ready"); } else stop();
  })().catch((error) => stop(String(error)));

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
    /** Back on the scanner after a pause (the engine is kept a few minutes): start from a clean state. */
    reset() { lastCode = null; identity = undefined; absentSince = null; evidence.reset(); },
    /** The app's code reader run by this engine (WebGPU only): model "det" (text finder) or "rec" (line reader),
        float input `data` of shape `dims` (given away); { data, dims } of its output. Throws when it cannot. */
    async ocr(model, data, dims) {
      if (!usingGpu || stopped) throw new Error("moteur WebGPU indisponible");
      const r = await request({ type: "ocr", model, data, dims }, [data.buffer]);
      if (!r || r.type !== "ocr") throw new Error(r?.message || "lecture impossible");
      return r;
    },
    /** Memory held by the engine (MB): its WebAssembly memory and, with WebGPU, the graphics chip buffers. */
    get mem() { return lastMem; },
    /** Engine in use, for the diagnostic display: "gpu", "cpu" or "" (not ready). */
    get engine() { return stopped || !initialized ? "" : usingGpu ? "gpu" : "cpu"; },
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
      lastMem = { wasm: result.memMB, gpu: result.gpuMB };
      const top = result.top.map((t) => ({ card: cardOfId.get(t.id), score: t.score })).filter((t) => t.card !== undefined);
      // "sure": ahead of the first candidate with another name (reprints of the same artwork share a name and
      // score alike: that is the print to choose, not doubt about the card)
      const best = top[0]?.score ?? 0, other = top.find((t) => cards?.[t.card]?.[0] !== cards?.[top[0]?.card]?.[0]);
      const sure = top.length > 1 && best - (other ? other.score : 0) >= SURE_GAP;
      record("visual-frame", { best: +best.toFixed(3), sure, posed: result.posed, poseMs: result.poseMs, embedMs: result.embedMs });
      // the corners must outline something card-shaped and big enough: on an empty table the detector still
      // returns a shape, and a plain artwork can then look similar
      const pts = result.quad.map(([x, y]) => [x * width, y * height]);
      const side = (a, b) => Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]);
      const qw = (side(0, 1) + side(3, 2)) / 2, qh = (side(0, 3) + side(1, 2)) / 2;
      const cardLike = qh > 0 && qw / qh > 0.55 && qw / qh < 0.95 && qh > 0.2 * Math.max(width, height);
      // minScore: below, no known card in front of the camera (per game: Riftbound's smaller index needs more)
      if (best < minScore || !cardLike) {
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
      // a weak match is most often the background between two cards (scores 0.39–0.50 on recorded sessions,
      // real cards ≥ 0.6 when held close): no code reading there, the next card is looked for sooner
      // artwork only (games whose code matters less): the card is the answer, no code reading
      if (best < CODE_MIN_SCORE || !readCode) {
        return { top: top.slice(0, 5), handled: true, confirmed: null, code: null, card: candidates[0], candidates, sure: sure && best >= CODE_MIN_SCORE, best, source: video,
          rect: { x, y, w, h }, quad: points, times: { pose: result.poseMs, embed: result.embedMs, ocr: 0, total: Math.round(performance.now() - atMs) } };
      }
      const area = codeArea(points, video);
      if (!area) return { handled: false };
      const t2 = performance.now();
      // two ways to read the code: the app's own code strip (full camera resolution) on the card found, and the
      // straightened area under the artwork. The area is faster (iPhone: 127 ms against 210) and, with the
      // matching against the candidate cards, reads as many codes: on 5 recorded sessions (240 frames) the strip
      // 1 frame out of 3 reads the same 23 codes as 2 out of 3, none later, with 19 % less reading time; without
      // the strip at all, the iPhone lost a code (EEN-FR023), so it stays as a safety net.
      // stripOf3: frames out of 3 read with the strip (the others: the straightened area)
      const res = readStrip && ++attempt % 3 >= 3 - stripOf3
        ? (await readStrip({ x, y, w, h })) || { lines: [], matches: [] }
        : await readArea(area);
      const ocrMs = Math.round(performance.now() - t2);
      // only real prints of a candidate card count
      let codes = [...new Set(res.matches.filter((m) => m.region && prints[m.key]?.some((row) => candidates.includes(row[0]))).map((m) => m.code))];
      // no exact read: compare what was read with the codes of the candidate cards only (a few dozen), one
      // character off is enough ("FEN-FR023" is EEN-FR023)
      if (!codes.length) { const near = nearCode(res.lines.map((l) => l.text), candidates); if (near) codes = [near]; }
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

  /** Set codes printed for a card, in every language ("SDWD-017" -> SDWD-EN017, SDWD-FR017…). */
  function codesOf(card) {
    if (!keysOfCard) {
      keysOfCard = new Map();
      for (const [key, rows] of Object.entries(prints)) for (const row of rows) {
        if (!keysOfCard.has(row[0])) keysOfCard.set(row[0], new Set());
        keysOfCard.get(row[0]).add(key);
      }
    }
    const out = [];
    for (const key of keysOfCard.get(card) || []) { const [set, num] = key.split("-"); for (const l of LANGS) out.push(`${set}-${l}${num}`); }
    return out;
  }
  /** Cost of aligning each prefix of `code` with a piece of `text` (free start and end in the text). A known
      OCR confusion (O/0, I/1, S/5, E/F…) costs half a mistake. best[i] is for code[0:i]. */
  function prefixCosts(code, text) {
    let prev = new Array(text.length + 1).fill(0);
    const best = [0];
    for (let i = 1; i <= code.length; i++) {
      const cur = [i];
      for (let j = 1; j <= text.length; j++) {
        const a = code[i - 1], b = text[j - 1], sub = a === b ? 0 : CONFUSED.has(a + b) ? 0.5 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + sub);
      }
      prev = cur;
      best.push(Math.min(...cur));
    }
    return best;
  }
  /** The set code, deduced from imperfect reads, among the prints of the candidate cards only (a few dozen
      codes). Rule A: the whole code is read within one mistake, with a clear winner. Rule B: a cut read
      ("SDWD-EN…") that only one print fits — set, dash and both language letters read almost exactly.
      Measured on 86 recorded frames: 31 codes instead of 27 for exact reads, none wrong. */
  function nearCode(lines, cands) {
    const texts = lines.map((t) => t.toUpperCase().replace(/[—–_~=]/g, "-").replace(/[^A-Z0-9-]/g, ""))
      .filter((t) => t.length >= 4 && t.length <= 16 && t.includes("-"));
    if (!texts.length) return null;
    const full = new Map(), cut = [];
    for (const card of cands) for (const code of codesOf(card)) {
      const set = code.split("-")[0];
      for (const t of texts) {
        const b = prefixCosts(code, t), f = b[code.length];
        if (!full.has(code) || f < full.get(code)) full.set(code, f);
        let len = 0;
        // set, dash and BOTH language letters: one letter alone gave SDWD-IT017 then SDWD-FR017 for an
        // English card on recorded sessions (even when allowed only for the scanning language)
        for (let i = set.length + 3; i <= code.length; i++) if (b[i] <= 0.5) len = i;
        if (len) cut.push({ code, len });
      }
    }
    const ranked = [...full.entries()].sort((a, b) => a[1] - b[1]);
    if (ranked.length && ranked[0][1] <= 1 && (ranked.length < 2 || ranked[1][1] >= ranked[0][1] + 0.5)) return ranked[0][0];
    if (cut.length) {
      const longest = Math.max(...cut.map((c) => c.len)), fits = new Set(cut.filter((c) => c.len === longest).map((c) => c.code));
      if (fits.size === 1) return [...fits][0];
    }
    return null;
  }

  function matchCard(code, card) {
    // the number may start with a letter (L26D-ENX21 -> key L26D-X21)
    const m = /^([A-Z0-9]+)-(EN|FR|DE|IT|PT|SP|E|F|G|D|I|P|S)?([A-Z]?\d+[A-Z]?)$/.exec(code);
    const rows = m && prints[`${m[1]}-${m[3]}`];
    return !!rows?.some((row) => row[0] === card);
  }
}

import { CodeEvidence } from "./visual-scan/code-evidence.js";
import { prepareCodeReader, readCodesFromStrips, scanCardIndex } from "./visual-scan/code-reader.js?v=7";

export function createVisualScanner(getRecognitionEngine, record = () => {}, { recoverLocal = true } = {}) {
  const worker = new Worker(new URL("./visual-scan/worker.js?v=12", import.meta.url));
  const evidence = new CodeEvidence(true);
  const native = document.createElement("canvas");
  const small = document.createElement("canvas");
  const context = native.getContext("2d", { willReadFrequently: true });
  const smallContext = small.getContext("2d", { willReadFrequently: true });
  let pending, stopped = false, identity, frame = 0, lastCode = null, absentSince = null;

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    worker.terminate();
    pending?.(null);
    if (reason) record("visual-error", { reason });
  }

  worker.onmessage = ({ data }) => {
    if (data.type === "progress") { record("visual-loading", { stage: data.message }); return; }
    if (data.type === "error" || data.type === "ocr-error") stop(data.message);
    else pending?.(data);
  };
  worker.onerror = event => stop(event.message || "Erreur du worker");

  function request(data, pixels) {
    if (stopped) return Promise.resolve(null);
    return new Promise(resolve => {
      const timeout = setTimeout(() => stop(`Délai dépassé : ${data.type}`), 20_000);
      pending = result => {
        clearTimeout(timeout);
        pending = null;
        resolve(result);
      };
      worker.postMessage(data, pixels ? [pixels.buffer] : []);
    });
  }

  let initialized = false;
  Promise.all([request({ type: "init", recoverLocal }), prepareCodeReader(getRecognitionEngine)])
    .then(([result]) => {
      if (result && !stopped) {
        initialized = true;
        record("visual-ready");
      } else stop();
    }).catch(error => stop(String(error)));

  return {
    stop,
    accept(code) { lastCode = code; },
    async read(video) {
      if (!initialized || stopped || video.readyState < 2) return { handled: false };
      const width = video.videoWidth, height = video.videoHeight;
      if (!width || !height) return { handled: false };
      const atMs = performance.now();
      const scale = 360 / Math.max(width, height);
      small.width = Math.round(width * scale);
      small.height = Math.round(height * scale);
      smallContext.imageSmoothingQuality = "high";
      if (native.width !== width || native.height !== height) {
        native.width = width;
        native.height = height;
      }
      context.drawImage(video, 0, 0);
      smallContext.drawImage(native, 0, 0, small.width, small.height);
      const pixels = smallContext.getImageData(0, 0, small.width, small.height).data;
      const result = await request({ type: "frame", pixels, width: small.width, height: small.height }, pixels);
      if (!result) return { handled: false };
      const card = scanCardIndex(result.identity);
      record("visual-frame", { identity: result.identity, framed: Boolean(result.quad),
        supported: card !== undefined, search: result.search, computeMs: result.ms,
        recovered: result.recovered === true });
      if (result.identity !== identity) {
        identity = result.identity;
        evidence.reset();
      }
      if (card === undefined || !result.quad) {
        absentSince ??= atMs;
        const released = atMs - absentSince >= 2000;
        if (released) lastCode = null;
        return { handled: false, released };
      }
      absentSince = null;
      const points = result.quad.map(([x, y]) => [x * width, y * height]);
      const x = Math.max(0, Math.floor(Math.min(...points.map(point => point[0]))));
      const y = Math.max(0, Math.floor(Math.min(...points.map(point => point[1]))));
      const w = Math.min(width, Math.ceil(Math.max(...points.map(point => point[0])))) - x;
      const h = Math.min(height, Math.ceil(Math.max(...points.map(point => point[1])))) - y;
      if (w <= 0 || h <= 0) return { handled: false };
      const corners = points.flatMap(([px, py]) => [px - x, py - y]);
      const crop = context.getImageData(x, y, w, h).data;
      const strips = await request({ type: "strips", pixels: crop, width: w, height: h, corners }, crop);
      if (!strips) return { handled: false };
      const { codes } = await readCodesFromStrips(strips.strips, identity, { greenFallback: true });
      if (stopped) return { handled: false };
      const code = evidence.observe(codes, ++frame, atMs);
      const confirmed = code && codes.includes(code) ? code : null;
      record("visual-read", { codes, confirmed });
      return { handled: true, confirmed, code: confirmed !== lastCode ? confirmed : null,
        card, source: native, rect: { x, y, w, h } };
    },
  };
}

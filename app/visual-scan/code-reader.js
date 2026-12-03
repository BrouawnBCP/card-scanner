import { configure, grayStretch, matchAll, recognize } from "./ocr-shared.js";

const cardIndexes = new Map([
  ["Éclatante Cartesia", 1406],
  ["Animal Féérique - Blanche", 4463],
  ["Dragon Blanc aux Yeux Bleus", 1475],
  ["Albion le Dragon Obscur", 212],
  ["Wynn", 9814],
  ["Fusion Destiny", 4969],
  ["Sorath l Invoque", 6624],
  ["Zone de Dimension Parallele", 3284],
  ["Mudragon of the Swamp", 8581],
  ["Predaplant Bal Teah", 9893],
  ["S-Force Nightcatcher", 10899],
  ["Virakam", 13872],
  ["Tearlaments Reinoheart", 12602],
]);
const twoLetterLanguageSets = new Set(["CH01", "MP24"]);

export const scanCardIndex = identity => cardIndexes.get(identity);

const strip = document.createElement("canvas");
const context = strip.getContext("2d", { willReadFrequently: true });
let ready;

async function loadRecognitionEngine() {
  const ort = globalThis.ort;
  ort.env.wasm.wasmPaths = new URL("vendor/ort/", location.href).href;
  ort.env.wasm.numThreads = 1;
  const [rec, keyRequest] = await Promise.all([
    ort.InferenceSession.create("vendor/paddle/rec.onnx", { executionProviders: ["wasm"] }),
    fetch("vendor/paddle/keys.txt"),
  ]);
  if (!keyRequest.ok) throw new Error("Alphabet OCR indisponible");
  const keys = (await keyRequest.text()).split(/\r?\n/);
  if (keys.at(-1) === "") keys.pop();
  keys.push(" ");
  return { rec, keys };
}

export function prepareCodeReader(getRecognitionEngine = loadRecognitionEngine) {
  ready ??= (async () => {
    const [engine, printRequest] = await Promise.all([
      getRecognitionEngine(),
      fetch(new URL("ocr-prints.json", import.meta.url)),
    ]);
    if (!printRequest.ok) throw new Error("Catalogue OCR indisponible");
    const prints = await printRequest.json();
    configure({ prints }, async () => engine);
    return prints;
  })().catch(error => { ready = null; throw error; });
  return ready;
}

export async function readCodesFromStrips(strips, identity, { includeDiagnostics = false, greenFallback = false } = {}) {
  const prints = await prepareCodeReader(), cardIndex = cardIndexes.get(identity);
  const codes = new Set();
  const diagnostics = [];
  function addMatches(text) {
    for (const candidate of matchAll(text)) {
      if (!candidate.region) continue;
      const setCode = candidate.key.split("-")[0];
      if (twoLetterLanguageSets.has(setCode) && candidate.region.length !== 2) continue;
      const compatible = cardIndex === undefined ? candidate.exact : prints[candidate.key].includes(cardIndex);
      if (compatible) codes.add(candidate.code);
    }
  }
  for (const [width, height, pixels] of strips) {
    strip.width = width;
    strip.height = height;
    context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
    const box = { x: 0, y: 0, w: width, h: height };
    const raw = await recognize(strip, box);
    const image = includeDiagnostics ? strip.toDataURL("image/png") : null;
    grayStretch(strip);
    const contrast = await recognize(strip, box);
    if (includeDiagnostics) diagnostics.push({ image, raw, contrast });
    addMatches(raw);
    addMatches(contrast);
  }
  const greenTried = greenFallback && !codes.size;
  if (greenTried) {
    for (const [index, [width, height, pixels]] of strips.entries()) {
      const green = new Uint8ClampedArray(pixels);
      for (let i = 0; i < green.length; i += 4) green[i] = green[i + 2] = green[i + 1];
      strip.width = width;
      strip.height = height;
      context.putImageData(new ImageData(green, width, height), 0, 0);
      const reading = await recognize(strip, { x: 0, y: 0, w: width, h: height });
      addMatches(reading);
      if (includeDiagnostics) diagnostics[index].green = reading;
    }
  }
  return { codes: [...codes], diagnostics, greenTried };
}

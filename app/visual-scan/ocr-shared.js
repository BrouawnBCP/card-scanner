let DATA, PREFIXES;
const REGION = { FR: "French", F: "French", EN: "English", E: "English", DE: "German", G: "German", D: "German", IT: "Italian", I: "Italian", SP: "Spanish", S: "Spanish", ES: "Spanish", PT: "Portuguese", P: "Portuguese" };

const L2D = { O: "0", Q: "0", D: "0", U: "0", I: "1", L: "1", J: "1", T: "7", Z: "2", S: "5", B: "8", G: "6", A: "4" };
const D2L = { 0: "O", 1: "I", 5: "S", 8: "B", 2: "Z", 6: "G", 4: "A", 7: "T" };
const REGION_FIX = { EH: "EN", FN: "EN", EW: "EN", ER: "FR", PR: "FR", FA: "FR", FB: "FR", DF: "DE", OE: "DE", IF: "IT", SF: "SP", SR: "SP", PF: "PT" };
function prefixVariants(p, loose = false) {
  if (PREFIXES.has(p)) return [p];
  const opts = [...p].map((ch) => { const s = new Set([ch]); if (L2D[ch]) s.add(L2D[ch]); if (D2L[ch]) s.add(D2L[ch]); return [...s]; });
  const out = [];
  (function rec(i, acc, changes) {
    if (out.length > 3) return;
    if (i === opts.length) { if (PREFIXES.has(acc)) out.push(acc); return; }
    for (const c of opts[i]) { const ch = c !== p[i]; if (ch && changes >= 2) continue; rec(i + 1, acc + c, changes + (ch ? 1 : 0)); }
  })(0, "", 0);
  // The corrections below only for a clean "XXXX-FR123" read (hyphen, language, 3 real digits): on
  // ordinary words they invent codes ("UNE FOIS" would be DUNE-015).
  if (!loose) return out;
  // a vertical stroke (artwork spilling over the code on Overframe cards, a card edge) read as an extra
  // I / L / 1 / J: "MIAMS" is MAMS. Not an exact read, so it still needs a second matching frame.
  if (!out.length && p.length >= 4)
    for (let i = 0; i < p.length; i++) if ("IL1J".includes(p[i])) { const q = p.slice(0, i) + p.slice(i + 1); if (PREFIXES.has(q) && !out.includes(q)) out.push(q); }
  // a thin I read as T ("PHNT" is PHNI)
  if (!out.length && p.includes("T"))
    for (let i = 0; i < p.length; i++) if (p[i] === "T") { const q = p.slice(0, i) + "I" + p.slice(i + 1); if (PREFIXES.has(q) && !out.includes(q)) out.push(q); }
  // the first letter lost against the card frame ("NFO" is INFO): only when a single set fits
  if (!out.length && p.length === 3) { const fit = [...PREFIXES].filter((q) => q.length === 4 && q.endsWith(p)); if (fit.length === 1) out.push(fit[0]); }
  return out;
}
// Letters OCR may return in place of a digit (Z is ambiguous: 2 or 7).
const L2DS = { O: ["0"], Q: ["0"], D: ["0"], U: ["0"], I: ["1"], L: ["1"], J: ["1"], T: ["7"], Z: ["2", "7"], S: ["5"], B: ["8"], G: ["6"], A: ["4"] };
function parseSuffix(s) {
  if (s.length < 3 || s.length > 6) return null;
  let nums = [""], clean = true;
  for (const c of s.slice(-3)) {
    const opts = /\d/.test(c) ? [c] : (L2DS[c] || []);
    if (!opts.length) return null;
    if (!/\d/.test(c)) clean = false;
    nums = nums.flatMap((n) => opts.map((o) => n + o));
  }
  const raw = s.slice(0, -3);
  let reg = raw.replace(/\d/g, (c) => D2L[c] || "");
  if (reg.length > 2) reg = reg.slice(-2);
  if (!REGION[reg] && REGION_FIX[reg]) reg = REGION_FIX[reg];
  if (reg !== raw || !REGION[reg]) clean = false;
  return { region: REGION[reg] ? reg : "", nums, clean };
}
function tryCode(pre, suf, out, hyphen = false) {
  pre = pre.replace(/[^A-Z0-9]/g, ""); suf = suf.replace(/[^A-Z0-9]/g, "");
  if (pre.length < 2 || pre.length > 5) return;
  const sx = parseSuffix(suf); if (!sx) return;
  const found = [];
  for (const pv of prefixVariants(pre, hyphen && /^[A-Z]{2}\d{3}$/.test(suf) && !!REGION[suf.slice(0, 2)])) for (const n of sx.nums) {
    const key = pv + "-" + n;
    if (DATA.prints[key]) found.push({ key, code: `${pv}-${sx.region}${n}`, region: sx.region });
  }
  // Several real codes fit the same blurry read: flag them so a single read never decides.
  // "exact": read as printed, no character had to be corrected, so one read is enough.
  for (const f of found) if (!out.some((o) => o.key === f.key))
    out.push({ ...f, unsure: found.length > 1, exact: found.length === 1 && sx.clean && f.key.startsWith(pre + "-") });
}
/** All real set codes found in a block of OCR text, best first. */
function matchAll(text) {
  if (!DATA) return [];
  const out = [];
  const lines = text.toUpperCase().replace(/[—–_~=]/g, "-").split(/\n+/);
  for (const line of lines) {
    // the copyright line ("©2020 Studio Dice/SHUEISHA, TV TOKYO, KONAMI"): "2020 STUDI" would read as 2020-001
    if (/STUD|DICE|SHUE|EISHA|TOKYO|KONAM|©/.test(line)) continue;
    const toks = line.replace(/[^A-Z0-9\- ]/g, " ").split(/\s+/).filter(Boolean);
    for (let i = 0; i < toks.length; i++) {
      const variants = [toks[i]];
      if (toks[i + 1]) variants.push(toks[i] + toks[i + 1]);
      for (const s of variants) {
        const j = s.indexOf("-");
        if (j > 0) { tryCode(s.slice(0, j), s.slice(j + 1).replace(/-/g, ""), out, true); continue; }
        // 5 digits in a row with no hyphen: the card's passcode (bottom left, "27204311"), never a set code
        if (s.length >= 7 && s.length <= 11 && !/^\d{5}/.test(s)) for (let k = 2; k <= 5; k++) tryCode(s.slice(0, k), s.slice(k), out);
      }
    }
  }
  return out;
}

async function recognize(c, b) {
  const { rec, keys } = await getEngine();
  const H = 48, W = Math.min(960, Math.max(48, Math.round(b.w * H / b.h)));
  const t = document.createElement("canvas"); t.width = W; t.height = H;
  const g = t.getContext("2d", { willReadFrequently: true }); g.imageSmoothingQuality = "high";
  g.drawImage(c, b.x, b.y, b.w, b.h, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data, n = W * H, f = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) f[k * n + i] = d[i * 4 + k] / 127.5 - 1;
  const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor("float32", f, [1, 3, H, W]) });
  const o = out[rec.outputNames[0]], [, T, C] = o.dims;
  let s = "", prev = 0;
  for (let i = 0; i < T; i++) {
    let bi = 0, bv = -1; for (let k = 0; k < C; k++) { const v = o.data[i * C + k]; if (v > bv) { bv = v; bi = k; } }
    if (bi !== 0 && bi !== prev) s += keys[bi - 1] ?? "";
    prev = bi;
  }
  return s;
}

function grayStretch(c) {
  const g = c.getContext("2d", { willReadFrequently: true }), im = g.getImageData(0, 0, c.width, c.height), d = im.data;
  const n = d.length / 4, L = new Uint8Array(n), hist = new Uint32Array(256);
  for (let i = 0, j = 0; j < n; i += 4, j++) { L[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8; hist[L[j]]++; }
  let lo = 0, hi = 255, acc = 0; const cut = n * 0.01;
  while (lo < 255 && (acc += hist[lo]) < cut) lo++;
  acc = 0; while (hi > 0 && (acc += hist[hi]) < cut) hi--;
  const span = Math.max(1, hi - lo);
  for (let i = 0, j = 0; j < n; i += 4, j++) { const t = Math.max(0, Math.min(255, ((L[j] - lo) * 255) / span)); d[i] = d[i + 1] = d[i + 2] = t; }
  g.putImageData(im, 0, 0);
  return c;
}

export { recognize, grayStretch, matchAll };
export function configure(data, engine) { DATA = data; PREFIXES = new Set(Object.keys(DATA.prints).map(key => key.split('-')[0])); getEngine = engine; }
let getEngine;

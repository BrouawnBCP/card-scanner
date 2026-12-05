/* Card Scanner — reconnaissance du code de set sur le téléphone (PaddleOCR + ONNX Runtime), sans serveur. */
const APP_VERSION = "69";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const REGION = { FR: "French", F: "French", EN: "English", E: "English", DE: "German", G: "German", D: "German", IT: "Italian", I: "Italian", SP: "Spanish", S: "Spanish", ES: "Spanish", PT: "Portuguese", P: "Portuguese" };
const LANGS = ["French", "English", "German", "Italian", "Spanish", "Portuguese"];
const LANG_SHORT = { French: "FR", English: "EN", German: "DE", Italian: "IT", Spanish: "ES", Portuguese: "PT" };
const COND = ["MT", "NM", "EX", "GD", "LP", "PL", "PO"];
const eur = (n) => n == null ? "" : n.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });

/* ================= persistence ================= */
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
};
const settings = Object.assign({ cond: "NM", lang: "French", edition: "newest", comment: "", priceTrend: false, sound: true, debug: false, torch: false, gem: 5 }, store.get("cs-settings", {}));

/* ----- sessions: one list per scanning session ----- */
function newSession(itemsIn = []) {
  const d = new Date();
  return { id: uid(), createdAt: Date.now(), updatedAt: Date.now(), items: itemsIn,
    name: `${d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" })} · ${d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` };
}
// Sessions live in IndexedDB (room for many thousands of cards; localStorage holds about 5 MB).
// Older versions kept them in localStorage: they are read once from there, then moved.
const idb = {
  db: null,
  open() {
    return (this.db ||= new Promise((res, rej) => {
      const r = indexedDB.open("card-scanner", 2);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("photos")) db.createObjectStore("photos", { keyPath: "id" }); // card photos (v29)
      };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
  },
  async get(k) { const db = await this.open(); return new Promise((res, rej) => { const q = db.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); },
  async set(k, v) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); },
  async photos() { const db = await this.open(); return new Promise((res, rej) => { const q = db.transaction("photos").objectStore("photos").getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => rej(q.error); }); },
  async putPhoto(p) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction("photos", "readwrite"); tx.objectStore("photos").put(p); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); },
  async delPhoto(id) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction("photos", "readwrite"); tx.objectStore("photos").delete(id); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); },
};
let sessions = store.get("cs-sessions", null);
if (!Array.isArray(sessions) || !sessions.length) sessions = [newSession(store.get("cs-items", []))]; // migrate the single list of v1–v4
let current = sessions.find((s) => s.id === store.get("cs-current", "")) || sessions[0];
let items = current.items;
let dataReady = false; // true once the sessions saved in IndexedDB are loaded
async function loadSessions() {
  try {
    const saved = await idb.get("sessions");
    if (Array.isArray(saved) && saved.length) {
      sessions = saved;
      for (const s of sessions) fixItems(s.items);
      current = sessions.find((s) => s.id === store.get("cs-current", "")) || sessions[0];
      items = current.items;
    } else {
      await idb.set("sessions", sessions); // first run of this version: move the localStorage copy
    }
    try { localStorage.removeItem("cs-sessions"); localStorage.removeItem("cs-items"); } catch {}
  } catch (e) { console.warn("IndexedDB unavailable, staying on localStorage", e); idbBroken = true; }
  dataReady = true;
  for (const g of Object.keys(GAMES)) if (GAMES[g].lazy && sessions.some((s) => s.items.some((it) => it.game === g))) ensureGame(g);
  renderList(); renderSessionBar(); renderLast(); if (view === "home") renderHome();
  scheduleSync(300);
}
let idbBroken = false, persistT = null;
function saveItems() {
  current.items = items; current.updatedAt = Date.now();
  persist();
  // the list is only redrawn when it is on screen (a big "Ma collection" is slow to build)
  if (!$("view-list").hidden) renderList(); else updateTabCount();
  renderSessionBar();
  scheduleSync();
}
/** Save a session that may not be the current one (product page, photos). */
function saveSession(s) {
  if (s === current) { saveItems(); return; }
  s.updatedAt = Date.now(); persist(); renderSessionBar(); scheduleSync();
}
function updateTabCount() { const n = items.reduce((t, x) => t + x.qty, 0); $("tabCount").textContent = n; $("tabCount").classList.toggle("zero", !n); }
function persist() {
  store.set("cs-current", current.id);
  if (idbBroken) { if (!store.set("cs-sessions", sessions)) toast("Impossible d'enregistrer sur ce téléphone. Exporte ta liste."); return; }
  clearTimeout(persistT);
  persistT = setTimeout(() => idb.set("sessions", sessions).catch((e) => { console.warn(e); toast("Impossible d'enregistrer sur ce téléphone. Exporte ta liste."); }), 250);
}
// write immediately when the app is hidden or closed
document.addEventListener("visibilitychange", () => { if (document.hidden && persistT && !idbBroken) { clearTimeout(persistT); persistT = null; idb.set("sessions", sessions).catch(() => {}); } });
function switchSession(s) { current = s; items = s.items; lastAdded = null; saveItems(); renderLast(); }
function startNewSession() {
  if (!items.length) { toast("Cette session est encore vide : continue de scanner dedans."); return; }
  const s = newSession(); sessions.unshift(s); switchSession(s);
  toast("Nouvelle session commencée"); bump($("sessionBar"));
}
navigator.storage?.persist?.().catch(() => {});

/* ================= card data ================= */
/** Spelling fixes for rarity names from the card database ("PLatinum Secret Rare" → "Platinum Secret Rare"). */
const fixRar = (r) => (typeof r === "string" ? r.replace(/\bPLatinum\b/g, "Platinum") : r);
function fixItems(list) { for (const it of list || []) { it.rarity = fixRar(it.rarity); for (const c of it.cands || []) c.rarity = fixRar(c.rarity); } }
let DATA = null, PREFIXES = null;
/* Other card games: each has its own database (data/<file>). Their items carry game: "rb" / "op". */
const GAMES = {
  ygo: { name: "Yu-Gi-Oh", cm: "YuGiOh" },
  rb: { name: "Riftbound", cm: "Riftbound", file: "riftbound.json", lang: "English", img: (u) => `${u}?w=160&fm=webp&accountingTag=RB` },
  op: { name: "One Piece", cm: "OnePiece", file: "onepiece.json", img: (u) => u },
  // Pokémon: big database (4 MB), loaded only when the game is used
  pk: { name: "Pokémon", cm: "Pokemon", file: "pokemon.json", lazy: true, img: (u) => `${u}/low.jpg` },
};
const GAME_NAME = Object.fromEntries(Object.entries(GAMES).map(([k, v]) => [k, v.name]));
const EXTRA = {}; // game -> loaded database
let game = GAMES[settings.game] ? settings.game : "ygo";
const gameOf = (it) => (GAMES[it?.game] && it.game !== "ygo" ? it.game : "ygo");
const dataFor = (g) => (g === "ygo" ? DATA : EXTRA[g] || null);
let RB = null; // Riftbound database (kept as a name: its matcher uses it)
const loading = {};
/** Load a game's database once (lazy games: when first chosen, or when a list holds its cards). */
function ensureGame(g) { if (GAMES[g]?.file && !EXTRA[g] && !loading[g]) loading[g] = loadGame(g); return loading[g]; }
async function loadGame(g) {
  try {
    EXTRA[g] = await (await fetch("data/" + GAMES[g].file)).json();
    if (g === "rb") RB = EXTRA.rb;
    renderList(); renderLast();
  } catch (e) { console.warn(GAMES[g].name + " data unavailable", e); }
}
async function loadData() {
  for (const g of Object.keys(GAMES)) if (GAMES[g].file && (!GAMES[g].lazy || game === g)) ensureGame(g);
  try {
    const r = await fetch("data/cards.json");
    DATA = await r.json();
    for (const l of Object.values(DATA.prints)) for (const e of l) e[2] = fixRar(e[2]);
    PREFIXES = new Set(Object.keys(DATA.prints).map((k) => k.slice(0, k.indexOf("-"))));
    $("dataInfo").textContent = `Version ${APP_VERSION} · Base : ${DATA.cards.length.toLocaleString("fr-FR")} cartes · cotes Cardmarket du ${new Date(DATA.v).toLocaleDateString("fr-FR")}`;
    renderList();
  } catch {
    setStatus("La base de cartes n'a pas pu être chargée. Vérifie ta connexion puis relance l'appli.");
  }
}
/* ----- sealed products (displays, coffrets, boosters…), Pokémon and One Piece: added by a search (data/sealed_<game>.json) -----
   Item: {sealed: type, key: "S"+idProduct, cm: idProduct, rarity: "Scellé", set: expansion, code: set code (One Piece), logo} */
const SEALED_GAMES = ["pk", "op"];
const SEALED = {}, sealedLoading = {};
// type → [French label, short badge, search words]
const SEALED_TYPES = {
  display: ["Display", "DISP", "display booster box boite"], etb: ["Coffret Dresseur d'Élite", "ETB", "etb coffret dresseur elite trainer box"],
  bundle: ["Bundle", "BNDL", "bundle"], case: ["Carton", "CART", "carton case"], upc: ["Coffret Ultra-Premium", "UPC", "upc coffret ultra premium collection"],
  bnb: ["Kit d'Avant-Première", "AVP", "avant premiere build battle"], tin: ["Pokébox", "TIN", "tin pokebox boite metal"],
  blister: ["Blister", "BLIS", "blister tripack"], deck: ["Deck", "DECK", "deck starter structure"], booster: ["Booster", "BOOS", "booster pack"],
  box: ["Coffret", "COFF", "coffret collection box"], other: ["Produit", "—", ""],
};
const isSealed = (it) => !!it?.sealed;
const sealedFold = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, " ").trim();
function ensureSealed(g) {
  if (!SEALED_GAMES.includes(g)) return null;
  if (!SEALED[g] && !sealedLoading[g]) sealedLoading[g] = (async () => {
    try {
      const D = await (await fetch(`data/sealed_${g}.json`)).json();
      D.index = D.items.map((r) => { const x = D.exps[r[4]]; return " " + sealedFold([r[1], r[2], SEALED_TYPES[r[3]]?.[2], x?.[0], x?.[1], g === "op" && x ? x[2] + " " + x[2].replace("-", "") : ""].join(" ")) + " "; });
      SEALED[g] = D; renderList(); renderLast();
      if ($("sealedQuery").value) suggestSealed($("sealedQuery").value);
    } catch (e) { console.warn("sealed data unavailable", e); sealedLoading[g] = null; }
  })();
  return sealedLoading[g];
}
/** Products whose names hold every word typed (French or English), main products (displays, ETB…) first. */
function searchSealed(g, q) {
  const D = SEALED[g], words = sealedFold(q).split(" ").filter(Boolean); if (!D || !words.length) return [];
  const rank = { display: 0, etb: 0, upc: 1, bundle: 1, box: 2, tin: 2, bnb: 2, deck: 2, booster: 3, blister: 3, case: 4, other: 5 };
  const hits = [];
  for (let i = 0; i < D.items.length && hits.length < 400; i++) {
    const t = D.index[i];
    if (words.every((w) => t.includes(" " + w) || (w.length > 2 && t.includes(w)))) hits.push(i);
  }
  // items are stored newest first: keep that order of expansions inside each rank, the plain product (shortest name) first
  const first = new Map(); for (const i of hits) { const x = D.items[i][4]; if (!first.has(x)) first.set(x, i); }
  const key = (i) => [rank[D.items[i][3]], D.items[i][4] < 0 ? i : first.get(D.items[i][4]), D.items[i][1].length, i];
  return hits.sort((a, b) => { const p = key(a), q = key(b); for (let k = 0; k < 4; k++) if (p[k] !== q[k]) return p[k] - q[k]; return 0; }).slice(0, 30);
}
const sealedLogo = (it) => {
  if (it.logo) return `<img class="logo" src="https://assets.tcgdex.net/${it.lang === "French" ? "fr" : "en"}/${esc(it.logo)}/logo.webp" data-alt="https://assets.tcgdex.net/en/${esc(it.logo)}/logo.webp" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="if(this.dataset.alt&&this.src!==this.dataset.alt){this.src=this.dataset.alt;this.dataset.alt=''}else this.remove()">`;
  return it.code ? `<span class="set-code">${esc(it.code)}</span>` : "";
};
const sealedBadge = (it) => `<span class="rar r-sealed" title="${esc(SEALED_TYPES[it.sealed]?.[0] || "Scellé")}">${esc(SEALED_TYPES[it.sealed]?.[1] || "—")}</span>`;
function makeSealed(g, i) {
  const D = SEALED[g], [id, en, fr, type, xi] = D.items[i], x = D.exps[xi];
  return {
    id: uid(), createdAt: Date.now(), game: g, sealed: type, key: "S" + id, cm: id, code: g === "op" && x ? x[2] : "", prefix: "", cn: "",
    nameEN: en, nameFR: fr || en, set: x ? x[1] || x[0] : SEALED_TYPES[type]?.[0] || "", logo: g === "pk" && x ? x[2] : "",
    rarity: "Scellé", lang: settings.lang, firstEd: false, condition: settings.cond, comment: settings.comment, qty: 1, price: "", cands: [],
  };
}
function suggestSealed(q, g = game, box = $("sealedSuggest")) {
  const D = SEALED[g];
  if (!q.trim()) { box.hidden = true; box.innerHTML = ""; return; }
  if (!D) { ensureSealed(g)?.then(() => box.isConnected && suggestSealed(q, g, box)); box.innerHTML = `<p class="muted small sug-empty">Chargement des produits…</p>`; box.hidden = false; return; }
  const hits = searchSealed(g, q);
  box.innerHTML = hits.length ? hits.map((i) => {
    const it = makeSealed(g, i), p = cmPrice(it.cm);
    return `<button type="button" class="sug" data-sealed="${i}" data-sg="${g}"><span class="thumb sm sealed-th">${sealedLogo(it)}</span>
      <span class="row-text"><span class="name">${esc(it.nameFR)}</span><span class="meta">${esc(SEALED_TYPES[it.sealed]?.[0] || "")}${it.nameFR !== it.nameEN ? " · " + esc(it.nameEN) : ""}</span></span>
      <span class="muted small">${p ? esc(pricePlain(p)) : ""}</span></button>`;
  }).join("") : `<p class="muted small sug-empty">Aucun produit trouvé pour « ${esc(q)} ».</p>`;
  box.hidden = false;
}

/** Cardmarket price guide row of a product: [trend, low ("De"), avg7, avg1] (avg1 missing in data built before v50). */
const priceRow = (i) => DATA?.prices[i] ?? Object.values(EXTRA).reduce((v, D) => v ?? D?.prices[i], undefined) ?? Object.values(SEALED).reduce((v, D) => v ?? D?.prices[i], undefined);
/** Price shown for a card: Cardmarket's 1-day average; the trend when no sale was recorded that day. */
const shownPrice = (row) => (row ? row[3] ?? row[0] : null);
function cmPrice(cm) {
  if (!DATA || !cm) return null;
  const ids = Array.isArray(cm) ? cm : [cm];
  const t = ids.map((i) => shownPrice(priceRow(i))).filter((x) => x != null);
  if (!t.length) return null;
  return { lo: Math.min(...t), hi: Math.max(...t) };
}
/** "De" on Cardmarket: the lowest price on offer, all languages. */
function cmLow(cm) {
  if (!DATA || !cm) return null;
  const t = (Array.isArray(cm) ? cm : [cm]).map((i) => priceRow(i)?.[1]).filter((x) => x != null && x > 0);
  return t.length ? Math.min(...t) : null;
}
const priceText = (p) => !p ? "" : p.lo === p.hi ? eur(p.lo) : `${eur(p.lo)} – ${eur(p.hi)}`;
function candidatesFor(key, g = "ygo") {
  const D = dataFor(g), seen = new Set(), out = [];
  for (const e of D?.prints[key] || []) {
    const id = e[0] + "|" + e[2];
    if (seen.has(id)) continue; seen.add(id);
    out.push({ card: e[0], set: D.sets[e[1]], rarity: e[2], cm: e[3] || 0 });
  }
  return out;
}
function applyCandidate(it, c) {
  const D = dataFor(gameOf(it));
  it.card = c.card; it.nameEN = D.cards[c.card][0]; it.nameFR = D.cards[c.card][1] || it.nameEN;
  it.set = c.set; it.rarity = c.rarity; it.cm = c.cm;
}
/* Several Cardmarket product pages for the same code AND rarity (data row [.., [ids], n, [V numbers]]): the
   original print and its 25th anniversary reprint (PSV-088 Common), or alternate artworks (26LP-011 Ultra Rare
   V.1 / V.2). Only these cards ask "Quelle version ?". */
function versionRow(it) {
  if (!it.rarity || isSealed(it)) return null;
  const row = (dataFor(gameOf(it))?.prints?.[it.key] || []).find((r) => r[0] === it.card && r[2] === it.rarity);
  return row && Array.isArray(row[3]) && row[3].length > 1 && Array.isArray(row[5]) ? row : null;
}
/** Two pages far apart in Cardmarket ids: an old print and a much later reprint; otherwise "Version n". */
function versionLabels(row) {
  const ids = row[3], lo = Math.min(...ids), hi = Math.max(...ids);
  if (ids.length === 2 && hi - lo > 150000) return ids.map((i) => (i === lo ? "Originale" : "Réédition"));
  return row[5].map((v, i) => (v ? `Version ${v}` : `Version ${i + 1}`));
}
/** Version still to choose (the export then uses the default edition setting). */
const versionTodo = (it) => !(typeof it.cm === "number" && it.cm) && !!versionRow(it);
function versionChips(it) {
  const row = versionRow(it); if (!row) return "";
  const labels = versionLabels(row);
  return `${versionTodo(it) ? `<span class="ask">Quelle version ?</span>` : ""}<div class="chips">${row[3].map((id, i) => {
    const p = cmPrice(id);
    return `<button class="chip ${it.cm === id ? "on" : ""}" data-ver="${id}">${esc(labels[i])}${p ? ` · ${esc(pricePlain(p))}` : ""}</button>`;
  }).join("")}</div>`;
}
let scanFoil = false; // Riftbound scan button "Foil": off by default, on = scanned cards count as Foil
/** Build an item from a matched code {key, code, region}. */
function makeItem(m, extra = {}) {
  const g = GAMES[m.game] ? m.game : "ygo";
  let cands = candidatesFor(m.key, g);
  if (m.cards) { const f = cands.filter((c) => m.cards.includes(c.card)); if (f.length) cands = f; }
  const it = {
    id: uid(), createdAt: Date.now(), key: m.key, code: m.code, prefix: m.key.split("-")[0], cn: m.key.split("-")[1],
    // Riftbound cards are printed in English unless the code line says otherwise
    lang: REGION[m.region] || GAMES[g].lang || settings.lang, firstEd: false, condition: settings.cond, comment: settings.comment,
    qty: 1, price: "", cands, ...(g !== "ygo" ? { game: g } : {}), ...(g === "rb" && scanFoil ? { foil: true } : {}), ...extra,
  };
  applyCandidate(it, cands[0]);
  if (cands.length > 1) { it.rarity = ""; it.cm = [...new Set(cands.flatMap((c) => Array.isArray(c.cm) ? c.cm : c.cm ? [c.cm] : []))]; }
  return it;
}

/* ================= code matching (OCR text -> real set code) ================= */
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
  const found = [];
  // "Legendary Decks" numbers start with a letter: L26D-ENX21, LAVD-ENL22 (key "L26D-X21")
  const lm = /^([A-Z]{1,2})([A-Z]\d{2,3})$/.exec(suf);
  if (lm && REGION[lm[1]]) for (const pv of prefixVariants(pre)) {
    const key = pv + "-" + lm[2];
    if (DATA.prints[key]) found.push({ key, code: `${pv}-${lm[1]}${lm[2]}`, region: lm[1] });
  }
  const sx = found.length ? null : parseSuffix(suf);
  if (!sx && !found.length) return;
  if (sx) for (const pv of prefixVariants(pre, hyphen && /^[A-Z]{2}\d{3}$/.test(suf) && !!REGION[suf.slice(0, 2)])) for (const n of sx.nums) {
    const key = pv + "-" + n;
    if (DATA.prints[key]) found.push({ key, code: `${pv}-${sx.region}${n}`, region: sx.region });
  }
  // Several real codes fit the same blurry read: flag them so a single read never decides.
  // "exact": read as printed, no character had to be corrected, so one read is enough.
  for (const f of found) if (!out.some((o) => o.key === f.key))
    out.push({ ...f, unsure: found.length > 1, exact: found.length === 1 && (sx ? sx.clean : true) && f.key.startsWith(pre + "-") });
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
/* ----- Riftbound: "VEN · 136a/166 · EN" printed at the bottom left ----- */
const RB_L2D = { O: "0", Q: "0", D: "0", U: "0", I: "1", L: "1", J: "1", T: "7", Z: "2", S: "5", B: "8", G: "6" };
const RB_D2L = { 0: "O", 1: "I", 5: "S", 8: "B", 2: "Z", 6: "G", 7: "T" };
/** Set codes the read could be (an exact read first, then one character mistaken for a look-alike). */
function rbSets(raw) {
  const sets = Object.keys(RB.totals);
  if (sets.includes(raw)) return [raw];
  const near = (a, b) => [...a].every((ch, i) => ch === b[i] || RB_L2D[ch] === b[i] || RB_D2L[ch] === b[i] || (RB_L2D[b[i]] && RB_L2D[b[i]] === ch));
  return sets.filter((x) => x.length === raw.length && near(raw, x) && [...raw].filter((ch, i) => ch !== x[i]).length <= 1);
}
function matchRiftbound(text) {
  if (!RB) return [];
  const out = [];
  const s = String(text).toUpperCase().replace(/[·•:;,.|]/g, " ").replace(/\s+/g, " ");
  // SET  NUM/TOTAL  [LANG]   — and SET R01 / T03 (runes, tokens), which have no total
  const re = /([A-Z0-9]{3}) ?-? ?([A-Z]{0,2}[0-9OILSBZG]{1,3}[A-Z*]?) ?\/ ?([0-9OILSBZG]{3})(?: ([A-Z]{2})\b)?|([A-Z0-9]{3}) ?-? ?([RT][0-9OI]{2})\b/g;
  for (const mm of s.matchAll(re)) {
    const rawSet = mm[1] || mm[5], rawNum = mm[2] || mm[6], rawTot = mm[3] || "", lang = mm[4] || "";
    const pre = rawNum.match(/^(SP|[RT])?/)[0], rest = rawNum.slice(pre.length);
    const suf = /[A-Z*]$/.test(rest) && !RB_L2D[rest.slice(-1)] ? rest.slice(-1) : rest.endsWith("*") ? "*" : "";
    const digits = rest.slice(0, rest.length - suf.length);
    const fixed = [...digits].map((ch) => RB_L2D[ch] || ch).join("");
    if (!/^\d+$/.test(fixed)) continue;
    const tot = [...rawTot].map((ch) => RB_L2D[ch] || ch).join("");
    const found = [];
    for (const setc of rbSets(rawSet)) {
      // the number after the slash must be the set's (special cards: their own small total)
      if (tot && pre !== "SP" && Number(tot) !== RB.totals[setc]) continue;
      const num = pre + (pre ? fixed : fixed.padStart(3, "0")) + suf;
      const key = `${setc}-${num}`;
      if (RB.prints[key]) found.push({ key, setc, num });
    }
    const clean = fixed === digits && tot === rawTot;
    for (const f of found) if (!out.some((o) => o.key === f.key)) {
      const region = REGION[lang] ? lang : REGION_FIX[lang] || "";
      out.push({ key: f.key, code: `${f.setc}-${f.num.toLowerCase().replace(/^(sp|r|t)/, (x) => x.toUpperCase())}`, region, game: "rb",
        unsure: found.length > 1, exact: found.length === 1 && clean && f.setc === rawSet && !!(tot || pre) });
    }
  }
  return out;
}
const OP_FIX = { O: "0", Q: "0", D: "0", I: "1", L: "1", Z: "2", S: "5", B: "8", G: "6" };
function matchOnePiece(text) {
  const D = EXTRA.op; if (!D) return [];
  const out = [], s = String(text).toUpperCase().replace(/[—–_~=]/g, "-");
  for (const mm of s.matchAll(/(?:^|[^A-Z0-9])(OP|0P|ST|5T|EB|E8|PRB|P)\s?([0-9OIL]{2})?\s?-\s?([0-9OILZSBG]{3})(?![0-9])/g)) {
    const pre = mm[1].replace(/^0/, "O").replace(/^5/, "S").replace(/^E8$/, "EB") + (mm[2] ? [...mm[2]].map((c) => OP_FIX[c] || c).join("") : ""), num = [...mm[3]].map((c) => OP_FIX[c] || c).join("");
    const key = `${pre}-${num}`;
    if (!D.prints[key] || out.some((o) => o.key === key)) continue;
    // exact: every digit read as a digit (no letter taken for a digit)
    out.push({ key, code: key, region: "", game: "op", unsure: false, exact: /^\d+$/.test((mm[2] || "") + mm[3]) });
  }
  return out;
}
/* ----- Pokémon: "PBL FR 071/084" (2023 onwards) or "21/149" (older cards: the name tells sets apart) ----- */
const foldName = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "");
function matchPokemon(text) {
  const D = EXTRA.pk; if (!D) return [];
  const out = [], s = String(text).toUpperCase().replace(/[|]/g, "/");
  for (const nm of s.matchAll(/(?<![0-9])([0-9OIL]{1,3})\s*\/\s*([0-9OIL]{2,4})/g)) {
    // the set code is the word just before the number ("PBLFR", "PBLN", "30C")
    const mm = [null, (s.slice(0, nm.index).trimEnd().match(/([A-Z0-9]{2,7})$/) || [])[1], nm[1], nm[2]];
    const fix = (x) => x.replace(/[OI]/g, (c) => (c === "O" ? "0" : "1")).replace(/L/g, "1");
    const num = parseInt(fix(mm[2]), 10), totRaw = fix(mm[3]);
    // set code just before the number ("PBLFR", "PBLR", "30C"): try its first 2 to 4 characters
    if (mm[1]) for (let k = 4; k >= 2; k--) {
      const key = `${mm[1].slice(0, k)}-${String(num).padStart(3, "0")}`;
      // a real set code: the number after the slash is that set's size (rejects stray words read before the number)
      const same = [totRaw, totRaw.slice(0, 3), totRaw.slice(0, 2)].some((t) => (D.prints[`${num}/${parseInt(t, 10)}`] || []).some((e) => (D.prints[key] || []).some((x) => x[0] === e[0])));
      if (D.prints[key] && same) { const lang = (mm[1].slice(k).match(/^(FR|EN|DE|IT|ES|PT)/) || [])[1] || ""; out.push({ key, code: `${mm[1].slice(0, k)} ${String(num).padStart(3, "0")}`, region: lang, game: "pk", exact: true, unsure: false }); break; }
    }
    if (out.length) break;
    // "27/1240": OCR may add a character after the set size
    for (const tot of [totRaw, totRaw.slice(0, 3), totRaw.slice(0, 2)]) {
      const key = `${num}/${parseInt(tot, 10)}`;
      if (D.prints[key]) { out.push({ key, code: `${String(num).padStart(tot.length, "0")}/${tot}`, region: "", game: "pk", exact: true, unsure: false, needName: D.prints[key].length > 1 }); break; }
    }
    if (out.length) break;
  }
  return out;
}
/** Several sets share "21/149": keep the ones whose name (French or English) was read on the card. */
function pickByName(key, texts) {
  const D = EXTRA.pk, list = D.prints[key] || [];
  const read = texts.map(foldName).filter((t) => t.length >= 3);
  const score = (e) => { const [en, fr] = D.cards[e[0]]; let best = 0; for (const t of read) for (const n of [foldName(fr), foldName(en)]) if (n && (t.includes(n) || n.includes(t))) best = Math.max(best, Math.min(n.length, t.length)); return best; };
  const sc = list.map(score), top = Math.max(0, ...sc);
  return top ? list.filter((e, i) => sc[i] === top).map((e) => e[0]) : null;
}
function matchManual(raw) {
  if (game === "pk") return matchPokemon(String(raw).toUpperCase().replace(/^([A-Z0-9]{2,4})[- ]+(\d{1,3})$/, (x, a, n) => `${a} ${n}/999`))[0] || matchPokemon(String(raw))[0] || null;
  if (game === "op") return matchOnePiece(String(raw))[0] || null;
  if (game === "rb") return matchRiftbound(String(raw).toUpperCase().replace(/^([A-Z]{3})-/, "$1 ").replace(/\s+/g, " ").replace(/^([A-Z]{3} [A-Z]{0,2}\d+[A-Z*]?)$/, (x) => { const [setc] = x.split(" "); return `${x}/${RB?.totals[setc] || ""}`; }))[0] || null;
  const s = String(raw).toUpperCase().replace(/\s+/g, "");
  const m = s.match(/^([A-Z0-9]{2,5})-([A-Z]{0,2})(\d{1,3})$/);
  if (m) {
    const key = m[1] + "-" + m[3].padStart(3, "0");
    if (DATA.prints[key]) return { key, code: `${m[1]}-${m[2]}${m[3].padStart(3, "0")}`, region: REGION[m[2]] ? m[2] : "" };
  }
  return matchAll(s)[0] || null;
}

/* ================= OCR (PaddleOCR via ONNX Runtime, on the phone) ================= */
let engineP = null, ownEngineP = null, keysP = null;
const loadKeys = () => keysP ??= fetch("vendor/paddle/keys.txt").then((r) => r.text()).then((t) => {
  const keys = t.split(/\r?\n/); if (keys.at(-1) === "") keys.pop(); keys.push(" "); return keys;
}).catch((e) => { keysP = null; throw e; });
/* The code reader's models. With the WebGPU artwork engine running, they run inside it (text finder on the
   graphics chip: iPhone 115 → 76 ms; lines on the processor) and the app's own ONNX Runtime is not loaded at all;
   otherwise (other games, no WebGPU) or after any error there: the app's own engine (ownEngine). Same interface
   either way: { det, rec, keys }, det/rec answering run(feeds) like ONNX Runtime sessions. */
function getEngine() {
  if (!engineP) {
    engineP = (async () => {
      if (ocrGate) await ocrGate; // the WebGPU engine starts first (see ocrGate)
      if (visualScanner?.engine !== "gpu" || !visualScanner.ocr) return ownEngine();
      const viaGpu = (model) => ({
        inputNames: ["x"], outputNames: ["y"],
        async run(feeds) {
          const t = feeds.x;
          if (visualScanner?.engine === "gpu") {
            try { return { y: await visualScanner.ocr(model, new Float32Array(t.data), t.dims) }; }
            catch (e) { console.warn("Lecteur de code sur WebGPU indisponible, moteur habituel", e); }
          }
          const own = (await ownEngine())[model];
          const out = await own.run({ [own.inputNames[0]]: new ort.Tensor("float32", t.data, t.dims) });
          return { y: out[own.outputNames[0]] };
        },
      });
      return { det: viaGpu("det"), rec: viaGpu("rec"), keys: await loadKeys() };
    })().catch((e) => { engineP = null; throw e; });
  }
  return engineP;
}
/** The app's own ONNX Runtime (vendor/ort) running the code reader on the processor. */
function ownEngine() {
  if (!ownEngineP) {
    ownEngineP = (async () => {
      ort.env.wasm.wasmPaths = new URL("vendor/ort/", location.href).href;
      ort.env.wasm.numThreads = 1;
      // run the neural networks in a background worker: inference used to freeze the page (buttons, menus)
      ort.env.wasm.proxy = true;
      const opt = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
      const load = () => Promise.all([
        ort.InferenceSession.create("vendor/paddle/det.onnx", opt),
        ort.InferenceSession.create("vendor/paddle/rec.onnx", opt),
        loadKeys(),
      ]);
      let det, rec, keys;
      try { [det, rec, keys] = await load(); }
      catch (e) { console.warn("worker OCR indisponible, retour au thread principal", e); ort.env.wasm.proxy = false; [det, rec, keys] = await load(); }
      return { det, rec, keys };
    })().catch((e) => { ownEngineP = null; throw e; });
  }
  return ownEngineP;
}
/** Copy a region of an image/video into a canvas, scaled so its longest side is at most `max`. */
function grab(src, x, y, w, h, max = 960) {
  const s = Math.min(1, max / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
  const g = c.getContext("2d", { willReadFrequently: true }); g.imageSmoothingQuality = "high";
  g.drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
  return c;
}
/** Text detection (DBNet): boxes of text in canvas `c`, in its pixel coordinates. */
async function detectText(c, maxSide = 0) {
  const { det } = await getEngine();
  // finding text lines works on a smaller copy (much faster); the letters are then read on the full picture
  const ds = maxSide ? Math.min(1, maxSide / Math.max(c.width, c.height)) : 1;
  const W = Math.max(32, Math.round((c.width * ds) / 32) * 32), H = Math.max(32, Math.round((c.height * ds) / 32) * 32);
  const t = document.createElement("canvas"); t.width = W; t.height = H;
  const g = t.getContext("2d", { willReadFrequently: true }); g.drawImage(c, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data, n = W * H, f = new Float32Array(3 * n);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) f[k * n + i] = (d[i * 4 + k] / 255 - mean[k]) / std[k];
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor("float32", f, [1, 3, H, W]) });
  const p = out[det.outputNames[0]].data;
  // connected components of the probability map
  const seen = new Uint8Array(n), boxes = [], stack = [];
  for (let i = 0; i < n; i++) {
    if (seen[i] || p[i] < 0.3) continue;
    let x0 = W, y0 = H, x1 = 0, y1 = 0, cnt = 0, sum = 0;
    stack.push(i); seen[i] = 1;
    while (stack.length) {
      const j = stack.pop(), x = j % W, y = (j / W) | 0;
      cnt++; sum += p[j]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const k of [j - 1, j + 1, j - W, j + W]) {
        if (k < 0 || k >= n || seen[k] || p[k] < 0.3) continue;
        if ((k === j - 1 && x === 0) || (k === j + 1 && x === W - 1)) continue;
        seen[k] = 1; stack.push(k);
      }
    }
    if (cnt < 12 || sum / cnt < 0.5) continue;
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1, off = (bw * bh * 1.5) / (2 * (bw + bh)); // DB "unclip"
    const sx = c.width / W, sy = c.height / H;
    const bx = Math.max(0, x0 - off) * sx, by = Math.max(0, y0 - off) * sy;
    boxes.push({ x: bx, y: by, w: Math.min(c.width, (x1 + off + 1) * sx) - bx, h: Math.min(c.height, (y1 + off + 1) * sy) - by });
  }
  return boxes;
}
/** Text recognition (CRNN + CTC) of one box of canvas `c`. */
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
/** All set codes found in canvas `c` (detection + recognition of every likely line). */
async function readCodes(c, { textH = 0, maxLines = 8, prefer = null, match = matchAll, detMax = 0 } = {}) {
  const raw = (await detectText(c, detMax)).filter((b) => b.w > b.h * 2);
  // detected boxes are padded ("unclip"): about 2.5× the height of the letters
  let boxes = textH ? raw.filter((b) => b.h > textH * 0.6 && b.h < textH * 4.5) : raw;
  if (prefer) boxes.sort((a, b) => prefer(a) - prefer(b));
  // reading a line costs time in proportion to its length: the set code is always a short line, so the long
  // lines (effect text, w > 16 × h) are read last, only if nothing else matched
  boxes = [...boxes.filter((b) => b.w <= b.h * 16), ...boxes.filter((b) => b.w > b.h * 16)];
  const lines = [];
  for (const b of boxes.slice(0, maxLines)) {
    const text = await recognize(c, b);
    const matches = match(text.toUpperCase());
    lines.push({ box: b, text, matches });
    if (matches.some((m) => !m.unsure) && prefer) break;
  }
  return { boxes, raw, lines, matches: lines.flatMap((l) => l.matches) };
}

/* ================= camera scanning ================= */
const video = $("video");
let cam = video; // a recorded frame (canvas) while replaying a diagnostic recording
let stream = null, scanning = false, wantScan = false, audioCtx = null, wakeLock = null;
let reads = [], last = null /* {sig} */, changed = true, changedHits = 0;

function guideInVideo() {
  if (replaying) return replaying.r;
  const st = $("stage").getBoundingClientRect(), gr = $("guide").getBoundingClientRect();
  const vw = cam.videoWidth, vh = cam.videoHeight;
  const s = Math.max(st.width / vw, st.height / vh);
  const ox = (st.width - vw * s) / 2, oy = (st.height - vh * s) / 2;
  return { x: (gr.left - st.left - ox) / s, y: (gr.top - st.top - oy) / s, w: gr.width / s, h: gr.height / s };
}
const sigCanvas = document.createElement("canvas"); sigCanvas.width = 24; sigCanvas.height = 35;
function signature(r) {
  const g = sigCanvas.getContext("2d", { willReadFrequently: true });
  g.drawImage(cam, r.x, r.y, r.w, r.h, 0, 0, 24, 35);
  const d = g.getImageData(0, 0, 24, 35).data, out = new Uint8Array(24 * 35);
  for (let i = 0, j = 0; i < d.length; i += 4, j++) out[j] = (d[i] + d[i + 1] + d[i + 2]) / 3;
  return out;
}
const sigDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

// iOS home-screen apps often fail to hand the camera back once it has been released. So leaving the
// Scanner only pauses reading and keeps the camera open for a while; it is released after 2 minutes
// away, when the app goes to the background, or when the person presses Pause.
const KEEP_CAMERA_MS = 120000;
let starting = false, loopToken = 0, releaseTimer = null;
const liveTrack = () => { const t = stream?.getVideoTracks()[0]; return t && t.readyState === "live" ? t : null; };
function resetVideo() {
  try { video.pause(); } catch {}
  video.srcObject = null; video.removeAttribute("src");
  try { video.load(); } catch {}
}
async function waitForFrames(ms = 4000) {
  const t0 = Date.now();
  while (!cam.videoWidth && Date.now() - t0 < ms) await sleep(100);
  if (!cam.videoWidth) throw Object.assign(new Error("no frames"), { name: "NoFrames" });
}
async function startCamera() {
  if (!DATA) { toast("La base de cartes charge encore…"); return; }
  if (starting) return;
  starting = true;
  warmVisualScanner();
  clearTimeout(releaseTimer);
  try {
    if (!audioCtx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) audioCtx = new AC(); }
    audioCtx?.resume?.();
    if (liveTrack()) {
      // camera still open (we only left the Scanner for a moment): just resume
      if (video.srcObject !== stream) video.srcObject = stream;
      await video.play().catch(() => {});
      await waitForFrames(1500).catch(async () => { await openCamera(); });
    } else {
      await openCamera();
    }
  } catch (e) {
    console.warn(e);
    stopCamera(false);
    setStatus(e && e.name === "NotAllowedError"
      ? "Accès à la caméra refusé. Autorise-le dans Réglages › Safari › Caméra, puis touche ici."
      : "La caméra ne répond pas. Touche ici pour réessayer.");
    starting = false; return;
  }
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  $("torchBtn").disabled = false;
  if (settings.torch && !torchOn) setTorch(true, true);
  try {
    setStatus("Chargement du moteur de lecture (une seule fois)…");
    await getEngine();
  } catch (e) {
    console.warn(e); stopCamera(false); starting = false;
    setStatus("Le moteur de lecture n'a pas pu démarrer. Vérifie ta connexion puis réessaie."); return;
  }
  starting = false;
  if (view && view !== "scan") { pauseScan(); return; } // the person left while the camera was starting
  wantScan = true;
  scanning = true; reads = []; changed = true;
  setShutter(true);
  setStatus("Place une carte dans le cadre");
  loop();
}
async function openCamera() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null; resetVideo();
  // Yu-Gi-Oh (artwork scanner): 1080p reads as many codes as 4K (replay of 3 recorded phone sessions: 40 reads,
  // the same 20 codes) with 4 times fewer pixels to copy (less heat). Other games read everything by OCR: 4K.
  // 30 frames/s for a smooth preview (15 looked jerky); the reading itself slows down when nothing is in view.
  const hd = visualOn() ? { width: { ideal: 1920 }, height: { ideal: 1080 } } : { width: { ideal: 3840 }, height: { ideal: 2160 } };
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, frameRate: { ideal: 30, max: 30 }, ...hd } });
  torchOn = false;
  stream.getVideoTracks()[0]?.addEventListener("ended", () => { if (scanning) { stopCamera(true); setStatus("La caméra a été coupée. Touche ici pour la relancer."); } });
  video.srcObject = stream;
  await video.play();
  await waitForFrames();
  try { const tr = stream.getVideoTracks()[0]; const caps = tr.getCapabilities?.() || {}; if (caps.focusMode?.includes("continuous")) await tr.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch {}
}
/** Leaving the Scanner: stop reading, keep the camera open for a quick return. */
function pauseScan() {
  scanning = false; loopToken++;
  releaseVisualScanner();
  try { video.pause(); } catch {}
  if (torchOn) { const keep = settings.torch; setTorch(false, true).then(() => { settings.torch = keep; store.set("cs-settings", settings); }); }
  try { wakeLock?.release(); } catch {} wakeLock = null;
  setShutter(false);
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(() => { if (!scanning) stopCamera(true); }, KEEP_CAMERA_MS);
}
function setShutter(on) {
  const b = $("startBtn"); b.classList.toggle("on", on);
  b.setAttribute("aria-label", on ? "Mettre le scan en pause" : "Démarrer le scan");
  $("stage").classList.toggle("live", on);
  if (!on) { failStreak = 0; showHint(null); }
}
/* ----- flash (torch). iOS 17+ accepts the "torch" constraint but may not report it back, so we keep our own state. */
let torchOn = false;
async function setTorch(on, quiet = false) {
  const tr = liveTrack();
  if (!tr) return;
  try {
    await tr.applyConstraints({ advanced: [{ torch: on }] });
    torchOn = on;
  } catch {
    torchOn = false;
    if (!quiet) toast("Le flash n'est pas disponible ici (iPhone récent avec iOS 17 ou plus, dans Safari).");
  }
  settings.torch = torchOn && on; store.set("cs-settings", settings);
  $("torchBtn").classList.toggle("on", torchOn);
  $("torchBtn").setAttribute("aria-pressed", String(torchOn));
}
$("torchBtn").addEventListener("click", () => setTorch(!torchOn));
function stopCamera(keepWanted = false) {
  // releasing the camera turns the flash off; settings.torch is kept so it comes back on next start
  clearTimeout(releaseTimer); loopToken++;
  releaseVisualScanner();
  torchOn = false; $("torchBtn").classList.remove("on"); $("torchBtn").disabled = true;
  scanning = false; if (!keepWanted) wantScan = false;
  stream?.getTracks().forEach((t) => t.stop()); stream = null; resetVideo();
  try { wakeLock?.release(); } catch {} wakeLock = null;
  setShutter(false);
  if (!keepWanted) setStatus("En pause");
}
async function loop() {
  const me = ++loopToken; // a newer loop (after a quick pause/resume) replaces this one
  let misses = 0, idleSig = null, idleAt = 0;
  while (scanning && me === loopToken) {
    // Heat: reading as fast as possible while nothing is in front of the camera keeps the CPU at 100 %.
    // After ~8 fruitless reads, only a cheap look at the frame runs (120 ms); the full reading starts again
    // as soon as the picture changes (a card arrives), and at least once per second.
    if (misses >= 8 && changed && !replaying && cam.videoWidth) {
      const sig = signature(guideInVideo()), now = performance.now();
      if (idleSig && sigDiff(sig, idleSig) < 6 && now - idleAt < 1000) { await sleep(120); continue; }
      idleSig = sig; idleAt = now;
    }
    const n0 = commitN;
    try { await scanFrame(); } catch (e) { console.warn(e); await sleep(300); }
    misses = commitN !== n0 || !changed ? 0 : misses + 1;
    await sleep(0);
  }
}
// The lower part of the card holds the set code (right, under the artwork; bottom-left on Pendulum
// cards) and the "1st Edition" mention. Reading this whole area tolerates a badly placed card.
const LOWER = { y: 0.56, h: 0.46, x: -0.04, w: 1.08 };
let sawEmpty = true; // a frame without any readable code since the last card was added

/* ----- harder cards (holo foils like Starlight, codes printed on the artwork, glare): a cleaned-up copy ----- */
/** Black and white copy, holo glitter smoothed out (3×3 median) and contrast stretched: the letters stand out. */
function enhance(src) {
  const w = src.width, h = src.height, c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(src, 0, 0);
  const img = g.getImageData(0, 0, w, h), d = img.data, L = new Uint8Array(w * h), M = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < L.length; i += 4, j++) L[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  const v = new Uint8Array(9);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!x || !y || x === w - 1 || y === h - 1) { M[y * w + x] = L[y * w + x]; continue; }
    let k = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) v[k++] = L[(y + dy) * w + x + dx];
    v.sort(); M[y * w + x] = v[4];
  }
  const hist = new Uint32Array(256); for (const p of M) hist[p]++;
  let lo = 0, hi = 255, acc = 0; const cut = M.length * 0.02;
  while (lo < 255 && (acc += hist[lo]) < cut) lo++;
  acc = 0; while (hi > 0 && (acc += hist[hi]) < cut) hi--;
  const span = Math.max(1, hi - lo);
  for (let i = 0, j = 0; j < M.length; i += 4, j++) { const t = Math.max(0, Math.min(255, ((M[j] - lo) * 255) / span)); d[i] = d[i + 1] = d[i + 2] = t; }
  g.putImageData(img, 0, 0);
  return c;
}
/** Black and white copy with the contrast stretched: a dark code on a dark holo frame stands out (cheap). */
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
/* ----- Yu-Gi-Oh plan B: the passcode printed bottom left ("30453613 1st Edition") names the card for sure;
   any piece of its set code read elsewhere ("FR09", "095") then tells which of its prints it is. ----- */
let passMem = null, cardKeys = null;
function keysOfCard(idx) {
  if (!cardKeys) { cardKeys = new Map(); for (const [k, l] of Object.entries(DATA.prints)) for (const e of l) { if (!cardKeys.has(e[0])) cardKeys.set(e[0], new Set()); cardKeys.get(e[0]).add(k); } }
  return [...(cardKeys.get(idx) || [])];
}
let idOfCard = null;
function passcodeIn(texts) {
  if (!idOfCard) idOfCard = new Map(DATA.cards.map((c, i) => [c[2], i]));
  for (const t of texts) {
    const mm = String(t).replace(/[Oo]/g, "0").match(/(?:^|\D)(\d{8})(?!\d)/);
    if (mm && idOfCard.has(Number(mm[1]))) return idOfCard.get(Number(mm[1]));
  }
  return null;
}
function byPasscode(idx, texts, fresh) {
  const keys = keysOfCard(idx); if (!keys.length) return null;
  const regionOf = (t) => (String(t).toUpperCase().match(/(FR|EN|DE|IT|SP|PT)[0-9OIL]{2,3}\b/) || [])[1] || REGION_OF[settings.lang] || "";
  const mk = (key, t) => { const [p, n] = key.split("-"), reg = regionOf(t); return { key, code: `${p}-${reg}${n}`, region: reg, unsure: false, exact: false, plan: "passcode" }; };
  // short lines only (a set code), digits read as letters put back: "FRO9S" → 095
  const nums = [];
  for (const t of texts) {
    const s = String(t).toUpperCase(); if (s.length > 16 || /\d{6}/.test(s)) continue;
    const dg = s.replace(/[OQD]/g, "0").replace(/[IL]/g, "1").replace(/S/g, "5");
    for (const mm of dg.matchAll(/(?:^|[^0-9])([0-9]{3})(?![0-9])/g)) nums.push([mm[1], t]);
  }
  const hits = keys.filter((k) => nums.some(([n]) => k.endsWith("-" + n)));
  if (hits.length === 1) return mk(hits[0], nums.find(([n]) => hits[0].endsWith("-" + n))[1]);
  // a card printed in a single set: the passcode alone is enough (still read twice before adding)
  if (keys.length === 1 && fresh) return mk(keys[0], "");
  return null;
}
/** A strip of the camera picture turned a quarter turn (dir 1: clockwise), so vertical text reads left to right. */
function turnedStrip(x, y, w, h, dir, max = 1280) {
  x = Math.max(0, x); y = Math.max(0, y); w = Math.min(cam.videoWidth - x, w); h = Math.min(cam.videoHeight - y, h);
  const k = Math.min(1, max / Math.max(w, h)), c = document.createElement("canvas");
  c.width = Math.round(h * k); c.height = Math.round(w * k);
  const g = c.getContext("2d"); g.imageSmoothingQuality = "high";
  if (dir > 0) { g.translate(c.width, 0); g.rotate(Math.PI / 2); } else { g.translate(0, c.height); g.rotate(-Math.PI / 2); }
  g.drawImage(cam, x, y, w, h, 0, 0, w * k, h * k);
  return c;
}
/* ----- Yu-Gi-Oh: the code line itself (right, just under the artwork), at full camera resolution ----- */
async function readCodeStrip(r, { detMax = 0 } = {}) {
  try {
    // tall strip: held a bit far, the card is smaller than the frame and its code sits higher (≈ 58–66 %)
    const x0 = Math.max(0, r.x + r.w * 0.4), y0 = Math.max(0, r.y + r.h * 0.54);
    const w = Math.min(cam.videoWidth - x0, r.w * 0.64), h = Math.min(cam.videoHeight - y0, r.h * 0.26);
    if (w < 20 || h < 20) return null;
    // full camera resolution, enlarged when small (the code is tiny: the text finder needs it bigger)
    const k = Math.max(1, Math.min(2.5, 960 / w)), strip = document.createElement("canvas");
    strip.width = Math.round(w * k); strip.height = Math.round(h * k);
    const sg = strip.getContext("2d", { willReadFrequently: true }); sg.imageSmoothingQuality = "high";
    sg.drawImage(cam, x0, y0, w, h, 0, 0, strip.width, strip.height);
    grayStretch(strip); // dark code on a dark holo frame (Quarter Century, Starlight)
    // the code is a short line that does not touch the strip's edges (effect text cut by the strip does)
    const prefer = (b) => (b.x < strip.width * 0.02 || b.x + b.w > strip.width * 0.98 ? 2 : 0) + (b.x + b.w > strip.width * 0.55 ? 0 : 0.5) + b.w / strip.width;
    const res = await readCodes(strip, { prefer, maxLines: 3, detMax });
    return Object.assign(res, { canvas: strip, ox: x0, oy: y0, k });
  } catch (e) { console.warn(e); return null; }
}
/** The code strip read on the card found by the artwork scanner (window.__stripDet overrides the text-finder
    size when comparing settings on recorded sessions). */
// detMax 800: the text finder works on at most 800 px. Its memory never goes down during a session and follows
// the largest strip read: 172 MB for a card filling the picture (960×1056) against 100 MB at most with 800
// (measured). With WebGPU running too, the larger one made iOS close the page (during this very reading). On 5
// recorded sessions (240 frames) 800 reads the same 23 codes as no limit (52 reads vs 48); 640 loses one.
const visualStrip = (r) => readCodeStrip(r, { detMax: window.__stripDet ?? 800 });
/** Set code in an area cut out by the artwork scanner (straightened, already enlarged). */
async function readCodeArea(area) {
  grayStretch(area); // dark code on a dark holo frame (Quarter Century, Starlight)
  const prefer = (b) => (b.x < area.width * 0.02 || b.x + b.w > area.width * 0.98 ? 2 : 0) + b.w / area.width;
  // text finder on 640 px: twice as fast as on the full 960 px area, and reads as many codes (measured on
  // 41 recorded frames: 12 codes vs 11; 480 px loses most of them)
  return readCodes(area, { prefer, maxLines: 3, detMax: 640 });
}
let rescueTick = 0;
/* ----- Pendulum cards: set code at the bottom left, under the text box ----- */
let pendTick = 0;
async function readBottomLeft(r) {
  try {
    const x0 = Math.max(0, r.x - r.w * 0.03), y0 = Math.max(0, r.y + r.h * 0.76);
    const w = Math.min(cam.videoWidth - x0, r.w * 0.62), h = Math.min(cam.videoHeight - y0, r.h * 0.3);
    if (w < 20 || h < 20) return { matches: [], lines: [] };
    const strip = grab(cam, x0, y0, w, h, 1280);
    // short lines first (the code), long ones (effect text) last
    const prefer = (b) => (b.w / strip.width > 0.6 ? 1 : 0) + Math.abs((b.y + b.h / 2) / strip.height - 0.55);
    const res = await readCodes(strip, { prefer, maxLines: 4 });
    return { matches: res.matches, lines: res.lines };
  } catch (e) { console.warn(e); return { matches: [], lines: [] }; }
}

/* ----- scanning help: why a card is not read ----- */
let failStreak = 0;
const statCanvas = document.createElement("canvas");
/** Brightness, glare and sharpness of the lower part of the card (on a small copy, fast). */
function frameStats(zone) {
  const w = 200, h = Math.max(8, Math.round(zone.height * w / zone.width));
  statCanvas.width = w; statCanvas.height = h;
  const g = statCanvas.getContext("2d", { willReadFrequently: true }); g.drawImage(zone, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, n = w * h, L = new Float32Array(n);
  let sum = 0, sq = 0, hot = 0;
  for (let i = 0; i < n; i++) { const y = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114; L[i] = y; sum += y; sq += y * y; if (y > 245) hot++; }
  const std = Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2));
  let s1 = 0, s2 = 0, m = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, v = 4 * L[i] - L[i - 1] - L[i + 1] - L[i - w] - L[i + w];
    s1 += v; s2 += v * v; m++;
  }
  return { mean: sum / n, std, glare: hot / n, sharp: s2 / m - (s1 / m) ** 2 };
}
const HINTS = {
  dark: ["Pas assez de lumière", "Active le flash ⚡ ou rapproche-toi d'une source de lumière."],
  glare: ["Reflet sur la carte", "Incline légèrement la carte ou le téléphone. Si la carte brille beaucoup, coupe le flash."],
  blur: ["Image floue", "Tiens le téléphone immobile, à 15–25 cm de la carte, le temps que la mise au point se fasse."],
  far: ["Carte trop loin", "Rapproche le téléphone : la carte doit remplir le cadre doré."],
  close: ["Carte trop près", "Éloigne un peu le téléphone : toute la carte doit tenir dans le cadre."],
  empty: ["Aucune carte détectée", "Place une carte face visible dans le cadre doré."],
  nocode: ["Code de set illisible", "Vérifie que le code (sous l'illustration, à droite, ex. MP20-FR167) est bien visible : pas de doigt, de reflet ou de sleeve opaque dessus."],
  unsure: ["Code incertain", "Garde la carte immobile une seconde, sans bouger le téléphone."],
};
function diagnose(zone, res, textH) {
  const st = frameStats(zone);
  if (st.mean < 60) return "dark";
  if (st.glare > 0.06) return "glare";
  // nothing readable: a flat picture means no card at all, a contrasted but soft one means a blurry card
  const all = res.raw || res.boxes;
  if (!all.length) return st.std < 16 ? "empty" : st.sharp < 18 ? "blur" : "empty";
  // detected text lines are about 2.5× the letter height: compare every line found (even the ones too big
  // or too small to be read) with the size expected for a card that fills the frame
  if (!textH) return st.sharp < 18 ? "blur" : res.matches.some((x) => x.unsure) ? "unsure" : "nocode";
  const read = res.lines.filter((l) => (l.text || "").replace(/[^A-Za-z0-9]/g, "").length >= 3).map((l) => l.box);
  const hs = (read.length >= 2 ? read : all).map((b) => b.h).sort((a, b) => a - b), med = hs[hs.length >> 1], ratio = med / (2.5 * textH);
  window.__diag = { ratio, hs, textH, ...st }; // for troubleshooting from the console
  // measured on a card that fills the frame: ratio ≈ 0.6 with several lines found
  if (ratio < 0.42) return "far";
  if (ratio > 1.3 && read.length >= 2) return "close"; // only when real text lines look too big
  if (st.sharp < 18) return "blur";
  if (res.matches.some((x) => x.unsure)) return "unsure";
  return "nocode";
}
let hintShown = null;
function showHint(kind) {
  if (kind === hintShown) return;
  hintShown = kind;
  const box = $("scanHint");
  if (!kind) { box.hidden = true; return; }
  const [title, text] = kind === "nocode" && game === "rb" ? ["Code illisible", "Vérifie que le code en bas à gauche de la carte (ex. VEN · 136a/166) est bien visible : pas de doigt ni de reflet dessus."]
    : kind === "nocode" && game === "pk" ? ["Numéro illisible", "Vérifie que le numéro en bas de la carte (ex. 21/149 ou PBL FR 071/084) est bien visible : pas de doigt ni de reflet dessus."]
    : kind === "nocode" && game === "op" ? ["Code illisible", "Vérifie que le code en bas à droite de la carte (ex. OP12-118) est bien visible : pas de doigt ni de reflet dessus."] : HINTS[kind];
  box.innerHTML = `<span class="hint-ico">${ico(kind === "dark" ? "flash" : kind === "far" || kind === "close" ? "scan" : "card")}</span><div><strong>${esc(title)}</strong><span>${esc(text)}</span></div>`;
  box.hidden = false;
}
/* ----- Yu-Gi-Oh scanner by artwork (visual-scan.js): recognises the card from its artwork, then reads
   the set code among that card's prints. On by default for Yu-Gi-Oh; "?scan=reference" turns it off (remembered), "?scan=visuel" turns it back on. ----- */
{
  const choice = new URLSearchParams(location.search).get("scan");
  if (choice === "reference" || choice === "visuel") { settings.visualScan = choice === "visuel"; store.set("cs-settings", settings); }
}
// artwork scanner: Yu-Gi-Oh (artwork, then the set code) and Riftbound (artwork alone, code reading as fallback)
const visualOn = () => settings.visualScan !== false && (game === "ygo" || game === "rb");
let visualScanner, visualWarmup, visualGeneration = 0, visualEngaged = false, visualMisses = 0;

// After a scan the engine is kept a few minutes (idle: no frame, no work), so coming back to the Scanner does
// not prepare WebGPU again (~7 s); app in the background or another game: released at once.
/* WebGPU crash guard: "cs-gpu-live" is set while the WebGPU engine runs and removed when the scanner is released
   or the app goes to the background. Still there when the app starts: the page died while it ran (iOS closes a
   page using too much memory), so this phone stays on the ordinary engine until the next engine version. */
const GPU_ENGINE = "12";
// "cs-gpu-step": the WebGPU engine's preparation step, shown in the diagnostic after a crash
if (store.get("cs-gpu-live", null)) {
  const at = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  store.set("cs-gpu-off", GPU_ENGINE);
  store.set("cs-gpu-crash", `${store.get("cs-gpu-step", "?")} (vu à ${at})`);
  localStorage.removeItem("cs-gpu-live");
}
["cs-gpu-test", "cs-gpu-test-choice"].forEach((k) => localStorage.removeItem(k)); // test mode removed
const gpuAllowed = () => store.get("cs-gpu-off", "") !== GPU_ENGINE;
const gpuLive = (on) => { if (on) store.set("cs-gpu-live", Date.now()); else localStorage.removeItem("cs-gpu-live"); };
const gpuStep = (s) => store.set("cs-gpu-step", s);
addEventListener("pagehide", () => gpuLive(false));
const VISUAL_KEEP_MS = 5 * 60_000, VISUAL_MIN_FRAME_MS = 200;
let visualFrameAt = 0;
let visualIdleTimer = null;
/* The code reader's engine waits for the WebGPU engine to be ready (or to fail): loaded first, its WebAssembly
   took the room the WebGPU engine needs on the iPhone ("RangeError: Out of memory", measured; loaded after it,
   both work). For the same reason the WebGPU engine is kept for the page's life: once the code reader is loaded
   it could not start again. Idle, it computes nothing (~120 MB). */
let ocrGate = null, ocrGateOpen = null;
const gpuPath = () => gpuAllowed() && !!navigator.gpu;
function releaseVisualScanner(now = false, force = false) {
  const cv = $("cardOutline"); cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
  visualEngaged = false;
  clearTimeout(visualIdleTimer); visualIdleTimer = null;
  if (!force && visualScanner && gpuPath() && visualScanner.engine !== "cpu") { visualScanner.reset?.(); return; }
  if (!now && visualScanner) { visualIdleTimer = setTimeout(() => releaseVisualScanner(true), VISUAL_KEEP_MS); return; }
  visualGeneration++;
  visualScanner?.stop();
  visualScanner = visualWarmup = null;
  gpuLive(false);
}

function warmVisualScanner() {
  if (!visualOn() || document.hidden || !DATA?.prints || (game === "rb" && !RB)) return;
  // kept from the last scan: reused as is
  if (visualIdleTimer) { clearTimeout(visualIdleTimer); visualIdleTimer = null; visualScanner?.reset?.(); }
  if (visualWarmup) { if (visualScanner?.engine === "gpu") gpuLive(true); return; }
  const generation = visualGeneration;
  // WebGPU about to start and the code reader not loaded yet: it waits (see ocrGate); 30 s at most
  if (gpuPath() && !engineP && !ocrGate) {
    ocrGate = new Promise((open) => { ocrGateOpen = open; });
    setTimeout(() => ocrGateOpen?.(), 30_000);
  }
  const openGate = () => { ocrGateOpen?.(); ocrGateOpen = null; };
  visualWarmup = import("./visual-scan.js?v=38").then(({ createVisualScanner }) => {
    if (generation !== visualGeneration) return;
    visualScanner = createVisualScanner(readCodeArea, (type, details) => {
      if (type === "visual-error" && generation === visualGeneration) console.warn("Scanner par l'image indisponible", details);
      // marked from the start of its preparation: that is when the page used to close
      if ((type === "visual-gpu-start" || type === "visual-gpu") && generation === visualGeneration) gpuLive(true);
      if (type === "visual-gpu-start") gpuStep("chargement du moteur WebGPU");
      if (type === "visual-gpu-step") gpuStep(details.step);
      if (type === "visual-gpu") gpuStep("prêt, aucune image analysée");
      if (type === "visual-gpu-failed") gpuLive(false);
      if (type === "visual-gpu-ready" || type === "visual-gpu-failed" || type === "visual-ready" || type === "visual-error") openGate();
      if (window.__visualLog) window.__visualLog.push({ type, ...details });
    }, game === "rb" ? { game: "rb", prints: RB.prints, cards: RB.cards, gpu: gpuAllowed(), minScore: RB_MIN_SCORE }
      : { prints: DATA.prints, cards: DATA.cards, readStrip: visualStrip, gpu: gpuAllowed(), minScore: YGO_MIN_SCORE });
  }).catch((error) => { openGate(); if (generation === visualGeneration) console.warn("Secours visuel indisponible", error); });
}

/* Card recognised by its artwork but its code unread: the print is chosen by the "Édition si le code est
   illisible" setting (newest = highest Cardmarket product id, cheapest = lowest shown price), in the
   scanning language. The item is marked "edition guessed" so it can be checked in the list. */
// The code has priority: the default print is used only after VISUAL_WAIT_MS without a readable code; if the
// code is read later while the card is still in view, it replaces the guessed print.
// on recorded phone sessions the code arrived 1.2–2.6 s after the card was first recognised
const VISUAL_WAIT_MS = 2500;
const VISUAL_PICK_MS = 2000;  // artwork unsure for this long: ask which card it is
// without a code, the artwork alone must be clearly recognised (an empty table can look like a plain artwork)
// "Quelle carte ?" only when the artwork is close to sure: below that, on the phone, the right card was often
// not even among the choices (Gordian Slicer offered as three "Contrat des Ténèbres" at 0.49)
const VISUAL_GUESS_SCORE = 0.5, VISUAL_ASK_SCORE = 0.6;
const visual = { card: null, since: 0, tries: 0, done: null, asked: false };
function defaultPrint(card) {
  buildNameIndex();
  const cheapest = settings.edition === "cheapest";
  let best = null;
  for (const p of cardPrints.get(card) || []) {
    for (const row of DATA.prints[p.key] || []) {
      if (row[0] !== card) continue;
      const ids = (Array.isArray(row[3]) ? row[3] : [row[3]]).filter(Boolean);
      const newest = ids.length ? Math.max(...ids) : 0, price = cmPrice(row[3])?.lo ?? Infinity;
      const better = !best || (cheapest ? price < best.price || (price === best.price && newest > best.newest) : newest > best.newest);
      if (better) best = { key: p.key, rarity: row[2], newest, price };
    }
  }
  return best;
}
function commitVisualGuess(card, scanner, scanSession) {
  const p = defaultPrint(card);
  if (!p) return false;
  const reg = REGION_OF[settings.lang] || "FR";
  const match = { key: p.key, code: p.key.replace("-", "-" + reg), region: reg };
  const it = makeItem({ ...match, cards: [card] }, { edGuess: true });
  const cand = it.cands.find((c) => c.rarity === p.rarity);
  if (cand && it.cands.length > 1) applyCandidate(it, cand);
  commit(it, "scan");
  scanner?.accept(match.code);
  visual.done = card;
  last = { sig: signature(guideInVideo()), key: match.key, code: match.code, itemId: lastAdded?.id, edPending: 0, edFrom: 0.75 };
  changed = false; changedHits = 0; reads = []; sawEmpty = false; passMem = null;
  celebrate(it);
  setStatus(`Ajoutée : <span class="code">${esc(match.code)}</span> ${esc(it.nameFR)} · édition à vérifier${addedPrice(it)}`);
  return true;
}
/* Riftbound by its artwork alone (its code matters less there, and reading it costs ~2× the time per frame):
   the card is added once recognised "sure" on two frames in a row. Reprints sharing the artwork (same name)
   take the print of the "Édition" setting, marked "Éd ?". Unsure, card too tilted (corners lost) or not in the
   index: false, and the ordinary code reading runs as before. */
// Riftbound recording (iPhone, 2026-12-05): real cards scored 0.71–0.96, the background without a card 0.45–0.56
// (and once "sure" at 0.53: a card added from the table). Below 0.65: no card (no outline, the code reading runs).
const RB_MIN_SCORE = 0.65;
// Yu-Gi-Oh (5 iPhone recordings): background 0.38–0.51, cards 0.46–0.93 (the low ones only while the card comes in or
// goes out). 0.45 drops 70 % of the background frames and no recognised card; the code reading still confirms each add.
const YGO_MIN_SCORE = 0.45;
const rbKeyOf = new Map(); // card index -> its print key ("UNL-131")
function rbKey(card) {
  if (!rbKeyOf.size) for (const [k, rows] of Object.entries(RB.prints)) for (const r of rows) if (!rbKeyOf.has(r[0])) rbKeyOf.set(r[0], k);
  return rbKeyOf.get(card);
}
function rbPrintOf(cards) {
  const cheapest = settings.edition === "cheapest";
  let best = null;
  for (const c of cards) {
    const key = rbKey(c), row = key && RB.prints[key].find((r) => r[0] === c); if (!row) continue;
    const id = Number(Array.isArray(row[3]) ? Math.max(...row[3]) : row[3]) || 0, price = cmPrice(row[3])?.lo ?? Infinity;
    if (!best || (cheapest ? price < best.price : id > best.id)) best = { card: c, id, price };
  }
  return best?.card ?? cards[0];
}
async function scanVisualRb() {
  const token = loopToken, scanSession = current, generation = visualGeneration;
  const stale = () => !scanning || token !== loopToken || scanSession !== current || generation !== visualGeneration;
  try {
    warmVisualScanner();
    const scanner = visualScanner;
    if (!scanner || !RB) return false;
    const frozen = rec.on ? recFreeze() : null, live = cam;
    let result;
    if (frozen) cam = frozen.c;
    try { result = await scanner.read(cam); } finally { if (frozen && cam === frozen.c) cam = live; }
    if (frozen) recSaveVisual(frozen, result);
    if (stale()) return true;
    if (settings.debug && result.times) {
      const t = result.times, m = visualScanner?.mem;
      $("debug").hidden = false;
      $("debugText").textContent = `${m ? `Mémoire du moteur : ${m.wasm} Mo${m.gpu ? ` + puce graphique ${m.gpu} Mo` : ""}\n` : ""}Image : ${RB.cards[result.card]?.[0] || "—"} (score ${result.best?.toFixed(2)}${result.sure ? ", sûr" : ""})\nCoins ${t.pose} ms · empreinte ${t.embed} ms · total ${t.total} ms (${visualScanner?.engine === "gpu" ? "WebGPU" : "processeur"}) · image seule`;
    }
    drawCardOutline(result.handled ? result.quad : null, visual.done === result.card);
    if (!result.handled) {
      if (result.released) { visual.done = null; visual.card = null; }
      return false;
    }
    if (result.card !== visual.card) { visual.card = result.card; visual.since = performance.now(); visual.tries = 0; }
    if (!result.sure) return false; // unsure: the code reading decides
    visual.tries++;
    const name = RB.cards[result.card][0];
    if (visual.done === result.card) { setStatus("Déjà ajoutée — présente la suivante"); return true; }
    if (visual.tries < 2) { setStatus(`${esc(name)} — reconnaissance…`); return true; }
    const same = (result.top || []).filter((t) => RB.cards[t.card]?.[0] === name && t.score >= result.best - 0.03).map((t) => t.card);
    const guess = same.length > 1, card = guess ? rbPrintOf(same) : result.card;
    const key = rbKey(card);
    if (!key) return false;
    const it = makeItem({ key, code: key, region: "", game: "rb" }, guess ? { edGuess: true } : {});
    const shot = camMode === "photo" ? capturePhoto(result.rect, result.source) : null;
    commit(it, "scan");
    if (shot) attachPhoto(shot, it, lastAdded?.id, scanSession);
    visual.done = result.card;
    last = { sig: signature(guideInVideo()), key, code: key, itemId: lastAdded?.id, edPending: 0 };
    changed = false; changedHits = 0; reads = []; sawEmpty = false;
    celebrate(it);
    setStatus(`Ajoutée : <span class="code">${esc(key)}</span> ${esc(it.nameFR)}${guess ? " · édition à vérifier" : ""}${addedPrice(it)}`);
    return true;
  } catch (error) {
    console.warn("Scanner visuel Riftbound indisponible", error);
    if (token === loopToken && generation === visualGeneration) { visualScanner?.stop(); visualScanner = null; }
    return !scanning || token !== loopToken;
  }
}
/** Artwork unsure between a few cards: a compact strip under the status (it never covers the buttons). */
function askVisualCard(cands) {
  const box = $("pick");
  box.dataset.mode = "card"; box.dataset.id = "";
  $("scanHint").hidden = true;
  box.innerHTML = `<div class="pick-card" role="dialog" aria-label="Choisir la carte">
    <div class="pick-head"><p class="pick-title">Quelle carte ?</p><button type="button" class="pick-later" data-later="1">Aucune</button></div>
    <div class="pick-list">${cands.slice(0, 3).map((c) => { const [en, fr, id] = DATA.cards[c]; return `<button type="button" class="pick-opt" data-card="${c}">${id ? `<img class="pick-img" src="img/${id}.webp" alt="" loading="lazy" onerror="this.remove()">` : ""}<span class="pick-rar">${esc(fr || en)}</span></button>`; }).join("")}</div></div>`;
  box.hidden = false;
  // never over the scan buttons: the strip stops above the bottom panel, whatever its height
  const bottom = document.querySelector("#view-scan .scan-bottom")?.getBoundingClientRect().top;
  const top = box.getBoundingClientRect().top;
  box.style.maxHeight = bottom ? `${Math.max(120, bottom - top - 8)}px` : "";
  box.firstElementChild.style.maxHeight = box.style.maxHeight;
}
/** Outline of the card found by the artwork scanner, drawn over the video (green once added or confirmed). */
function drawCardOutline(quad, done) {
  const cv = $("cardOutline"), st = $("stage").getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(st.width * dpr) || cv.height !== Math.round(st.height * dpr)) { cv.width = Math.round(st.width * dpr); cv.height = Math.round(st.height * dpr); }
  const g = cv.getContext("2d");
  g.clearRect(0, 0, cv.width, cv.height);
  const vw = cam.videoWidth, vh = cam.videoHeight;
  if (!quad || !vw || !vh) return;
  // the video fills the stage (object-fit: cover): same mapping as guideInVideo(), the other way round
  const s = Math.max(st.width / vw, st.height / vh), ox = (st.width - vw * s) / 2, oy = (st.height - vh * s) / 2;
  g.save(); g.scale(dpr, dpr);
  g.beginPath();
  quad.forEach(([x, y], i) => (i ? g.lineTo : g.moveTo).call(g, x * s + ox, y * s + oy));
  g.closePath();
  g.lineWidth = 3; g.lineJoin = "round";
  g.strokeStyle = done ? "rgba(70,220,140,.95)" : "rgba(255,255,255,.85)";
  g.shadowColor = "rgba(0,0,0,.5)"; g.shadowBlur = 6;
  g.stroke(); g.restore();
}

/** One visual read. true = the frame is handled (skip the ordinary OCR), false = go on with the ordinary OCR. */
async function scanVisualCard() {
  const token = loopToken, scanSession = current, generation = visualGeneration;
  const stale = () => !scanning || token !== loopToken || scanSession !== current || generation !== visualGeneration;
  try {
    warmVisualScanner();
    const scanner = visualScanner;
    if (!scanner) return false;
    // recording: the frame is frozen so that the saved picture is exactly the one analysed
    const frozen = rec.on ? recFreeze() : null, live = cam;
    let result;
    if (frozen) cam = frozen.c;
    try { result = await scanner.read(cam); } finally { if (frozen && cam === frozen.c) cam = live; }
    if (frozen) recSaveVisual(frozen, result);
    if (stale()) return true;
    // Réglages → Diagnostic: time of each step on this phone (corners, fingerprint, code reading)
    if (settings.debug && result.times) {
      const t = result.times, [en, fr] = result.card != null ? DATA.cards[result.card] : [];
      $("debug").hidden = false;
      $("debugText").textContent = `${(() => { const m = visualScanner?.mem; return m ? `Mémoire du moteur : ${m.wasm} Mo${m.gpu ? ` + puce graphique ${m.gpu} Mo` : ""}\n` : ""; })()}Image : ${fr || en || "—"} (score ${result.best?.toFixed(2)}${result.sure ? ", sûr" : ""})\nCoins ${t.pose} ms · empreinte ${t.embed} ms · code ${t.ocr} ms · total ${t.total} ms (${visualScanner?.engine === "gpu" ? "WebGPU" : gpuAllowed() ? "processeur" : `processeur, WebGPU coupé après un plantage pendant : ${store.get("cs-gpu-crash", "?")}`})\nCode lu : ${result.confirmed || "—"} · vidéo ${cam.videoWidth}×${cam.videoHeight}`;
    }
    drawCardOutline(result.handled ? result.quad : null, result.confirmed || visual.done === result.card);
    if (!result.handled) {
      if (result.released) { visual.done = null; visual.card = null; }
      return false;
    }
    const now = performance.now();
    if (result.card !== visual.card) { visual.card = result.card; visual.since = now; visual.tries = 0; visual.asked = false; }
    visual.tries++;
    if (!result.code && !result.confirmed) {
      // the card just added is still in front of the camera
      if (visual.done === result.card) { setStatus("Déjà ajoutée — présente la suivante"); return true; }
      if (result.sure && result.best >= VISUAL_GUESS_SCORE) {
        // the code has priority: the default print is only used when it stays unreadable
        if (now - visual.since >= VISUAL_WAIT_MS && visual.tries >= 2) commitVisualGuess(result.card, scanner, scanSession);
        else {
          const [en, fr] = DATA.cards[result.card];
          // code still unread after 1.2 s on a card under half the picture's height (recorded sessions: cards
          // held at 40–50 %): bigger in the picture, the code gets more pixels
          const far = result.rect && result.rect.h < 0.5 * Math.max(cam.videoWidth, cam.videoHeight) && now - visual.since > 1200;
          setStatus(far ? `${esc(fr || en)} — approche la carte pour lire le code` : `${esc(fr || en)} — lecture du code…`);
        }
      } else if (result.best >= VISUAL_ASK_SCORE && visual.tries >= 3 && now - visual.since >= VISUAL_PICK_MS && !visual.asked && $("pick").hidden) {
        visual.asked = true; askVisualCard(result.candidates);
        setStatus("Carte incertaine : choisis-la");
      } else setStatus("Reconnaissance…");
      return true;
    }
    if (!result.code) {
      // the guessed print was the right one: it is no longer a guess
      if (result.confirmed && last?.code === result.confirmed && last.itemId) {
        const g = items.find((x) => x.id === last.itemId);
        if (g?.edGuess) { delete g.edGuess; saveItems(); }
      }
      // same card still confirmed: use the visual frame to look for a missed "1st Edition" mention
      if (result.confirmed && last?.code === result.confirmed && last.itemId && last.edPending > 0) {
        const itemId = last.itemId;
        last.edPending--;
        const { rect, source } = result;
        const edition = await readEdition(rect, rect.y + rect.h * 0.75, source);
        if (!stale() && last?.itemId === itemId && edition.ed) { last.edPending = 0; markFirstEd(itemId); }
      }
      if (stale()) return true;
      if (!result.confirmed) setStatus("Vérification du code…");
      return true;
    }
    // the code must be a real print of the card the visual engine recognised
    const match = matchAll(result.code).find((m) => m.code === result.code && DATA.prints[m.key].some((row) => row[0] === result.card));
    if (!match) return true;
    const { rect, source } = result;
    const shot = camMode === "photo" ? capturePhoto(rect, source) : null;
    const ed = await readEdition(rect, rect.y + rect.h * 0.75, source);
    if (stale()) return true;
    // the code arrived after this card was added with a guessed print: the read print replaces the guess;
    // added with a read code and still in front of the camera: another reading of it is not a new card
    if (visual.done === result.card && lastAdded) {
      const g = items.find((x) => x.id === lastAdded.id);
      if (g?.edGuess) { if (lastAdded.merged && g.qty > 1) g.qty -= 1; else items = items.filter((x) => x !== g); lastAdded = null; }
      else { setStatus("Déjà ajoutée — présente la suivante"); return true; }
    }
    // same path as an ordinary read: duplicates merge in commit(), rarity is chosen from the candidates, photo is stored
    const it = makeItem({ ...match, cards: [result.card] }, { firstEd: ed.ed === true });
    commit(it, "scan");
    if (shot) attachPhoto(shot, it, lastAdded?.id, scanSession);
    scanner.accept(match.code);
    visual.done = result.card;
    last = { sig: signature(guideInVideo()), key: match.key, code: match.code, itemId: lastAdded?.id, edPending: ed.ed ? 0 : 3, edFrom: 0.75 };
    changed = false; changedHits = 0; reads = []; sawEmpty = false; passMem = null;
    celebrate(it);
    setStatus(`Ajoutée${shot ? " + photo" : ""} : <span class="code">${esc(match.code)}</span> ${esc(it.nameFR)}${ed.ed ? " · 1re édition" : ""}${addedPrice(it)}`);
    return true;
  } catch (error) {
    console.warn("Scanner visuel indisponible", error);
    if (token === loopToken && generation === visualGeneration) { visualScanner?.stop(); visualScanner = null; }
    return !scanning || token !== loopToken;
  }
}

async function scanFrame() {
  if (!cam.videoWidth) { await sleep(100); return; }
  // Yu-Gi-Oh: the artwork scanner goes first (card anywhere in the picture, no need to frame it); the
  // ordinary reading only runs when it sees no known card or is not loaded yet.
  if (visualOn() && !replaying) {
    visualEngaged = true;
    // at most ~7 frames a second: with WebGPU an empty frame takes under 0.1 s, analysing more would only
    // heat the phone
    const wait = visualFrameAt + VISUAL_MIN_FRAME_MS - performance.now();
    if (wait > 0) await sleep(wait);
    visualFrameAt = performance.now();
    if (await (game === "rb" ? scanVisualRb() : scanVisualCard())) return;
  }
  const r = guideInVideo();
  const sig = signature(r);
  if (!changed) {
    // The card just added is still in front of the camera: only watch (cheaply) for it to move away.
    if (sigDiff(sig, last.sig) > 22) { if (++changedHits >= 2) { changed = true; reads = []; sawEmpty = false; passMem = null; setStatus("Recherche du code…"); } }
    else changedHits = 0;
    if (!changed) {
      // …and look a few more times for a "1st Edition" mention missed on the first read
      if (last.edPending > 0 && last.itemId) {
        last.edPending--;
        const token = loopToken;
        const ed = await readEdition(r, r.y + r.h * last.edFrom);
        if (token === loopToken && ed.ed) { last.edPending = 0; markFirstEd(last.itemId); }
      } else await sleep(120);
      return;
    }
  }
  if (rec.on) recSnap(r);
  if (game === "rb") return scanRiftbound(r, sig);
  if (game === "op") return scanOnePiece(r, sig);
  if (game === "pk") return scanPokemon(r, sig);
  // One reading per frame, in turn (measured on a real recording: the code line alone finds most cards in
  // ≈ 0.3 s, the whole lower half rarely and in ≈ 0.55 s):
  //  2 frames out of 3: the code line, right under the artwork, at full camera resolution;
  //  every 3rd frame: the whole lower half (badly placed card, Pendulum code bottom left), and every other
  //  time, when that fails too, the bottom-left corner at full resolution (Pendulum cards).
  const step = pendTick++ % 6, token = loopToken;
  let zone, res, textH = 0, ox, oy, k;
  if (step % 3 !== 2) res = await readCodeStrip(r);
  if (res) ({ canvas: zone, ox, oy, k } = res);
  else {
    const zx = Math.max(0, r.x + r.w * LOWER.x), zy = Math.max(0, r.y + r.h * LOWER.y);
    const zw = Math.min(cam.videoWidth - zx, r.w * LOWER.w), zh = Math.min(cam.videoHeight - zy, r.h * LOWER.h);
    zone = grab(cam, zx, zy, zw, zh, 960);
    ox = zx; oy = zy; k = zone.height / zh; textH = r.h * 0.017 * k;
    // Read first the lines that look like a set code: a short line either under the artwork on the right
    // (most cards) or at the bottom left, under the text box (Pendulum cards). Long lines are effect text.
    const prefer = (b) => {
      const cy = (b.y + b.h / 2) / zone.height, cx = (b.x + b.w / 2) / zone.width, wide = b.w / zone.width > 0.5 ? 0.6 : 0;
      const normal = Math.abs(cy - 0.3) + (b.x + b.w > zone.width * 0.7 ? 0 : 0.4);
      const pendulum = Math.max(0, 0.6 - cy) + (cx < 0.45 ? 0 : 0.5);
      return Math.min(normal, pendulum) + wide;
    };
    res = await readCodes(zone, { textH, prefer, maxLines: 5 });
    if (!scanning || token !== loopToken) return;
    if (step === 5 && !res.matches.some((x) => !x.unsure)) {
      const extra = await readBottomLeft(r);
      if (!scanning || token !== loopToken) return;
      res.matches.push(...extra.matches); res.extraTexts = extra.lines.map((l) => l.text);
    }
  }
  if (!scanning || token !== loopToken) return;
  // plan B: passcode read on this frame or a recent one (same card) + a piece of the set code
  const texts = [...res.lines.map((l) => l.text || ""), ...(res.extraTexts || [])];
  const pc = passcodeIn(texts), now = performance.now();
  if (pc != null) passMem = { idx: pc, at: now, ed: false };
  // "30453613 1st Edition" read next to the passcode (not "Limited Edition"): a first edition
  if (passMem && texts.some((t) => /\d{6}/.test(t) && /EDI?TI?O?N/i.test(t) && !/LIMIT/i.test(t))) passMem.ed = true;
  else if (passMem && now - passMem.at > 4000) passMem = null;
  if (passMem && !res.matches.some((x) => !x.unsure)) { const f = byPasscode(passMem.idx, texts, pc != null); if (f) res.matches.push(f); }
  if (settings.debug || replaying) showDebug(zone, res, r);
  if (replaying) return;
  const m = res.matches.find((x) => !x.unsure) || null;
  reads.push(m ? m.key : null); if (reads.length > 4) reads.shift();
  if (!m) {
    // no text at all in the lower half: the card has left (the code line alone may be blank on a card still there)
    if (textH && (!res.boxes.length || res.lines.every((l) => !l.text))) sawEmpty = true;
    setStatus("Recherche du code…");
    // after a few failed reads, tell the person what is probably wrong (judged on the lower-half readings)
    if (++failStreak >= 3 && textH) showHint(diagnose(zone, res, textH));
    return;
  }
  failStreak = 0; showHint(null);
  // Same code as the card just added and the camera never saw the card leave: it is the same card being moved.
  if (last && m.key === last.key && (!last.code || m.code === last.code) && !sawEmpty) { setStatus(`Déjà ajoutée : <span class="code">${esc(m.code)}</span> — présente la suivante`); changed = false; last.sig = sig; return; }
  const hits = reads.filter((k) => k === m.key).length;
  if (m.exact || hits >= 2) {
    // The edition mention is the lowest line on the left, below the code line: read that strip on its own.
    const line = res.lines.find((l) => l.matches.some((x) => x.key === m.key));
    const fromY = line ? oy + (line.box.y + line.box.h) / k : r.y + r.h * 0.76;
    const ed = await readEdition(r, fromY);
    if (ed.ed !== true && passMem?.ed && keysOfCard(passMem.idx).includes(m.key)) ed.ed = true; // read on a frame just before
    const it = makeItem(m, { firstEd: ed.ed === true });
    const shot = camMode === "photo" ? capturePhoto(r) : null; // picture taken right away, while the card is still in the frame
    commit(it, "scan");
    visualScanner?.accept(m.code);
    if (shot) attachPhoto(shot, it, lastAdded?.id);
    last = { sig, key: m.key, code: m.code, itemId: lastAdded?.id, edPending: ed.ed ? 0 : 3, edFrom: (fromY - r.y) / r.h };
    changed = false; changedHits = 0; reads = []; sawEmpty = false; passMem = null;
    celebrate(it);
    setStatus(`Ajoutée${shot ? " + photo" : ""} : <span class="code">${esc(m.code)}</span> ${esc(it.nameFR)}${ed.ed ? " · 1re édition" : ""}${addedPrice(it)}`);
  } else setStatus(`Lu : <span class="code">${esc(m.code)}</span> — vérification…`);
}
/* ----- Riftbound: the code is at the bottom left ("VEN · 136a/166 · EN"); a Battlefield card held
   sideways in the frame has it higher, around three quarters of the frame: read the lower-left area. ----- */
async function scanRiftbound(r, sig) {
  if (!RB) { setStatus("La base Riftbound charge encore…"); await sleep(400); return; }
  const zx = Math.max(0, r.x - r.w * 0.04), zy = Math.max(0, r.y + r.h * 0.56);
  const zw = Math.min(cam.videoWidth - zx, r.w * 0.66), zh = Math.min(cam.videoHeight - zy, r.h * 0.5);
  const zone = grab(cam, zx, zy, zw, zh, 1280); // full resolution: the code is small
  // short lines on the left first; long lines are effect text
  const prefer = (b) => (b.w / zone.width > 0.8 ? 1 : 0) + (b.x / zone.width > 0.35 ? 0.6 : 0) - ((b.y + b.h) / zone.height) * 0.2;
  const token = loopToken;
  const res = await readCodes(zone, { prefer, maxLines: 4, match: matchRiftbound });
  if (!scanning || token !== loopToken) return;
  if (!res.matches.some((x) => !x.unsure)) {
    // Battlefields are printed sideways: held upright, their code runs along the right edge (or the left one,
    // card turned the other way). Read those edges turned a quarter turn; every third time, the area without glare.
    const step = rescueTick++ % 3;
    const src = step === 0 ? turnedStrip(r.x + r.w * 0.76, r.y - r.h * 0.02, r.w * 0.3, r.h * 1.04, 1)
      : step === 1 ? turnedStrip(r.x - r.w * 0.06, r.y - r.h * 0.02, r.w * 0.3, r.h * 1.04, -1) : enhance(zone);
    // Turned, the card's outer edge (where the code runs) ends up at the bottom: read the lowest lines first.
    const prefer2 = step < 2 ? (b) => -(b.y + b.h) / src.height : prefer;
    const extra = await readCodes(src, { maxLines: 4, match: matchRiftbound, prefer: prefer2 });
    if (!scanning || token !== loopToken) return;
    res.matches.push(...extra.matches);
  }
  if (settings.debug || replaying) showDebug(zone, res, r);
  if (replaying) return;
  const m = res.matches.find((x) => !x.unsure) || null;
  reads.push(m ? m.key : null); if (reads.length > 4) reads.shift();
  if (!m) {
    if (!res.boxes.length || res.lines.every((l) => !l.text)) sawEmpty = true;
    setStatus("Recherche du code…");
    if (++failStreak >= 3) showHint(diagnose(zone, res, 0));
    return;
  }
  failStreak = 0; showHint(null);
  if (last && m.key === last.key && !sawEmpty) { setStatus(`Déjà ajoutée : <span class="code">${esc(m.code)}</span> — présente la suivante`); changed = false; last.sig = sig; return; }
  const hits = reads.filter((k) => k === m.key).length;
  if (!(m.exact || hits >= 2)) { setStatus(`Lu : <span class="code">${esc(m.code)}</span> — vérification…`); return; }
  const it = makeItem(m);
  const shot = camMode === "photo" ? capturePhoto(r) : null;
  commit(it, "scan");
  if (shot) attachPhoto(shot, it, lastAdded?.id);
  last = { sig, key: m.key, itemId: lastAdded?.id, edPending: 0 };
  changed = false; changedHits = 0; reads = []; sawEmpty = false;
  celebrate(it);
  setStatus(`Ajoutée${shot ? " + photo" : ""} : <span class="code">${esc(m.code)}</span> ${esc(it.nameFR)}${addedPrice(it)}`);
}
/* ----- One Piece: code at the bottom right ("OP12-118"), language written vertically on the right edge ("… JAPAN FR") ----- */
async function scanOnePiece(r, sig) {
  if (!EXTRA.op) { setStatus("La base One Piece charge encore…"); await sleep(400); return; }
  const zx = Math.max(0, r.x + r.w * 0.4), zy = Math.max(0, r.y + r.h * 0.82);
  const zw = Math.min(cam.videoWidth - zx, r.w * 0.64), zh = Math.min(cam.videoHeight - zy, r.h * 0.22);
  const zone = grab(cam, zx, zy, zw, zh, 1280);
  const prefer = (b) => (b.w / zone.width > 0.7 ? 1 : 0) + ((b.x + b.w) / zone.width < 0.6 ? 0.5 : 0) - ((b.y + b.h) / zone.height) * 0.3;
  const token = loopToken;
  const res = await readCodes(zone, { prefer, maxLines: 4, match: matchOnePiece });
  if (!scanning || token !== loopToken) return;
  if (!res.matches.some((x) => !x.unsure) && rescueTick++ % 2 === 0) {
    const extra = await readCodes(enhance(zone), { prefer, maxLines: 4, match: matchOnePiece });
    if (!scanning || token !== loopToken) return;
    res.matches.push(...extra.matches);
  }
  if (settings.debug || replaying) showDebug(zone, res, r);
  if (replaying) return;
  const m = res.matches.find((x) => !x.unsure) || null;
  reads.push(m ? m.key : null); if (reads.length > 4) reads.shift();
  if (!m) {
    if (!res.boxes.length || res.lines.every((l) => !l.text)) sawEmpty = true;
    setStatus("Recherche du code…");
    if (++failStreak >= 3) showHint(diagnose(zone, res, 0));
    return;
  }
  failStreak = 0; showHint(null);
  if (last && m.key === last.key && !sawEmpty) { setStatus(`Déjà ajoutée : <span class="code">${esc(m.code)}</span> — présente la suivante`); changed = false; last.sig = sig; return; }
  const hits = reads.filter((k) => k === m.key).length;
  if (!(m.exact || hits >= 2)) { setStatus(`Lu : <span class="code">${esc(m.code)}</span> — vérification…`); return; }
  const shot = camMode === "photo" ? capturePhoto(r) : null;
  m.region = await readOnePieceLang(r);
  const it = makeItem(m);
  commit(it, "scan");
  if (shot) attachPhoto(shot, it, lastAdded?.id);
  last = { sig, key: m.key, itemId: lastAdded?.id, edPending: 0 };
  changed = false; changedHits = 0; reads = []; sawEmpty = false;
  celebrate(it);
  setStatus(`Ajoutée${shot ? " + photo" : ""} : <span class="code">${esc(m.code)}</span> ${esc(it.nameFR)}${addedPrice(it)}`);
}
/* ----- Pokémon: number at the bottom (left on recent cards, right on the oldest); name at the top when needed ----- */
async function scanPokemon(r, sig) {
  if (!EXTRA.pk) { ensureGame("pk"); setStatus("La base Pokémon charge…"); await sleep(500); return; }
  const zx = Math.max(0, r.x - r.w * 0.03), zy = Math.max(0, r.y + r.h * 0.84);
  const zw = Math.min(cam.videoWidth - zx, r.w * 1.06), zh = Math.min(cam.videoHeight - zy, r.h * 0.2);
  const zone = grab(cam, zx, zy, zw, zh, 1280);
  // the number is a short line: short lines first, effect text (long lines) last
  const prefer = (b) => (b.w / zone.width > 0.4 ? 1 : 0) - ((b.y + b.h) / zone.height) * 0.3;
  const token = loopToken;
  const res = await readCodes(zone, { prefer, maxLines: 5, match: matchPokemon });
  if (!scanning || token !== loopToken) return;
  if (!res.matches.length && rescueTick++ % 2 === 0) {
    const extra = await readCodes(enhance(zone), { prefer, maxLines: 5, match: matchPokemon });
    if (!scanning || token !== loopToken) return;
    res.matches.push(...extra.matches);
  }
  if (settings.debug || replaying) showDebug(zone, res, r);
  if (replaying) return;
  const m = res.matches[0] || null;
  reads.push(m ? m.key : null); if (reads.length > 4) reads.shift();
  if (!m) {
    if (!res.boxes.length || res.lines.every((l) => !l.text)) sawEmpty = true;
    setStatus("Recherche du numéro…");
    if (++failStreak >= 3) showHint(diagnose(zone, res, 0));
    return;
  }
  failStreak = 0; showHint(null);
  if (last && m.key === last.key && !sawEmpty) { setStatus(`Déjà ajoutée : <span class="code">${esc(m.code)}</span> — présente la suivante`); changed = false; last.sig = sig; return; }
  const hits = reads.filter((k) => k === m.key).length;
  if (hits < 2) { setStatus(`Lu : <span class="code">${esc(m.code)}</span> — vérification…`); return; } // numbers are short: read twice
  const shot = camMode === "photo" ? capturePhoto(r) : null;
  if (m.needName) { // the same number exists in several sets: read the name at the top of the card
    const top = grab(cam, r.x, r.y, r.w, r.h * 0.15, 960), texts = [];
    for (const b of (await detectText(top)).filter((b) => b.w > b.h * 1.5).slice(0, 4)) texts.push(await recognize(top, b));
    m.cards = pickByName(m.key, texts);
  }
  if (!m.region) m.region = REGION_OF[settings.lang] || "";
  const it = makeItem(m);
  commit(it, "scan");
  if (shot) attachPhoto(shot, it, lastAdded?.id);
  last = { sig, key: m.key, itemId: lastAdded?.id, edPending: 0 };
  changed = false; changedHits = 0; reads = []; sawEmpty = false;
  celebrate(it);
  setStatus(`Ajoutée${shot ? " + photo" : ""} : <span class="code">${esc(m.code)}</span> ${esc(it.nameFR)}${addedPrice(it)}`);
}
/** "BANDAI MADE IN JAPAN FR" printed bottom-up along the right edge: turn that strip and read the last word. */
async function readOnePieceLang(r) {
  try {
    for (const [x0, w0] of [[0.82, 0.22], [0.86, 0.18]]) { // two strip widths: the edge of the card is not always at the same place
      const sx = Math.max(0, r.x + r.w * x0), sy = Math.max(0, r.y + r.h * 0.45), sw = Math.min(cam.videoWidth - sx, r.w * w0), sh = Math.min(cam.videoHeight - sy, r.h * 0.52);
      const k = Math.max(1, 1100 / sh); // the text is tiny: enlarge small strips before reading
      const c = document.createElement("canvas"); c.width = Math.round(sh * k); c.height = Math.round(sw * k);
      const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.translate(c.width, 0); g.rotate(Math.PI / 2); g.drawImage(cam, sx, sy, sw, sh, 0, 0, sw * k, sh * k);
      const z = grab(c, 0, 0, c.width, c.height, 1280);
      for (const b of (await detectText(z)).filter((b) => b.w > b.h * 3).slice(0, 3)) {
        const t = (await recognize(z, b)).toUpperCase();
        const m = t.match(/JAPAN\s*([A-Z]{2})\b/) || t.match(/\b(FR|EN|DE|IT|ES)\s*$/);
        if (m && REGION[m[1]]) return m[1];
      }
    }
  } catch (e) { console.warn(e); }
  return "";
}
/* ----- "1st Edition" mention: printed bottom-left, next to the 8-digit passcode ----- */
// 1st Edition · 1re/1ère Édition · 1. Auflage · 1a Edizione · 1a Edición · 1ª Edição — never "Limited Edition".
function isEditionText(t) {
  const s = String(t).toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "");
  if (!s || /limit|imite|limita/.test(s)) return false; // Limited Edition / Édition Limitée / Edizione Limitata…
  return /dition|auflage|edizion|edicion|edicao|1st|1re|1ere/.test(s);
}
async function readEdition(r, fromY, source = cam) {
  try {
    const x0 = Math.max(0, r.x - r.w * 0.03), w = Math.min((source.videoWidth || source.width) - x0, r.w * 0.62);
    const y0 = Math.max(0, fromY), y1 = Math.min(source.videoHeight || source.height, r.y + r.h * 1.06);
    if (y1 - y0 < r.h * 0.05) return { ed: null, text: "" };
    const strip = grab(source, x0, y0, w, y1 - y0, 1280); // full resolution: the mention is tiny
    const boxes = (await detectText(strip))
      .filter((b) => b.w > b.h * 1.8 && b.x < strip.width * 0.55)
      .sort((a, b) => (b.y + b.h) - (a.y + a.h)).slice(0, 3);   // lowest lines first
    const texts = [];
    for (const b of boxes) {
      const t = await recognize(strip, b); texts.push(t);
      if (isEditionText(t)) { debugEdition(strip, texts, true); return { ed: true, text: texts.join(" | ") }; }
    }
    debugEdition(strip, texts, false);
    return { ed: boxes.length ? false : null, text: texts.join(" | ") };
  } catch (e) { console.warn(e); return { ed: null, text: "" }; }
}
function debugEdition(strip, texts, ed) {
  if (!settings.debug) return;
  const c = $("debugEdCanvas"); c.width = strip.width; c.height = strip.height; c.getContext("2d").drawImage(strip, 0, 0);
  $("debugEdText").textContent = `Mention d'édition lue : ${texts.join(" ⏎ ") || "(aucun texte)"} → ${ed ? "1re édition ✔" : "non trouvée"}`;
  $("debugEd").hidden = false;
}
/** A later read found "1st Edition" on the card just added: move one copy to its 1st-edition line. */
function markFirstEd(id) {
  const it = items.find((x) => x.id === id); if (!it || it.firstEd) return;
  if (it.qty > 1) {
    it.qty -= 1;
    const copy = { ...JSON.parse(JSON.stringify(it)), id: uid(), qty: 1, firstEd: true, createdAt: Date.now() };
    const twin = items.find((x) => x !== it && mergeKey(x) === mergeKey(copy));
    if (twin) { twin.qty += 1; mergePhotos(twin, copy); lastAdded = { id: twin.id, merged: true }; } else { items.unshift(copy); lastAdded = { id: copy.id, merged: false }; }
  } else {
    it.firstEd = true;
    const twin = items.find((x) => x !== it && mergeKey(x) === mergeKey(it));
    if (twin) { twin.qty += it.qty; mergePhotos(twin, it); items = items.filter((x) => x !== it); lastAdded = { id: twin.id, merged: true }; }
  }
  if (last) last.itemId = lastAdded?.id;
  saveItems(); renderLast(); toast("1re édition détectée");
}
function showDebug(zone, res, r) {
  if (replaying) { replaying.res = res; return; }
  recSave(res);
  const c = $("debugCanvas"); c.width = zone.width; c.height = zone.height;
  const g = c.getContext("2d"); g.drawImage(zone, 0, 0);
  g.lineWidth = 3;
  for (const b of res.boxes) { g.strokeStyle = "rgba(240,162,74,.9)"; g.strokeRect(b.x, b.y, b.w, b.h); }
  for (const l of res.lines) { g.strokeStyle = l.matches.length ? "#55c993" : "#3b82f6"; g.strokeRect(l.box.x, l.box.y, l.box.w, l.box.h); }
  $("debugText").textContent = `Lignes lues : ${res.lines.map((l) => l.text || "∅").join(" ⏎ ") || "(aucune)"}\nCode(s) reconnu(s) : ${res.matches.map((m) => m.code + (m.unsure ? " (incertain)" : "")).join(", ") || "aucun"}\nVidéo ${cam.videoWidth}×${cam.videoHeight} · carte ${Math.round(r.w)}×${Math.round(r.h)} px · ${res.boxes.length} zone(s) de texte`;
  $("debug").hidden = false;
}
/* ----- diagnostic recording: the real camera frames (full resolution, around the card) and what was read
   on each, in one .zip to send for troubleshooting. Kept on the phone only until it is sent. ----- */
const rec = { on: false, frames: [], snap: null, t0: 0, n: 0, file: null };
const REC_MAX = 60; // the last 60 frames read (ordinary reading ≈ 0.4 MB each, artwork scanner ≈ 0.6 MB)
function recSnap(r) {
  const mx = r.w * 0.08, my = r.h * 0.06, x = Math.max(0, r.x - mx), y = Math.max(0, r.y - my);
  const w = Math.min(cam.videoWidth - x, r.w + 2 * mx), h = Math.min(cam.videoHeight - y, r.h + 2 * my);
  const c = document.createElement("canvas"); c.width = Math.round(w); c.height = Math.round(h);
  c.getContext("2d").drawImage(cam, x, y, w, h, 0, 0, c.width, c.height);
  rec.snap = { c, r: { x: r.x - x, y: r.y - y, w: r.w, h: r.h }, t: performance.now() };
}
function recSave(res) {
  const sn = rec.snap; rec.snap = null;
  if (!sn || !rec.on) return;
  const rnd = (v) => Math.round(v);
  const meta = {
    i: ++rec.n, at: rnd(sn.t - rec.t0), ms: rnd(performance.now() - sn.t), game,
    video: [cam.videoWidth, cam.videoHeight], r: [sn.r.x, sn.r.y, sn.r.w, sn.r.h].map(rnd), hint: hintShown,
    lines: res.lines.map((l) => ({ text: l.text, box: [l.box.x, l.box.y, l.box.w, l.box.h].map(rnd) })), boxes: res.boxes.length,
    matches: res.matches.map((m) => ({ code: m.code, key: m.key, unsure: !!m.unsure, exact: !!m.exact })),
  };
  sn.c.toBlob((b) => { if (!b || !rec.on) return; rec.frames.push({ meta, blob: b }); if (rec.frames.length > REC_MAX) rec.frames.shift(); recButton(); }, "image/jpeg", 0.9);
}
/* Artwork scanner (Yu-Gi-Oh): while recording, each analysed frame is frozen first, so that what is saved is
   exactly what the scanner saw. Saved: the whole frame at 1280 px (corners + fingerprint can be replayed) and
   the card at full camera resolution (code reading can be replayed), with what was found and the times. */
function recFreeze() {
  const c = document.createElement("canvas"); c.width = cam.videoWidth; c.height = cam.videoHeight;
  c.getContext("2d").drawImage(cam, 0, 0);
  Object.defineProperties(c, { videoWidth: { value: c.width }, videoHeight: { value: c.height }, readyState: { value: 4 } });
  return { c, t: performance.now() };
}
function recSaveVisual(fr, result) {
  if (!rec.on || !fr) return;
  const W = fr.c.width, H = fr.c.height, rnd = (v) => Math.round(v);
  const k = 1280 / Math.max(W, H), small = document.createElement("canvas");
  small.width = rnd(W * k); small.height = rnd(H * k);
  small.getContext("2d").drawImage(fr.c, 0, 0, small.width, small.height);
  // the card (plus a margin) at full resolution
  let crop = null;
  if (result.rect) {
    const r = result.rect, mx = r.w * 0.1, my = r.h * 0.08;
    const x = Math.max(0, rnd(r.x - mx)), y = Math.max(0, rnd(r.y - my));
    const w = Math.min(W - x, rnd(r.w + 2 * mx)), h = Math.min(H - y, rnd(r.h + 2 * my));
    if (w > 8 && h > 8) { crop = document.createElement("canvas"); crop.width = w; crop.height = h; crop.getContext("2d").drawImage(fr.c, x, y, w, h, 0, 0, w, h); crop.pos = [x, y]; }
  }
  const names = (ids) => (ids || []).map((c) => (dataFor(game) || DATA).cards[c]?.[0]); // the scanned game's cards
  const meta = {
    i: ++rec.n, kind: "visual", at: rnd(fr.t - rec.t0), ms: rnd(performance.now() - fr.t), game, video: [W, H],
    handled: !!result.handled, card: names([result.card])[0] ?? null, candidates: names(result.candidates), best: result.best != null ? +result.best.toFixed(3) : null,
    sure: !!result.sure, confirmed: result.confirmed || null, code: result.code || null, times: result.times || null,
    engine: visualScanner?.engine || null,
    quad: result.quad ? result.quad.map((p) => p.map(rnd)) : null, crop: crop ? [...crop.pos, crop.width, crop.height] : null, status: $("status").textContent,
  };
  const toBlob = (c, q) => new Promise((ok) => c.toBlob(ok, "image/jpeg", q));
  Promise.all([toBlob(small, 0.8), crop ? toBlob(crop, 0.8) : null]).then(([frame, card]) => {
    if (!rec.on || !frame) return;
    rec.frames.push({ meta, blob: frame, card });
    if (rec.frames.length > REC_MAX) rec.frames.shift();
    recButton();
  });
}
function recButton() {
  const b = $("debugRec");
  b.classList.toggle("on", rec.on); b.classList.toggle("ready", !!rec.file);
  b.textContent = rec.on ? `■ Arrêter · ${rec.frames.length} image${rec.frames.length > 1 ? "s" : ""}` : rec.file ? "⇪ Envoyer le fichier" : "● Enregistrer";
}
/** Minimal .zip (stored, no compression: JPEG pictures are already compressed). */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
async function makeZip(entries) {
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  for (const { name, data } of entries) {
    const u8 = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : enc.encode(data), nm = enc.encode(name), crc = crc32(u8);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x800, true); h.setUint32(14, crc, true);
    h.setUint32(18, u8.length, true); h.setUint32(22, u8.length, true); h.setUint16(26, nm.length, true);
    parts.push(h, nm, u8);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true); c.setUint32(16, crc, true);
    c.setUint32(20, u8.length, true); c.setUint32(24, u8.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
    central.push(c, nm);
    off += 30 + nm.length + u8.length;
  }
  const size = central.reduce((a, p) => a + p.byteLength, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, entries.length, true); e.setUint16(10, entries.length, true); e.setUint32(12, size, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, e], { type: "application/zip" });
}
$("debugRec").addEventListener("click", async () => {
  if (rec.file) { // second tap: send it (the share sheet must open straight from a tap on iPhone)
    const f = rec.file;
    try {
      if (isPhone && navigator.canShare?.({ files: [f] })) { await navigator.share({ files: [f], title: f.name }); }
      else { const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000); toast(`Fichier téléchargé : ${f.name}`); }
    } catch (e) { if (e?.name === "AbortError") return; console.warn(e); toast("Envoi impossible : réessaie."); return; }
    rec.file = null; recButton(); return;
  }
  if (!rec.on) { Object.assign(rec, { on: true, frames: [], n: 0, t0: performance.now(), snap: null }); recButton(); toast("Enregistrement lancé : présente la carte qui pose problème."); return; }
  rec.on = false;
  const frames = rec.frames; rec.frames = [];
  if (!frames.length) { recButton(); toast("Aucune image enregistrée : lance le scan puis réessaie."); return; }
  const d = new Date(), p2 = (v) => String(v).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
  const info = { app: APP_VERSION, device: navigator.userAgent, date: d.toISOString(), game, frames: frames.map((f) => f.meta) };
  const num = (f) => String(f.meta.i).padStart(3, "0");
  const zip = await makeZip([{ name: "session.json", data: JSON.stringify(info, null, 1) }, ...frames.flatMap((f) => f.meta.kind === "visual"
    ? [{ name: `frames/${num(f)}-frame.jpg`, data: f.blob }, ...(f.card ? [{ name: `frames/${num(f)}-card.jpg`, data: f.card }] : [])]
    : [{ name: `frames/${num(f)}.jpg`, data: f.blob }])]);
  rec.file = new File([zip], `diagnostic-${game}-${stamp}.zip`, { type: "application/zip" });
  recButton(); toast(`${frames.length} images enregistrées (${Math.max(1, Math.round(zip.size / 1e6))} Mo) : appuie sur « Envoyer le fichier ».`);
});
/* ----- replay (computer, from the console): a recorded artwork-scanner session, frame by frame, through the
   current scanner. `base` = URL of the unzipped recording folder (session.json + frames/). Each frame is rebuilt
   at camera size: the 1280 px frame enlarged, with the full-resolution card pasted back where it was. ----- */
async function replayVisualSession(base, { log = true, gpu = false } = {}) {
  const info = await (await fetch(base + "session.json")).json();
  const frames = info.frames.filter((f) => f.kind === "visual");
  const { createVisualScanner } = await import(`./visual-scan.js?replay=${Date.now()}`);
  let ready = false, failed = null, gpuDone = !gpu;   // gpu: wait for the WebGPU engine before replaying
  const scanner = createVisualScanner(readCodeArea, (t, d) => {
    if (t === "visual-ready") ready = true; if (t === "visual-error") failed = d;
    if (t === "visual-gpu-ready" || t === "visual-gpu-failed") { gpuDone = true; if (log) console.log(t, d); }
  }, { prints: DATA.prints, cards: DATA.cards, readStrip: visualStrip });
  while ((!ready || !gpuDone) && !failed) await sleep(100);
  if (failed) throw new Error("scanner: " + JSON.stringify(failed));
  const load = (src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = src; });
  const keep = cam, rows = [];
  try {
    for (const f of frames) {
      const n = String(f.i).padStart(3, "0"), [W, H] = f.video;
      const [frame, card] = await Promise.all([load(`${base}frames/${n}-frame.jpg`), f.crop ? load(`${base}frames/${n}-card.jpg`) : null]);
      if (!frame) continue;
      const c = document.createElement("canvas"); c.width = W; c.height = H;
      const g = c.getContext("2d"); g.drawImage(frame, 0, 0, W, H);
      if (card) g.drawImage(card, f.crop[0], f.crop[1], f.crop[2], f.crop[3]);
      Object.defineProperties(c, { videoWidth: { value: W }, videoHeight: { value: H }, readyState: { value: 4 } });
      cam = c;
      const t0 = performance.now(), r = await scanner.read(c), ms = Math.round(performance.now() - t0);
      rows.push({ i: f.i, at: f.at, phone: { card: f.card, best: f.best, code: f.confirmed, ms: f.times?.total },
        now: { card: DATA.cards[r.card]?.[0] ?? null, best: r.best != null ? +r.best.toFixed(3) : null, code: r.confirmed || null, ms,
          pose: r.times?.pose, embed: r.times?.embed, engine: scanner.engine } });
    }
  } finally { cam = keep; scanner.stop(); }
  const codes = (k) => rows.filter((r) => r[k].code).length;
  const summary = { frames: rows.length, codesPhone: codes("phone"), codesNow: codes("now"),
    cardsNow: [...new Set(rows.map((r) => r.now.code).filter(Boolean))], cardsPhone: [...new Set(rows.map((r) => r.phone.code).filter(Boolean))] };
  if (log) console.table(rows.map((r) => ({ i: r.i, at: r.at, phoneCard: r.phone.card, phoneCode: r.phone.code, nowCard: r.now.card, nowCode: r.now.code, nowBest: r.now.best })));
  return { summary, rows };
}
/* ----- replay (computer, from the console): run a recorded frame through the scanner again ----- */
let replaying = null;
async function replayFrame(img, meta, passes = 4) {
  const c = document.createElement("canvas"); c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
  c.getContext("2d").drawImage(img, 0, 0);
  Object.defineProperty(c, "videoWidth", { value: c.width }); Object.defineProperty(c, "videoHeight", { value: c.height });
  const keep = { game, scanning, cam };
  const out = [];
  try {
    if (meta.game && meta.game !== game) await setGameForReplay(meta.game);
    cam = c; scanning = true;
    for (let k = 0; k < passes; k++) {
      replaying = { r: { x: meta.r[0], y: meta.r[1], w: meta.r[2], h: meta.r[3] }, res: null };
      changed = true; reads = []; last = null;
      const t0 = performance.now(); await scanFrame();
      const res = replaying.res;
      out.push({ ms: Math.round(performance.now() - t0), lines: res ? res.lines.map((l) => l.text) : [], matches: res ? res.matches.map((m) => (m.unsure ? "?" : m.exact ? "" : "~") + m.code) : [] });
    }
  } finally { replaying = null; cam = keep.cam; scanning = keep.scanning; if (game !== keep.game) await setGameForReplay(keep.game); }
  return out;
}
async function setGameForReplay(g) { document.querySelector(`#gameMode [data-game="${g}"]`)?.click(); if (GAMES[g]?.file) await ensureGame(g); }
/** Restart a one-shot CSS animation on an element. */
function bump(el, cls = "bump") { if (!el) return; el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }
/** Visual feedback when a card is added: green frame, a ticket flying to the list, counter pop. */
/** A "pépite": a card whose Cardmarket price reaches the threshold set in Réglages. */
function gemPrice(it) {
  const p = cmPrice(it.cm), t = Number(settings.gem) || 0;
  return t > 0 && p && p.hi >= t ? p : null;
}
/** "De 3,00 € · 1 jour 5,24 €" in the bubble shown when a card is added. */
function flyPrices(it) {
  const p = cmPrice(it.cm), low = cmLow(it.cm);
  const parts = [low != null ? `<b>De</b> ${esc(eur(low))}` : "", p ? `<b>1 jour</b> ${esc(p.lo === p.hi ? eur(p.lo) : `${num(p.lo)}–${num(p.hi)} €`)}` : ""].filter(Boolean);
  return parts.length ? `<span class="fly-prices">${parts.join(" · ")}</span>` : "";
}
function celebrate(it) {
  bump($("guide"), "hit");
  const gem = gemPrice(it);
  const fly = document.createElement("div");
  fly.className = gem ? "fly gem" : "fly";
  fly.innerHTML = gem
    ? `<span class="gem-title">${ico("gem")} Pépite !</span><span>${esc(it.nameFR)}</span><span class="gem-price">${gem.lo === gem.hi ? esc(eur(gem.lo)) : `jusqu'à ${esc(eur(gem.hi))}`}</span>${cmLow(it.cm) != null ? `<span class="fly-prices"><b>De</b> ${esc(eur(cmLow(it.cm)))} · <b>1 jour</b> ${esc(gem.lo === gem.hi ? eur(gem.lo) : `${num(gem.lo)}–${num(gem.hi)} €`)}</span>` : ""}`
    : `<span class="code">${esc(it.code)}</span><span>${esc(it.nameFR)}</span>${flyPrices(it)}`;
  const st = stockOf(it);
  if (st) fly.innerHTML += `<span class="fly-stock">Déjà ${st.n} en stock</span>`;
  $("stage").append(fly);
  if (gem) { const burst = document.createElement("div"); burst.className = "burst"; $("stage").append(burst); setTimeout(() => burst.remove(), 1600); }
  fly.addEventListener("animationend", () => fly.remove());
  setTimeout(() => fly.remove(), gem ? 2600 : 1500);
  bump($("tabCount")); bump($("sessionCount"));
  gem ? chime() : beep();
}
/** Three rising notes for a pépite. */
function chime() {
  if (!settings.sound || !audioCtx) return;
  try {
    [988, 1319, 1976].forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime + i * 0.09;
      o.type = "triangle"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.3, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
      o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.36);
    });
  } catch {}
}
function beep() {
  if (!settings.sound || !audioCtx) return;
  try {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 1320; g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.25, audioCtx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.12);
    o.connect(g).connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.13);
  } catch {}
}
/** " · 2,17 €" after the name of a card just added (shown on the camera, the card panel being lower on the page). */
const addedPrice = (it) => {
  const p = cmPrice(it.cm), low = cmLow(it.cm);
  return (low != null ? ` · De ${esc(eur(low))}` : "") + (p ? ` · 1 jour ${esc(p.lo === p.hi ? eur(p.lo) : `${num(p.lo)}–${num(p.hi)} €`)}` : "");
};
function setStatus(html) { $("status").innerHTML = html; }

/* ================= photo scanning ================= */
async function scanPhoto(file) {
  if (!DATA) { toast("La base de cartes charge encore…"); return; }
  setStatus("Analyse de la photo…");
  try {
    const bmp = await createImageBitmap(file);
    const found = [];
    for (const rot of [0, 90, 270]) {
      const src = rotate(bmp, rot);
      const res = await readCodes(src, { maxLines: 40 });
      for (const m of res.matches) if (!m.unsure && !found.some((f) => f.key === m.key)) found.push(m);
      if (found.length) break;
    }
    if (!found.length) { setStatus("Aucun code lu sur cette photo. Rapproche-toi du code de set."); toast("Aucun code trouvé"); return; }
    for (const m of found) commit(makeItem(m), "photo");
    setStatus(`${found.length} carte${found.length > 1 ? "s" : ""} ajoutée${found.length > 1 ? "s" : ""} depuis la photo`);
  } catch (e) { console.warn(e); setStatus("Cette photo n'a pas pu être analysée."); }
}
function rotate(bmp, deg) {
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const c = document.createElement("canvas"); const g = c.getContext("2d");
  if (deg % 180) { c.width = h; c.height = w; } else { c.width = w; c.height = h; }
  g.translate(c.width / 2, c.height / 2); g.rotate(deg * Math.PI / 180); g.drawImage(bmp, -w / 2, -h / 2, w, h);
  return c;
}

/* ================= binder page (Yu-Gi-Oh): a photo of a whole page of cards ================= */
/** Cards of a binder page: the cards are lighter than the black pockets. Returns rectangles (source pixels), in reading order. */
function binderCards(src) {
  const c = grab(src, 0, 0, src.width, src.height, 360), W = c.width, H = c.height, f = src.width / W;
  const d = c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data, n = W * H, L = new Uint8Array(n), hist = new Uint32Array(256);
  for (let i = 0, j = 0; j < n; i += 4, j++) { L[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8; hist[L[j]]++; }
  // Otsu threshold between the dark pockets/fabric and the cards
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let wB = 0, sB = 0, best = 0, thr = 80;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB || wB === n) continue; sB += t * hist[t];
    const mB = sB / wB, mF = (sum - sB) / (n - wB), v = wB * (n - wB) * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  // mask in blocks of 4×4 pixels (the average of a block ignores the fabric's grain)
  const B = 4, bw = Math.floor(W / B), bh = Math.floor(H / B), M = new Uint8Array(bw * bh);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    let a = 0; for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) a += L[(by * B + y) * W + bx * B + x];
    M[by * bw + bx] = a / (B * B) > thr * 0.9 ? 1 : 0;
  }
  // runs of a profile above `lim` (a fraction of its maximum), at least `min` long
  const runs = (p, lim, min) => {
    const mx = Math.max(...p), out = []; let s = -1;
    for (let i = 0; i <= p.length; i++) {
      const on = i < p.length && p[i] > mx * lim;
      if (on && s < 0) s = i; else if (!on && s >= 0) { if (i - s >= min) out.push([s, i]); s = -1; }
    }
    return out;
  };
  const rowP = new Array(bh).fill(0); for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) rowP[y] += M[y * bw + x];
  const out = [];
  for (const [y0, y1] of runs(rowP, 0.3, Math.max(4, bh * 0.1))) {
    const colP = new Array(bw).fill(0); for (let x = 0; x < bw; x++) for (let y = y0; y < y1; y++) colP[x] += M[y * bw + x];
    for (const [x0, x1] of runs(colP, 0.2, Math.max(3, bw * 0.08))) {
      // tighten on the rows really filled in this column band
      let ya = y1, yb = y0; for (let y = y0; y < y1; y++) { let s = 0; for (let x = x0; x < x1; x++) s += M[y * bw + x]; if (s > (x1 - x0) * 0.12) { if (y < ya) ya = y; if (y >= yb) yb = y + 1; } }
      if (yb - ya < 4) continue;
      out.push({ x: x0 * B * f, y: ya * B * f, w: (x1 - x0) * B * f, h: (yb - ya) * B * f });
    }
  }
  return out.slice(0, 24);
}
/** Reads one card of the page (the camera source `cam` is the page): set code, else passcode, plus the 1st Edition mention. */
async function binderReadCard(r) {
  const tryRes = (res) => res?.matches.find((x) => !x.unsure) || null;
  let m = null, unsure = null, where = null; const texts = [];
  const take = (res, ctx) => { if (!res) return; for (const l of res.lines || []) texts.push(l.text || ""); unsure = unsure || res.matches.find((x) => x.unsure) || null; if (!m && (m = tryRes(res))) where = ctx; };
  const strip = await readCodeStrip(r);
  take(strip, strip && { oy: strip.oy, k: strip.k, res: strip });
  if (!m) {
    const zx = Math.max(0, r.x + r.w * LOWER.x), zy = Math.max(0, r.y + r.h * LOWER.y);
    const zw = Math.min(cam.videoWidth - zx, r.w * LOWER.w), zh = Math.min(cam.videoHeight - zy, r.h * LOWER.h);
    const zone = grab(cam, zx, zy, zw, zh, 1280), k = zone.height / zh, textH = r.h * 0.017 * k;
    const prefer = (b) => {
      const cy = (b.y + b.h / 2) / zone.height, cx = (b.x + b.w / 2) / zone.width, wide = b.w / zone.width > 0.5 ? 0.6 : 0;
      return Math.min(Math.abs(cy - 0.3) + (b.x + b.w > zone.width * 0.7 ? 0 : 0.4), Math.max(0, 0.6 - cy) + (cx < 0.45 ? 0 : 0.5)) + wide;
    };
    const res = await readCodes(zone, { textH, prefer, maxLines: 6 });
    take(res, { oy: zy, k, res });
  }
  if (!m) take(await readBottomLeft(r), null);
  if (!m) { // plan B: the passcode names the card, a piece of the set code tells the print
    const pc = passcodeIn(texts); if (pc != null) { const f = byPasscode(pc, texts, true); if (f) m = f; }
  }
  // The title tells whether the code was read right: a code that is not an exact read, or deduced from the
  // passcode, is checked against the card named at the top (a digit mistaken for another gives another card).
  let nameCard = null, doubt = false;
  const title = !m || m.exact ? null : binderGuessName(await binderReadName(r));
  if (m && !m.exact) {
    const cards = candidatesFor(m.key).map((c) => c.card);
    if (title && !title.alts.some((a) => cards.includes(a.i))) { unsure = null; m = null; nameCard = title; }   // another card: trust the title
    else if (!title) doubt = true;                                                         // cannot confirm
    else if (m.plan === "passcode") doubt = true;                                          // right card, print deduced
  }
  // no usable code: the title names the card, then any piece of the code read (e.g. "…R007") picks the print
  if (!m && !unsure && !nameCard) nameCard = binderGuessName(await binderReadName(r));
  // (line by line, in reading order: the first lines are the code line itself, a later noisy reading may give another number)
  if (!m && nameCard) find: for (const t of texts) for (const a of nameCard.alts) { const f = byPasscode(a.i, [t], true); if (f) { if (nameCard.en) { f.region = "EN"; f.code = f.key.replace("-", "-EN"); } m = f; nameCard = null; doubt = true; break find; } }
  // still nothing: the damaged code read ("HEDAR00Z") is compared with the few codes this card really has
  if (!m && nameCard) for (const a of nameCard.alts) { const f = binderCodeByCard(a.i, texts, nameCard.en); if (f) { m = f; nameCard = null; doubt = true; break; } }
  let firstEd = false;
  if (m) {
    const line = where?.res.lines.find((l) => l.matches.some((x) => x.key === m.key));
    // "1st Edition" is on the code's own row, to its left (cards up to ~2005), or lower on the left (later cards)
    const rowY = line && where ? where.oy + line.box.y / where.k : r.y + r.h * 0.6, rowH = line && where ? line.box.h / where.k : r.h * 0.04;
    firstEd = await binderRowEdition(r, rowY, rowH);
    if (!firstEd) firstEd = (await readEdition(r, line && where ? where.oy + (line.box.y + line.box.h) / where.k : r.y + r.h * 0.76)).ed === true;
  }
  return { m, unsure, firstEd, nameCard, doubt };
}
/** Among the codes of card `idx`, the one closest to a damaged reading, if it clearly stands out. */
function binderCodeByCard(idx, texts, en) {
  const keys = keysOfCard(idx); if (!keys.length) return null;
  const reg = en ? "EN" : REGION_OF[settings.lang] || "FR";
  const us = texts.map((t) => String(t).toUpperCase().replace(/[^A-Z0-9]/g, "")).filter((u) => u.length >= 5 && u.length <= 12 && !/\d{6}/.test(u));
  const cand = keys.map((k) => {
    const [p, n] = k.split("-"), s = p + reg + n;
    return { k, p, n, sim: Math.max(0, ...us.map((u) => 1 - editDist(u, s) / Math.max(u.length, s.length))) };
  }).sort((a, b) => b.sim - a.sim);
  if (cand[0].sim < 0.5 || (cand.length > 1 && cand[0].sim - cand[1].sim < 0.15)) return null;
  return { key: cand[0].k, code: `${cand[0].p}-${reg}${cand[0].n}`, region: reg, unsure: false, exact: false, plan: "passcode" };
}
/** "1st Edition" printed on the same row as the set code, at its left. */
async function binderRowEdition(r, y, h) {
  try {
    const x0 = Math.max(0, r.x - r.w * 0.03), w = Math.min(cam.videoWidth - x0, r.w * 0.62);
    const y0 = Math.max(0, y - h * 0.9), hh = Math.min(cam.videoHeight - y0, h * 2.8);
    if (w < 20 || hh < 8) return false;
    const strip = grab(cam, x0, y0, w, hh, 1280);
    for (const b of (await detectText(strip)).filter((q) => q.w > q.h * 1.8 && q.x < strip.width * 0.6).slice(0, 3)) if (isEditionText(await recognize(strip, b))) return true;
  } catch (e) { console.warn(e); }
  return false;
}
/** Title lines of a card (top strip): the widest detected lines. */
async function binderReadName(r) {
  try {
    const strip = grab(cam, r.x + r.w * 0.03, r.y + r.h * 0.015, r.w * 0.94, r.h * 0.14, 1280);
    const boxes = (await detectText(strip)).filter((b) => b.w > b.h * 2).sort((a, b) => b.w - a.w).slice(0, 2);
    const out = []; for (const b of boxes) out.push(await recognize(strip, b));
    return out;
  } catch (e) { console.warn(e); return []; }
}
const editDist = (a, b) => {
  let p = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const q = [i];
    for (let j = 1; j <= b.length; j++) q[j] = Math.min(p[j] + 1, q[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    p = q;
  }
  return p[b.length];
};
/** Closest card name to the read title lines (≥ 70 % alike), or null. */
function binderGuessName(texts) {
  buildNameIndex();
  let best = null; const all = [];
  for (const t of texts) {
    const f = fold(t); if (f.length < 4) continue;
    for (const n of nameIdx) for (const [nm, en] of [[n.fr, false], [n.en, true]]) {
      if (!nm || Math.abs(nm.length - f.length) > Math.max(3, f.length * 0.35)) continue;
      const sim = 1 - editDist(f, nm) / Math.max(f.length, nm.length);
      if (sim < 0.7) continue;
      all.push({ i: n.i, sim });
      if (!best || sim > best.sim) best = { i: n.i, sim, en: en && n.fr !== n.en, read: t };
    }
  }
  if (!best) return null;
  // close rivals (a digit apart, "LV1" / "LV5"): the code tells which one
  const seen = new Set(); best.alts = all.filter((a) => a.sim >= best.sim - 0.05).sort((a, b) => b.sim - a.sim).filter((a) => !seen.has(a.i) && seen.add(a.i)).slice(0, 8);
  return best;
}
const binder = { rows: [], busy: false };
const BINDER_LAYOUTS = { "3x3": [3, 3], "3x2": [3, 2], "3x1": [3, 1], "4x3": [4, 3], "2x2": [2, 2], "2x1": [2, 1] };
const BINDER_CELL = 0.74; // width / height of one pocket (a card is 0.686, plus the gap)
/** Cards of a picture framed on the page: equal cells, the card centred in each. */
function binderGridRects(src, cols, rows) {
  const cw = src.width / cols, ch = src.height / rows, out = [];
  const h = Math.min(ch * 0.97, (cw * 0.97) / 0.686), w = h * 0.686;
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) out.push({ x: i * cw + (cw - w) / 2, y: j * ch + (ch - h) / 2, w, h });
  return out;
}
/** Found rectangles look like cards of one page: card proportions, all about the same size. */
function binderRectsOk(rects) {
  if (rects.length < 2) return false;
  const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1], mw = med(rects.map((r) => r.w)), mh = med(rects.map((r) => r.h));
  return rects.every((r) => r.w / r.h > 0.55 && r.w / r.h < 0.85 && Math.abs(r.w - mw) < mw * 0.2 && Math.abs(r.h - mh) < mh * 0.2);
}
/** Where the video is drawn in its element (object-fit: contain) and the guide rectangle, in screen pixels. */
function binderGeometry() {
  const v = $("binderVideo"), r = v.getBoundingClientRect(), [cols, rows] = BINDER_LAYOUTS[settings.binderLayout] || BINDER_LAYOUTS["3x3"];
  const vw = v.videoWidth || 1, vh = v.videoHeight || 1, sc = Math.min(r.width / vw, r.height / vh);
  const dw = vw * sc, dh = vh * sc, dx = r.left + (r.width - dw) / 2, dy = r.top + (r.height - dh) / 2;
  const aspect = (cols * BINDER_CELL) / rows, maxW = dw * 0.94, maxH = dh * 0.86;
  const gw = Math.min(maxW, maxH * aspect), gh = gw / aspect;
  return { sc, dx, dy, gx: dx + (dw - gw) / 2, gy: dy + (dh - gh) / 2 + dh * 0.02, gw, gh, cols, rows };
}
function drawBinderGuide() {
  const g = binderGeometry(), el = $("binderGuide");
  el.style.left = g.gx + "px"; el.style.top = g.gy + "px"; el.style.width = g.gw + "px"; el.style.height = g.gh + "px";
  el.innerHTML = "";
  for (let i = 1; i < g.cols; i++) el.insertAdjacentHTML("beforeend", `<i class="v" style="left:${(i * 100) / g.cols}%"></i>`);
  for (let j = 1; j < g.rows; j++) el.insertAdjacentHTML("beforeend", `<i class="h" style="top:${(j * 100) / g.rows}%"></i>`);
}
function setBinderLayout(v) {
  if (!BINDER_LAYOUTS[v]) v = "3x3";
  settings.binderLayout = v; store.set("cs-settings", settings);
  $("binderLayout").value = v; $("binderLayout2").value = v;
  if (!$("binderCam").hidden) drawBinderGuide();
}
$("binderLayout").addEventListener("change", (e) => setBinderLayout(e.target.value));
$("binderLayout2").addEventListener("change", (e) => setBinderLayout(e.target.value));
window.addEventListener("resize", () => { if (!$("binderCam").hidden) drawBinderGuide(); });
setBinderLayout(settings.binderLayout);
/** Prints of a card (all sets), sorted by set. */
const binderPrints = (i) => { buildNameIndex(); return (cardPrints.get(i) || []).slice().sort((a, b) => a.set.localeCompare(b.set, "fr")); };
const binderOpen = (on) => { $("binderSheet").hidden = !on; };
function binderRender(progress) {
  const body = $("binderBody"), read = binder.rows.filter((x) => x.item).length, add = $("binderAdd");
  const head = progress != null
    ? `<div class="b-prog"><i style="width:${Math.round(progress * 100)}%"></i></div><p class="muted small">Lecture des cartes… ${read} reconnue${read > 1 ? "s" : ""} sur ${binder.rows.length}</p>`
    : `<p class="muted small">${binder.rows.length} carte${binder.rows.length > 1 ? "s" : ""} détectée${binder.rows.length > 1 ? "s" : ""}, ${read} reconnue${read > 1 ? "s" : ""}. Vérifie, corrige, puis ajoute.</p>`;
  body.innerHTML = head + binder.rows.map((x, i) => {
    const it = x.item, img = `<img src="${x.thumb}" alt="">`;
    if (!it && x.nameCard) {
      const [en, fr] = DATA.cards[x.nameCard.i], reg = x.nameCard.en ? "EN" : REGION_OF[settings.lang] || "FR";
      const prints = binderPrints(x.nameCard.i);
      return `<div class="b-row bad" data-i="${i}">${img}<div class="b-info"><strong>${esc((x.nameCard.en ? en : fr) || en)}</strong><span class="muted small">Code illisible : nom reconnu, choisis la version</span><select class="b-ver"><option value="">Version ?</option>${prints.map((p, j) => `<option value="${j}">${esc(p.key.replace("-", "-" + reg))} · ${esc(p.set)} · ${esc(p.rarity)}</option>`).join("")}</select><input type="text" class="b-code" placeholder="ou saisis le code" autocapitalize="characters" autocomplete="off"></div></div>`;
    }
    if (!it) return `<div class="b-row bad" data-i="${i}">${img}<div class="b-info"><strong>Code non lu</strong><input type="text" class="b-code" placeholder="Saisis le code, ex. LON-FR035" autocapitalize="characters" autocomplete="off"></div></div>`;
    const rars = [...new Map(it.cands.map((c, j) => [c.rarity, j])).entries()];
    const sel = it.cands.length > 1 ? `<select class="b-rar" aria-label="Rareté"><option value="">Rareté ?</option>${rars.map(([r, j]) => `<option value="${j}"${it.rarity === r ? " selected" : ""}>${esc(r)}</option>`).join("")}</select>` : `<span class="muted small">${esc(it.rarity || "")}</span>`;
    return `<div class="b-row${x.unsure ? " bad" : ""}" data-i="${i}"><input type="checkbox" class="b-on" ${x.on ? "checked" : ""} aria-label="Ajouter"> ${img}<div class="b-info"><strong>${esc(it.nameFR)}</strong><span class="code small">${esc(it.code)}${x.unsure ? " · à vérifier" : ""}</span>${sel}<label class="small"><input type="checkbox" class="b-ed" ${it.firstEd ? "checked" : ""}> 1re édition</label></div></div>`;
  }).join("");
  const n = binder.rows.filter((x) => x.item && x.on).length;
  add.hidden = progress != null; add.disabled = !n; add.textContent = n ? `Ajouter ${n} carte${n > 1 ? "s" : ""}` : "Rien à ajouter";
}
async function scanBinderPages(files) {
  if (binder.busy || !files.length) return;
  if (!DATA) { toast("La base de cartes charge encore…"); return; }
  if (scanning) pauseScan();
  binder.busy = true; binder.rows = []; binderOpen(true); binderRender(0);
  const keep = cam;
  try {
    for (const item of files) {
      const file = item.canvas || item;
      // an <img> applies the photo's rotation (EXIF) in every browser; createImageBitmap does not always in Safari
      let bmp = file, url = null;
      if (!(file instanceof HTMLCanvasElement)) {
        url = URL.createObjectURL(file); bmp = new Image(); bmp.src = url;
        try { await bmp.decode(); } catch { bmp = await createImageBitmap(file); }
      }
      const bw = bmp.naturalWidth || bmp.width, bh = bmp.naturalHeight || bmp.height, s = Math.min(1, 4000 / Math.max(bw, bh));
      let src = document.createElement("canvas"); src.width = Math.round(bw * s); src.height = Math.round(bh * s);
      src.getContext("2d").drawImage(bmp, 0, 0, src.width, src.height);
      // cards are found on the reduced copy (fast); the letters are read on the full-size picture (the code is tiny)
      const full = bmp, F = bw / src.width;
      for (const [k, v] of [["videoWidth", bw], ["videoHeight", bh]]) Object.defineProperty(full, k, { value: v, configurable: true });
      const [gc, gr] = item.grid || BINDER_LAYOUTS[settings.binderLayout] || BINDER_LAYOUTS["3x3"];
      // framed with the guide: the page fills the picture, cut it in equal cells. Imported photo: try to find the cards, else cut in cells too.
      let rects = item.grid ? binderGridRects(src, gc, gr) : binderCards(src);
      if (!item.grid && (rects.length !== gc * gr || !binderRectsOk(rects))) rects = binderGridRects(src, gc, gr);
      if (!rects.length) { toast("Aucune carte repérée sur cette photo"); continue; }
      cam = full;
      const base = binder.rows.length;
      rects.forEach((r) => binder.rows.push({ r, thumb: grab(src, r.x, r.y, r.w, r.h, 140).toDataURL("image/jpeg", 0.7), item: null, on: true }));
      for (let i = 0; i < rects.length; i++) {
        binderRender((i / rects.length));
        const r0 = rects[i], R = { x: r0.x * F, y: r0.y * F, w: r0.w * F, h: r0.h * F };
        let got = await binderReadCard(R);
        if (!got.m && !got.unsure && !got.nameCard) { // not found: look again on a slightly larger area (the cell may be a bit off)
          const e = 0.08; got = await binderReadCard({ x: Math.max(0, R.x - R.w * e), y: Math.max(0, R.y - R.h * e), w: Math.min(bw, R.w * (1 + 2 * e)), h: Math.min(bh, R.h * (1 + 2 * e)) });
        }
        const { m, unsure, firstEd, nameCard, doubt } = got;
        const row = binder.rows[base + i], pick = m || unsure;
        if (pick) { row.item = makeItem(pick, { firstEd }); row.unsure = !m || !!doubt; row.on = !!m && !doubt; }
        else if (nameCard) { row.nameCard = nameCard; row.on = false; }
      }
      if (url) URL.revokeObjectURL(url);
    }
  } catch (e) { console.warn(e); toast("Cette photo n'a pas pu être analysée"); }
  finally { cam = keep; binder.busy = false; }
  if (!binder.rows.length) { binderOpen(false); return; }
  binderRender();
}
/* ----- binder page camera: a dedicated full-screen camera asking for the highest resolution (like the scanner's 4K stream) ----- */
let binderStream = null;
function closeBinderCam() {
  binderStream?.getTracks().forEach((t) => t.stop()); binderStream = null;
  $("binderVideo").srcObject = null; $("binderCam").hidden = true;
}
async function openBinderCam() {
  if (!DATA) { toast("La base de cartes charge encore…"); return; }
  if (binder.busy) return;
  if (scanning || stream) stopCamera(true); // one camera at a time
  $("binderCam").hidden = false; $("binderCamInfo").textContent = "Ouverture de la caméra…";
  try {
    binderStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 4032 }, height: { ideal: 3024 } } });
    const v = $("binderVideo"); v.srcObject = binderStream; await v.play();
    const tr = binderStream.getVideoTracks()[0];
    try { if (tr.getCapabilities?.().focusMode?.includes("continuous")) await tr.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch {}
    await waitForVideo(v);
    drawBinderGuide();
    $("binderCamInfo").textContent = `Aligne les cartes sur la grille, à plat, sans reflet · ${v.videoWidth}×${v.videoHeight}`;
  } catch (e) {
    console.warn(e); closeBinderCam();
    toast(e && e.name === "NotAllowedError" ? "Accès à la caméra refusé (Réglages › Safari › Caméra)" : "La caméra ne répond pas");
  }
}
const waitForVideo = async (v) => { for (let i = 0; i < 40 && !v.videoWidth; i++) await sleep(50); };
$("binderCamBtn").addEventListener("click", openBinderCam);
$("binderCamClose").addEventListener("click", closeBinderCam);
$("binderShot").addEventListener("click", async () => {
  const v = $("binderVideo"); if (!binderStream || !v.videoWidth) return;
  // keep only what is inside the guide, at full camera resolution
  const g = binderGeometry(), sx = Math.max(0, (g.gx - g.dx) / g.sc), sy = Math.max(0, (g.gy - g.dy) / g.sc);
  const sw = Math.min(v.videoWidth - sx, g.gw / g.sc), sh = Math.min(v.videoHeight - sy, g.gh / g.sc);
  const shot = document.createElement("canvas"); shot.width = Math.round(sw); shot.height = Math.round(sh);
  shot.getContext("2d").drawImage(v, sx, sy, sw, sh, 0, 0, shot.width, shot.height);
  closeBinderCam();
  scanBinderPages([{ canvas: shot, grid: [g.cols, g.rows] }]);
});
$("binderInput").addEventListener("change", (e) => { const fs = [...e.target.files]; e.target.value = ""; scanBinderPages(fs); });
$("binderClose").addEventListener("click", () => { if (!binder.busy) binderOpen(false); });
$("binderBody").addEventListener("change", (e) => {
  const row = e.target.closest("[data-i]"), x = row && binder.rows[row.dataset.i]; if (!x) return;
  if (e.target.classList.contains("b-on")) x.on = e.target.checked;
  else if (e.target.classList.contains("b-ed")) x.item.firstEd = e.target.checked;
  else if (e.target.classList.contains("b-rar")) { if (e.target.value !== "") applyCandidate(x.item, x.item.cands[+e.target.value]); }
  else if (e.target.classList.contains("b-ver")) {
    if (e.target.value === "") return;
    const nc = x.nameCard, p = binderPrints(nc.i)[+e.target.value], reg = nc.en ? "EN" : REGION_OF[settings.lang] || "FR";
    const it = makeItem({ key: p.key, code: p.key.replace("-", "-" + reg), region: reg });
    const c = it.cands.find((q) => q.rarity === p.rarity && q.card === nc.i) || it.cands.find((q) => q.rarity === p.rarity);
    if (c) applyCandidate(it, c);
    x.item = it; x.on = true; x.unsure = false; binderRender();
    return;
  }
  else if (e.target.classList.contains("b-code")) {
    const m = matchManual(e.target.value);
    if (!m || !DATA.prints[m.key]) { toast("Code inconnu"); return; }
    x.item = makeItem(m); x.on = true; x.unsure = false; binderRender();
    return;
  }
  const n = binder.rows.filter((q) => q.item && q.on).length; $("binderAdd").disabled = !n; $("binderAdd").textContent = n ? `Ajouter ${n} carte${n > 1 ? "s" : ""}` : "Rien à ajouter";
});
$("binderAdd").addEventListener("click", () => {
  const list = binder.rows.filter((x) => x.item && x.on);
  for (const x of list) commit(x.item, "binder");
  binderOpen(false); binder.rows = [];
  toast(`${list.length} carte${list.length > 1 ? "s" : ""} ajoutée${list.length > 1 ? "s" : ""}`);
});

/* ================= list operations ================= */
const mergeKey = (it) => [gameOf(it), it.key, it.rarity, it.lang, it.firstEd, !!it.foil, it.condition, it.comment].join("|");
const foilBtn = (it, cls = "") => gameOf(it) !== "rb" ? "" : `<button class="chip ${cls} ${it.foil ? "on" : ""}" data-act="foil" aria-pressed="${!!it.foil}" aria-label="Foil" title="Foil">Foil</button>`;
/** Merging two lines keeps the pictures of both. */
function mergePhotos(target, source) {
  if (source.photos?.length) target.photos = [...new Set([...(target.photos || []), ...source.photos])];
}
let lastAdded = null; // {id, merged}
let commitN = 0; // number of cards added (the scan loop slows down when nothing is being found)
function commit(it, source) {
  commitN++;
  const twin = items.find((x) => mergeKey(x) === mergeKey(it));
  if (twin) { twin.qty += 1; mergePhotos(twin, it); lastAdded = { id: twin.id, merged: true }; }
  else { items.unshift(it); lastAdded = { id: it.id, merged: false }; }
  saveItems(); renderLast();
  if (source === "manual") toast(`${(twin || it).nameFR} ajoutée`);
  // while scanning, the rarity is chosen with the "Quelle rareté ?" buttons of the last-card panel (a
  // pop-up on top of them covered the scan buttons); manual adds still get the pop-up
  if (source === "manual") askVersion(lastAdded.id);
}
/* ----- several versions under the same code (e.g. RA05-FR070): ask which one, right when it is scanned ----- */
/** Small picture of one version (games whose database has pictures: Riftbound, One Piece). */
const candImg = (it, c) => { const g = gameOf(it), D = dataFor(g), f = D && g !== "ygo" && D.cards[c.card]?.[2]; return f ? `<img class="pick-img" src="${esc(GAMES[g].img(D.img + f))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""; };
const pricePlain = (p) => !p ? "—" : p.lo === p.hi ? eur(p.lo) : `${num(p.lo)}–${num(p.hi)} €`;
function askVersion(id) {
  const box = $("pick"), it = items.find((x) => x.id === id);
  if (!it || it.rarity || (it.cands || []).length < 2) { if (box.dataset.mode !== "card") box.hidden = true; return; }
  box.dataset.id = id; box.dataset.mode = "";
  // prices per version when Cardmarket tells them apart; otherwise one range for all
  const prices = it.cands.map((c) => pricePlain(cmPrice(c.cm))), same = prices.every((p) => p === prices[0]);
  box.innerHTML = `<div class="pick-card" role="dialog" aria-label="Choisir la version">
    <p class="pick-title">Plusieurs versions : laquelle ?</p>
    <p class="pick-name">${esc(it.nameFR)} · <span class="code">${esc(it.code)}</span>${same && prices[0] !== "—" ? `<br>Cote : ${esc(prices[0])} selon la version` : ""}</p>
    <div class="pick-list">${it.cands.map((c, i) => `<button type="button" class="pick-opt" data-i="${i}">${candImg(it, c)}${rarBadge(c.rarity)}<span class="pick-rar">${esc(c.rarity)}</span>${same ? "" : `<span class="pick-price">${esc(prices[i])}</span>`}</button>`).join("")}</div>
    <button type="button" class="pick-later" data-later="1">Choisir plus tard</button></div>`;
  box.hidden = false;
}
$("pick").addEventListener("click", (e) => {
  const box = $("pick"), b = e.target.closest("button"); if (!b) return;
  if (box.dataset.mode === "card") { // "Quelle carte ?" from the artwork scanner
    box.hidden = true; box.dataset.mode = "";
    if (b.dataset.card) commitVisualGuess(Number(b.dataset.card), visualScanner, current);
    return;
  }
  const it = items.find((x) => x.id === box.dataset.id);
  box.hidden = true;
  if (b.dataset.later || !it) { if (it) toast("À choisir plus tard (carte « à vérifier »)"); return; }
  const c = it.cands[Number(b.dataset.i)]; if (!c) return;
  applyCandidate(it, c);
  const twin = items.find((x) => x !== it && mergeKey(x) === mergeKey(it));
  if (twin) { twin.qty += it.qty; mergePhotos(twin, it); items = items.filter((x) => x !== it); if (lastAdded?.id === it.id) lastAdded = { id: twin.id, merged: true }; }
  saveItems(); renderLast();
  toast(`${c.rarity} enregistrée`);
});
function undoLast() {
  if (!lastAdded) return;
  $("pick").hidden = true;
  const it = items.find((x) => x.id === lastAdded.id);
  if (it) { if (lastAdded.merged && it.qty > 1) it.qty -= 1; else items = items.filter((x) => x.id !== it.id); }
  lastAdded = null; saveItems(); renderLast(); toast("Dernier ajout annulé");
}
function setRarity(it, rarity) {
  const c = (it.cands || []).find((x) => x.rarity === rarity); if (!c) return;
  applyCandidate(it, c);
  const twin = items.find((x) => x !== it && mergeKey(x) === mergeKey(it));
  if (twin) { twin.qty += it.qty; mergePhotos(twin, it); items = items.filter((x) => x !== it); if (lastAdded?.id === it.id) lastAdded = { id: twin.id, merged: true }; }
}
/** eBay search on the printed set code (MP20-FR167): finds that exact print and language. */
const ebayQuery = (it) => isSealed(it) ? `${gameOf(it) === "pk" ? "Pokemon" : "One Piece"} ${(it.lang === "French" ? it.nameFR : it.nameEN) || it.nameEN || ""}`.replace(/\s*\((?:V\.\d+|\d+ (?:Boosters?|Cards?|cartes|boosters))\)/gi, "").trim() : gameOf(it) === "rb" ? `Riftbound ${it.nameEN || ""}` : gameOf(it) === "op" ? `One Piece ${it.code || ""} ${LANG_WORD[it.lang] || ""}`.trim() : gameOf(it) === "pk" ? `Pokemon ${(it.lang === "English" ? it.nameEN : it.nameFR) || it.nameEN || ""} ${it.code || ""}` : it.code || it.nameEN || "";
/** eBay site matching the card's language (no eBay Portugal: ebay.com); unknown language → ebay.fr. */
const EBAY_HOST = { French: "www.ebay.fr", English: "www.ebay.com", German: "www.ebay.de", Italian: "www.ebay.it", Spanish: "www.ebay.es", Portuguese: "www.ebay.com" };
const ebayHost = (it) => EBAY_HOST[it.lang] || "www.ebay.fr";
/** sold = true: "Ventes réussies" filter ticked (LH_Sold + LH_Complete). */
const ebayUrl = (host, q, sold = false) => `https://${host}/sch/i.html?_nkw=${encodeURIComponent(q.trim())}${sold ? "&LH_Sold=1&LH_Complete=1" : ""}`;
const ebayLink = (it, extra = "") => ebayUrl(ebayHost(it), ebayQuery(it) + " " + extra);
/** Graded copies on eBay: the same search + "PSA 10", "BGS 9.5"… (chosen in a small sheet). */
const GRADERS = { psa: { label: "PSA", word: "PSA", grades: ["10", "9", "8", "7", "6", "5"] }, bgs: { label: "Beckett", word: "BGS", grades: ["10", "9.5", "9", "8.5", "8", "7"] } };
const gradedBtns = (it) => Object.entries(GRADERS).map(([k, g]) => `<button type="button" class="brand-btn grade-btn ${k}" data-grader="${k}" data-q="${esc(ebayQuery(it))}" data-host="${ebayHost(it)}" aria-label="Rechercher les cartes gradées ${g.label} sur eBay" title="Gradées ${g.label} sur eBay">${k === "psa" ? "PSA" : "BGS"}</button>`).join("");
/** Search mode in the eBay / PSA / BGS sheets: normal listings or sold items (remembered while the app is open). */
let ebaySold = false;
const ebayModeChips = () => `<div class="chips ebay-mode"><button type="button" class="chip${ebaySold ? "" : " on"}" data-ebay-mode="0">Recherche normale</button><button type="button" class="chip${ebaySold ? " on" : ""}" data-ebay-mode="1">Ventes réussies</button></div>`;
document.addEventListener("click", (e) => {
  const m = e.target.closest?.("[data-ebay-mode]");
  if (m) {
    e.preventDefault(); e.stopPropagation();
    ebaySold = m.dataset.ebayMode === "1";
    const body = $("bulkBody");
    body.querySelectorAll("[data-ebay-mode]").forEach((c) => c.classList.toggle("on", c === m));
    body.querySelectorAll("a[data-ebay-q]").forEach((a) => { a.href = ebayUrl(a.dataset.host, a.dataset.ebayQ, ebaySold); });
    return;
  }
  const b = e.target.closest?.("[data-grader], [data-ebay]"); if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const q = b.dataset.q, host = b.dataset.host || "www.ebay.fr";
  const link = (x, label) => { const qq = `${q} ${x}`.trim(); return `<a class="chip" href="${ebayUrl(host, qq, ebaySold)}" data-ebay-q="${esc(qq)}" data-host="${host}" target="_blank" rel="noopener">${label}</a>`; };
  if (b.dataset.ebay != null) {
    // eBay logo: choose between a normal search and sold items, opened directly.
    openBulk("eBay", `<p class="muted small">${esc(q)}</p><div class="chips big"><a class="chip" href="${ebayUrl(host, q)}" target="_blank" rel="noopener">Recherche normale</a><a class="chip" href="${ebayUrl(host, q, true)}" target="_blank" rel="noopener">Ventes réussies</a></div>`);
    return;
  }
  const g = GRADERS[b.dataset.grader];
  openBulk(`${g.label} sur eBay`, `<p class="muted small">${esc(q)}</p>${ebayModeChips()}<div class="chips big">${g.grades.map((n) => link(`${g.word} ${n}`, `${g.word} ${n}`)).join("")}${link(g.word, "Toutes notes")}</div>`);
}, true);
/** Cardmarket and eBay logo buttons. */
const marketLinks = (it) => `<a class="brand-btn" href="${cmLink(it)}" target="_blank" rel="noopener" aria-label="Voir sur Cardmarket (${LANG_SHORT[it.lang] || "FR"})" title="Voir sur Cardmarket"><img src="icons/brands/cardmarket.png" alt="" width="22" height="22"><span class="brand-lang">${LANG_SHORT[it.lang] || ""}</span></a>`
  + `<button type="button" class="brand-btn" data-ebay data-q="${esc(ebayQuery(it))}" data-host="${ebayHost(it)}" aria-label="Rechercher ${esc(it.code)} sur eBay" title="Rechercher sur eBay"><svg class="ebay-logo" viewBox="0 0 60 24" aria-hidden="true"><use href="#logo-ebay"/></svg></button>`
  + (isSealed(it) ? "" : gradedBtns(it))
  + `<a class="brand-btn vinted" href="${vintedLink(it)}" target="_blank" rel="noopener" aria-label="Rechercher ${esc(it.nameFR || it.nameEN)} sur Vinted" title="Rechercher sur Vinted"><img src="icons/brands/vinted.png" alt="" width="24" height="24"></a>`;
/** Vinted France search on the card's name (sellers rarely write the set code there). */
/** One Piece: the card's language is added to the eBay and Vinted searches ("Français", "English"…). */
const LANG_WORD = { French: "Français", English: "English", German: "Deutsch", Italian: "Italiano", Spanish: "Español", Portuguese: "Português" };
/** Vinted: name + printed code ("Galant Granite MP20-FR167", "Kumacy OP14-102"); Riftbound: name only. */
const vintedLink = (it) => {
  const g = gameOf(it), name = String(it.nameFR || it.nameEN || "").replace(/^"+|"+$/g, "");
  const q = isSealed(it) ? ebayQuery({ ...it, lang: "French" }) : [name, g !== "rb" ? it.code : ""].filter(Boolean).join(" ");
  return `https://www.vinted.fr/catalog?search_text=${encodeURIComponent(q)}`;
};
// Cardmarket language ids (offer filter "language=").
const CM_LANG = { English: 1, French: 2, German: 3, Spanish: 4, Italian: 5, Portuguese: 8 };
/** Product page with offers filtered on the card's language; a name search when the exact product is unknown.
    One Piece codes sold in several expansions (e.g. Sabo P-105 in "Promos" and in "Adventure on Kami's Island"):
    a search on name + code ("Sabo P-105"), which lists every version whatever its expansion. */
const cmLink = (it) => {
  const lang = CM_LANG[it.lang] || 2, gm = gameOf(it), g = GAMES[gm].cm;
  if (gm === "op" && (dataFor("op")?.prints[it.key] || []).length > 1)
    return `https://www.cardmarket.com/fr/${g}/Products/Search?searchString=${encodeURIComponent(`${it.nameEN || ""} ${it.code || ""}`.trim())}&language=${lang}`;
  return typeof it.cm === "number" && it.cm
    ? `https://www.cardmarket.com/fr/${g}/Products?idProduct=${it.cm}&language=${lang}`
    : `https://www.cardmarket.com/fr/${g}/Products/Search?searchString=${encodeURIComponent(it.nameEN || "")}&language=${lang}`;
};

/* ================= rendering ================= */
// Short rarity labels and the colour family of their badge.
const RAR = {
  "Common": ["C", "r-c"], "Rare": ["R", "r-r"], "Super Rare": ["SR", "r-sr"], "Ultra Rare": ["UR", "r-ur"],
  "Secret Rare": ["ScR", "r-scr"], "Prismatic Secret Rare": ["PScR", "r-scr"], "Ultimate Rare": ["UtR", "r-ur"],
  "Quarter Century Secret Rare": ["QCSR", "r-scr"], "Starlight Rare": ["StR", "r-scr"], "Platinum Secret Rare": ["PlScR", "r-scr"],
  "Collector's Rare": ["CR", "r-scr"], "Collectors Rare": ["CR", "r-scr"], "Ghost Rare": ["GR", "r-r"], "Gold Rare": ["GUR", "r-gold"],
  "Premium Gold Rare": ["PGR", "r-gold"], "Gold Secret Rare": ["GScR", "r-gold"], "Platinum Rare": ["PlR", "r-r"],
  "Starfoil Rare": ["SFR", "r-sr"], "Mosaic Rare": ["MSR", "r-sr"], "Shatterfoil Rare": ["SHR", "r-sr"], "Ultra Parallel Rare": ["UPR", "r-ur"],
  "Short Print": ["SP", "r-c"], "Super Short Print": ["SSP", "r-c"],
  // Riftbound
  "Uncommon": ["U", "r-c"], "Epic": ["E", "r-ur"], "Showcase": ["SH", "r-gold"],
};
/** Pokémon rarities (TCGdex names): short label and badge colour. */
const PKR = {
  "Commune": ["C", "r-c"], "Peu commune": ["UC", "r-c"], "Rare": ["R", "r-r"], "Holo Rare": ["RH", "r-sr"], "Rare Holo": ["RH", "r-sr"],
  "Holo Rare V": ["V", "r-sr"], "Holo Rare VMAX": ["VMAX", "r-ur"], "Holo Rare VSTAR": ["VSTAR", "r-ur"], "Rare Holo LV.X": ["LV.X", "r-ur"],
  "Double rare": ["RR", "r-ur"], "Ultra Rare": ["UR", "r-ur"], "Illustration rare": ["IR", "r-scr"], "Special illustration rare": ["SIR", "r-scr"],
  "Hyper rare": ["HR", "r-gold"], "Secret Rare": ["SR", "r-scr"], "Shiny rare": ["SH", "r-sr"], "Shiny rare V": ["SHV", "r-sr"], "Shiny rare VMAX": ["SHVM", "r-ur"],
  "Shiny Ultra Rare": ["SUR", "r-gold"], "ACE SPEC Rare": ["ACE", "r-gold"], "Rare PRIME": ["PRIME", "r-ur"], "Pikachu Rare": ["PIKA", "r-gold"],
  "LEGEND": ["LEG", "r-gold"], "Classic Collection": ["CC", "r-gold"], "Radiant Rare": ["RAD", "r-ur"], "Amazing Rare": ["AR", "r-scr"],
  "Mega Attack Rare": ["MAR", "r-ur"], "Mega Hyper Rare": ["MHR", "r-gold"], "Promo": ["PR", "r-c"], "Carte": ["—", "r-c"],
};
function rarBadge(r) {
  if (!r) return `<span class="rar r-q" title="Rareté à choisir">?</span>`;
  // One Piece: "SEC", "L Parallèle", "SEC Manga"… → base rarity, plus a mark for special versions
  const OPR = { L: "r-ur", C: "r-c", UC: "r-c", R: "r-r", SR: "r-sr", SEC: "r-scr", PR: "r-c", TR: "r-gold", SP: "r-gold" }, w0 = r.split(" ")[0];
  if (/^(Version|Autre version) ·/.test(r)) return `<span class="rar r-c" title="${esc(r)}">PR</span>`; // One Piece promo versions
  if (OPR[w0] && !RAR[r]) {
    const v = r === w0 ? "" : /Manga/.test(r) ? "M" : / SP/.test(r) ? "SP" : /Réimpression/.test(r) ? "R" : "★";
    return `<span class="rar ${OPR[w0]}" title="${esc(r)}">${esc(w0 + v)}</span>`;
  }
  if (!RAR[r] && PKR[r]) return `<span class="rar ${PKR[r][1]}" title="${esc(r)}">${esc(PKR[r][0])}</span>`; // Pokémon (Yu-Gi-Oh names first: "Rare", "Ultra Rare"…)
  const [s, cls] = RAR[r] || [r.split(/\s+/).map((w) => w[0]).join("").slice(0, 4), "r-c"];
  return `<span class="rar ${cls}" title="${esc(r)}">${esc(s)}</span>`;
}
const num = (n) => n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** The card's own selling price (from an imported listing or typed in), else null. */
const ownPrice = (it) => { const v = parseFloat(String(it?.price ?? "").replace(",", ".")); return Number.isFinite(v) && v > 0 ? v : null; };
/** Price shown and counted for a card: its own selling price first, else the Cardmarket trend. */
const itemPrice = (it) => { const o = ownPrice(it); if (o != null) return { lo: o, hi: o, own: true }; const p = cmPrice(it.cm); return p ? { ...p, own: false } : null; };
const priceHtml = (it) => {
  const p = itemPrice(it);
  if (!p) return `<span class="price range">—</span>`;
  if (p.own) {
    // arrow: green ↑ when the market trend is above your price (you could ask more), red ↓ when below
    const m = cmPrice(it.cm), cote = m && m.lo === m.hi ? m.lo : null;
    let arrow = "";
    if (cote != null && Math.abs(cote - p.lo) >= 0.01) {
      const up = cote > p.lo, pct = Math.round(((cote - p.lo) / p.lo) * 100);
      arrow = `<span class="trend ${up ? "up" : "down"}" title="Cote Cardmarket ${eur(cote)} (${pct > 0 ? "+" : ""}${pct} % par rapport à ton prix)" aria-label="${up ? "Cote au-dessus de ton prix" : "Cote en dessous de ton prix"}">${ico(up ? "up" : "down")}</span>`;
    }
    return `<span class="price own" title="Ton prix de vente">${arrow}${esc(eur(p.lo))}</span>`;
  }
  return p.lo === p.hi ? `<span class="price" title="Prix moyen 1 jour Cardmarket">${esc(eur(p.lo))}</span>` : `<span class="price range" title="Plusieurs versions possibles">${num(p.lo)}–${num(p.hi)} €</span>`;
};
/** Line in the detail panel: Cardmarket trend next to the own price. */
function marketLine(it) {
  const p = cmPrice(it.cm);
  if (!p) return "";
  const t = p.lo === p.hi ? eur(p.lo) : `${num(p.lo)}–${num(p.hi)} €`;
  const o = ownPrice(it);
  let diff = "";
  if (o != null && p.lo === p.hi && Math.abs(p.lo - o) >= 0.01) {
    const pct = Math.round(((p.lo - o) / o) * 100);
    diff = ` <span class="diff ${pct > 0 ? "up" : "down"}">${pct > 0 ? "▲ +" : "▼ "}${pct} %</span>`;
  }
  const low = cmLow(it.cm);
  return `<p class="full muted small market-line">Cardmarket : ${low != null ? `De <strong>${esc(eur(low))}</strong> · ` : ""}1 jour <strong>${esc(t)}</strong>${o != null ? ` · ton prix : <strong>${esc(eur(o))}</strong>${diff}` : ""}</p>`;
}
const ico = (id) => `<svg class="ico"><use href="#i-${id}"/></svg>`;
/** YGOPRODeck id of the item's card (its thumbnail is img/<id>.webp). */
function cardImgId(it) {
  if (!DATA) return 0;
  const c = DATA.cards[it.card];
  if (c && c[0] === it.nameEN && c[2]) return c[2];
  const list = DATA.prints[it.key] || [];
  const e = list.find((x) => DATA.cards[x[0]][0] === it.nameEN) || list[0];
  return e ? DATA.cards[e[0]][2] || 0 : 0;
}
/** First photo taken of this card line, if it is on this phone. */
const itemPhoto = (it) => { if (!it.photos?.length || !photoCache) return null; for (const id of it.photos) { const p = photoCache.find((x) => x.id === id); if (p) return p; } return null; };
/** Riftbound picture of the item's card (resized by the image server). */
function rbImg(it) {
  const g = gameOf(it), D = dataFor(g); if (!D) { ensureGame(g); return ""; } // e.g. Pokémon cards synced from another device
  // the database is rebuilt every night and its card numbers can move: trust the stored number only when that
  // card is still one of this code's versions, else take the version of the same name and rarity (then name, then first)
  const list = D.prints[it.key] || [];
  const e = list.find((x) => x[0] === it.card && D.cards[x[0]][0] === it.nameEN)
    || list.find((x) => D.cards[x[0]][0] === it.nameEN && x[2] === it.rarity && D.cards[x[0]][2])
    || list.find((x) => D.cards[x[0]][0] === it.nameEN && D.cards[x[0]][2]) || list.find((x) => D.cards[x[0]][2]);
  const c = e && D.cards[e[0]];
  return c && c[2] ? GAMES[g].img(D.img + c[2]) : "";
}
const thumb = (it, big = false) => {
  const ph = itemPhoto(it);
  if (isSealed(it)) {
    if (!SEALED[gameOf(it)]) ensureSealed(gameOf(it)); // prices of the products
    return ph ? `<span class="thumb ${big ? "lg" : ""} has-photo"><img src="${blobUrl(ph)}" alt="">${sealedBadge(it)}</span>`
      : `<span class="thumb ${big ? "lg" : ""} sealed-th">${sealedLogo(it)}${sealedBadge(it)}</span>`;
  }
  if (!ph && gameOf(it) !== "ygo") { const u = rbImg(it); return `<span class="thumb ${big ? "lg" : ""}">${u ? `<img src="${esc(u)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}${rarBadge(it.rarity)}</span>`; }
  // print chosen by default (artwork recognised, code unread): to check
  const edq = it.edGuess || versionTodo(it) ? `<span class="rar r-q ed-q" title="Édition à vérifier">Éd ?</span>` : "";
  if (ph) return `<span class="thumb ${big ? "lg" : ""} has-photo"><img src="${blobUrl(ph)}" alt="">${rarBadge(it.rarity)}${edq}<span class="cam-badge">${ico("camera")}${it.photos.length > 1 ? it.photos.length : ""}</span></span>`;
  const id = cardImgId(it);
  return `<span class="thumb ${big ? "lg" : ""}">${id ? `<img src="img/${id}.webp" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : ""}${rarBadge(it.rarity)}${edq}</span>`;
};

function renderLast() {
  const box = $("last");
  const it = lastAdded && items.find((x) => x.id === lastAdded.id);
  if (!it) { box.hidden = true; return; }
  const fresh = box.dataset.id !== it.id + ":" + it.qty;
  box.dataset.id = it.id + ":" + it.qty;
  box.hidden = false; box.className = "last" + (it.rarity ? "" : " todo") + (fresh ? " enter" : "");
  box.innerHTML = `
    <div class="last-top">
      ${thumb(it, true)}
      <div class="last-main">
        <span class="eyebrow">${isSealed(it) ? "Dernier ajout" : "Dernière carte"}${it.qty > 1 ? ` · ×${it.qty}` : ""}</span>
        <span class="name">${esc(it.nameFR)}</span>
        <span class="meta">${isSealed(it) ? metaHtml(it) : `<span class="code">${esc(it.code)}</span><span class="last-set"> · ${esc(it.set)}</span>`}</span>
        ${(() => { const s = stockOf(it); return s ? `<span class="stock-pill">${ico("stack")} Déjà ${s.n} en stock${s.lang && s.lang !== s.n ? ` (${s.lang} ${LANG_SHORT[it.lang] || ""})` : ""}</span>` : ""; })()}
      </div>
      ${priceHtml(it)}
    </div>
    ${it.cands.length > 1 ? `${it.rarity ? "" : `<span class="ask">Quelle rareté ?</span>`}
      <div class="chips">${it.cands.map((c) => `<button class="chip ${c.rarity === it.rarity ? "on" : ""}" data-rar="${esc(c.rarity)}">${esc(c.rarity)}</button>`).join("")}</div>` : ""}
    ${versionChips(it)}
    <div class="actions">
      ${gameOf(it) !== "ygo" ? "" : `<button class="chip ${it.firstEd ? "on" : ""}" data-act="ed" aria-pressed="${it.firstEd}" aria-label="1re édition" title="1re édition">1re éd.</button>`}
      ${foilBtn(it)}
      <button class="chip" data-act="plus" aria-label="Ajouter un exemplaire">${ico("plus")} 1</button>
      <button class="chip" data-act="undo" aria-label="Annuler le dernier ajout" title="Annuler">${ico("undo")}</button>
      ${marketLinks(it)}
    </div>`;
}
$("last").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const it = lastAdded && items.find((x) => x.id === lastAdded.id); if (!it) return;
  if (b.dataset.rar) setRarity(it, b.dataset.rar);
  else if (b.dataset.ver) it.cm = Number(b.dataset.ver);
  else if (b.dataset.act === "ed") it.firstEd = !it.firstEd;
  else if (b.dataset.act === "foil") it.foil = !it.foil;
  else if (b.dataset.act === "plus") { it.qty += 1; lastAdded.merged = true; }
  else if (b.dataset.act === "undo") return undoLast();
  saveItems(); renderLast();
});

let filter = "all", sortBy = "recent", query = "", openId = null;
let listMode = "session", selecting = false; const selected = new Set();
const PAGE = 150; let showMax = PAGE; // long lists are drawn 150 lines at a time
const fold = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "");
const unitPrice = (it) => { const p = itemPrice(it); return p ? (p.lo + p.hi) / 2 : -1; };
const rarClass = (r) => (RAR[r] || [null, "r-c"])[1];

/* ----- my Cardmarket stock (imported CSV, kept on this device) ----- */
let STOCK = store.get("cs-stock", null);
/* Cardmarket product id of each print + rarity, learned from the Cardmarket exports imported here (stock in
   Réglages, or a CSV imported as a session). The public Cardmarket catalogue names all versions of a card the
   same ("A Case for K9" ×4) and has no rarity, so it cannot tell them apart; the exports can
   ("A Case for K9" (V.1 - Super Rare) = 837591). Kept on this phone, added to at each import. */
let CMIDS = store.get("cs-cmids", {});
function learnCmIds(rows, col) {
  let n = 0;
  for (const r of rows) {
    const id = parseInt(r[col.id], 10), set = r[col.set], cn = r[col.cn], rar = r[col.rar];
    if (!id || !set || !cn || !rar) continue;
    const k = stockKey(set, cn, rar);
    if (CMIDS[k] !== id) { CMIDS[k] = id; n++; }
  }
  if (n) store.set("cs-cmids", CMIDS);
  return n;
}
const stockKey = (setCode, cn, rarity) => `${String(setCode).toUpperCase().replace(/-[A-Z]$/, "")}-${cn}|${rarity}`;
function stockOf(it) {
  if (!STOCK) return null;
  const e = (typeof it.cm === "number" && it.cm && STOCK.byId[it.cm]) || (it.rarity && STOCK.byKey[stockKey(it.prefix, it.cn, it.rarity)]);
  return e ? { n: e.n, lang: e.lang[it.lang] || 0 } : null;
}
function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === "," || c === ";") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x !== ""));
}
function importStock(text) {
  const rows = parseCsv(text.replace(/^﻿/, ""));
  const head = (rows.shift() || []).map((h) => h.trim());
  const col = (n) => head.indexOf(n);
  const ci = { id: col("cardmarketId"), qty: col("quantity"), set: col("setCode"), cn: col("cn"), lang: col("language"), rar: col("rarity") };
  if (ci.id < 0 || ci.qty < 0) throw new Error("format");
  const byId = {}, byKey = {}; let n = 0;
  const add = (map, k, qty, lang) => { const e = map[k] || (map[k] = { n: 0, lang: {} }); e.n += qty; e.lang[lang] = (e.lang[lang] || 0) + qty; };
  for (const r of rows) {
    const qty = parseInt(r[ci.qty], 10) || 0; if (!qty) continue;
    const lang = r[ci.lang] || "";
    if (r[ci.id]) add(byId, r[ci.id], qty, lang);
    if (ci.set >= 0 && ci.cn >= 0 && ci.rar >= 0 && r[ci.set]) add(byKey, stockKey(r[ci.set], r[ci.cn], r[ci.rar]), qty, lang);
    n += qty;
  }
  STOCK = { at: Date.now(), lines: rows.length, cards: n, byId, byKey };
  if (!store.set("cs-stock", STOCK)) throw new Error("storage");
  if (ci.set >= 0 && ci.cn >= 0 && ci.rar >= 0) learnCmIds(rows, ci);
}
function renderStockInfo() {
  $("stockClear").hidden = !STOCK;
  $("stockLabel").firstChild.textContent = STOCK ? "Importer un export plus récent" : "Importer mon export (CSV)";
  $("stockInfo").textContent = STOCK
    ? `${STOCK.cards.toLocaleString("fr-FR")} cartes en stock (${STOCK.lines.toLocaleString("fr-FR")} lignes), importé le ${new Date(STOCK.at).toLocaleDateString("fr-FR")}.`
    : "Importe l'export de ton stock pour voir, sur chaque carte scannée, combien tu en as déjà en vente, et pour que tes exports CSV aient l'identifiant Cardmarket exact de chaque version.";
}
$("stockFile").addEventListener("change", async (e) => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  try { importStock(await f.text()); renderStockInfo(); renderList(); renderLast(); toast(`Stock importé : ${STOCK.cards.toLocaleString("fr-FR")} cartes`); }
  catch (err) { toast(err.message === "format" ? "Ce fichier n'est pas un export de stock Cardmarket (colonne cardmarketId absente)." : "Import impossible : fichier trop gros pour cet appareil."); }
});
$("stockClear").addEventListener("click", () => { STOCK = null; try { localStorage.removeItem("cs-stock"); } catch {} renderStockInfo(); renderList(); renderLast(); toast("Stock retiré"); });
const stockTag = (it) => { const s = stockOf(it); return s ? `<span class="tag stock" title="Déjà dans ton stock Cardmarket">stock ${s.n}</span>` : ""; };

/* ----- "Ma collection": every session merged, one line per card version and language ----- */
// A card with its own price (imported from a Cardmarket CSV, or typed in) stays on its own line, with that price;
// scanned copies (no price of their own) are grouped apart and show the Cardmarket price.
const colKey = (it) => [gameOf(it), typeof it.cm === "number" && it.cm ? it.cm : it.key, it.rarity, it.lang, it.firstEd, !!it.foil, ownPrice(it) ?? ""].join("|");
function collection() {
  const map = new Map();
  for (const s of sessions) for (const it of s.items) {
    const k = colKey(it);
    let e = map.get(k);
    if (!e) { e = { ...it, id: "col:" + k, qty: 0, createdAt: 0, sessionsIn: [] }; map.set(k, e); }
    else mergePhotos(e, it); // the collection line shows the pictures from every session
    e.qty += it.qty; e.createdAt = Math.max(e.createdAt, it.createdAt || 0);
    const si = e.sessionsIn.find((x) => x.s === s); if (si) si.qty += it.qty; else e.sessionsIn.push({ s, qty: it.qty });
  }
  return [...map.values()];
}
/* ----- one game at a time in the lists (logos above the list): the numbers and the CSV export follow it ----- */
let listGame = GAMES[settings.listGame] ? settings.listGame : "all";
const listSource = () => { const src = listMode === "collection" ? collection() : items; return listGame === "all" ? src : src.filter((it) => gameOf(it) === listGame); };
function renderListGames() {
  const all = listMode === "collection" ? collection() : items, n = {};
  for (const it of all) n[gameOf(it)] = (n[gameOf(it)] || 0) + it.qty;
  $("listGames").querySelectorAll("[data-lgame]").forEach((b) => {
    const g = b.dataset.lgame; b.classList.toggle("on", g === listGame);
    const c = n[g] || 0; b.dataset.count = g === "all" || !c ? "" : c >= 10000 ? Math.floor(c / 1000) + "k" : c >= 1000 ? (c / 1000).toFixed(1).replace(".", ",") + "k" : String(c);
    b.classList.toggle("empty", g !== "all" && !n[g]);
  });
  $("listGames").hidden = listMode === "history";
}
$("listGames").addEventListener("click", (e) => {
  const b = e.target.closest("[data-lgame]"); if (!b || b.dataset.lgame === listGame) return;
  listGame = b.dataset.lgame; settings.listGame = listGame; store.set("cs-settings", settings);
  selected.clear(); showMax = PAGE; renderList();
});

function visibleItems(list) {
  const q = fold(query);
  let out = list.filter((it) => {
    if (q && !fold(`${it.nameFR} ${it.nameEN} ${it.code} ${it.set}`).includes(q)) return false;
    if (filter === "todo") return !it.rarity;
    if (filter === "gem") return !!gemPrice(it);
    if (filter === "instock") return !!stockOf(it);
    if (filter === "photo") return !!it.photos?.length;
    if (filter.startsWith("game:")) return gameOf(it) === filter.slice(5);
    if (filter === "notstock") return !stockOf(it);
    if (filter.startsWith("rar:")) return it.rarity && rarClass(it.rarity) === filter.slice(4);
    if (filter.startsWith("lang:")) return it.lang === filter.slice(5);
    return true;
  });
  const by = {
    recent: listMode === "collection" ? (a, b) => b.createdAt - a.createdAt : null,
    priceDesc: (a, b) => unitPrice(b) - unitPrice(a),
    priceAsc: (a, b) => (unitPrice(a) < 0) - (unitPrice(b) < 0) || unitPrice(a) - unitPrice(b),
    name: (a, b) => a.nameFR.localeCompare(b.nameFR, "fr"),
    set: (a, b) => a.set.localeCompare(b.set, "fr") || a.code.localeCompare(b.code),
  }[sortBy];
  if (by) out = [...out].sort(by);
  return out;
}
function renderList() {
  const curTotal0 = items.reduce((n, x) => n + x.qty, 0);
  $("tabCount").textContent = curTotal0; $("tabCount").classList.toggle("zero", !curTotal0);
  const hist = listMode === "history";
  $("view-list").classList.toggle("hist", hist); $("history").hidden = !hist;
  if (hist) { selecting = false; renderBulkBar(); renderHistory(); return; }
  const coll = listMode === "collection";
  renderListGames();
  const src = listSource();
  const total = src.reduce((n, x) => n + x.qty, 0);
  let value = 0, priced = 0;
  for (const x of src) { const p = itemPrice(x); if (p && p.lo === p.hi) { value += p.lo * x.qty; priced += x.qty; } }
  const ownN = src.reduce((n, x) => n + (ownPrice(x) != null ? x.qty : 0), 0);
  const todo = src.filter((x) => !x.rarity).length;
  const curTotal = items.reduce((n, x) => n + x.qty, 0);
  $("tabCount").textContent = curTotal; $("tabCount").classList.toggle("zero", !curTotal);
  $("sessionTitle").closest(".title-box").hidden = coll; $("collTitle").hidden = !coll;
  $("selectBtn").querySelector("span").textContent = selecting ? "Terminer" : "Sélectionner";
  if (!coll && document.activeElement !== $("sessionTitle")) { $("sessionTitle").value = current.name; growTitle(); }
  $("sessionDates").hidden = coll; $("switchSessionBtn").hidden = coll;
  if (!coll) {
    const fmt = (t, o) => new Date(t).toLocaleString("fr-FR", o);
    const lastScan = items.reduce((m, x) => Math.max(m, x.createdAt || 0), 0);
    $("sessionDates").textContent = `Commencée le ${fmt(current.createdAt, { weekday: "long", day: "numeric", month: "long" })} à ${fmt(current.createdAt, { hour: "2-digit", minute: "2-digit" })}`
      + (lastScan ? ` · dernier ajout le ${fmt(lastScan, { day: "numeric", month: "short" })} à ${fmt(lastScan, { hour: "2-digit", minute: "2-digit" })}` : "");
  }
  $("wipeBtn").hidden = !src.length;
  $("wipeBtn").querySelector("span").textContent = wipeArmed ? (coll ? "Confirmer : tout supprimer ?" : "Confirmer : vider la session ?") : (coll ? `Tout supprimer (${total} carte${total > 1 ? "s" : ""}, toutes sessions)` : "Vider cette session");
  $("statCards").textContent = total;
  $("statValue").textContent = priced ? eur(value).replace(/\s?€/, " €") : "—";
  $("statValueL").textContent = (ownN && ownN >= total * 0.5 ? "valeur (tes prix)" : "cote estimée") + (priced && priced < total ? ` ${priced}/${total}` : "");
  $("statTodo").textContent = todo; $("statTodoBox").classList.toggle("has", todo > 0);
  fitText();
  $("exportNote").hidden = !todo;
  $("exportNote").textContent = `${todo} carte${todo > 1 ? "s" : ""} sans rareté : choisis-la pour qu'elle${todo > 1 ? "s soient exportées" : " soit exportée"}.`;
  const shown = visibleItems(src);
  $("listCount").hidden = shown.length === src.length || !src.length;
  $("listCount").textContent = shown.length ? `${shown.length} ligne${shown.length > 1 ? "s" : ""} sur ${src.length} affichée${shown.length > 1 ? "s" : ""}` : "Aucune carte ne correspond.";
  $("empty").hidden = src.length > 0;
  $("empty").querySelector("p").textContent = coll ? "Ta collection est vide." : "Aucune carte dans cette session.";
  $("view-list").classList.toggle("selecting", selecting);
  renderInsights(src, coll);
  renderBulkBar();
  $("moreBtn").hidden = shown.length <= showMax;
  $("moreBtn").textContent = `Afficher ${Math.min(PAGE, shown.length - showMax)} de plus (${shown.length - showMax} restantes)`;
  $("list").innerHTML = shown.slice(0, showMax).map((it) => {
    const isNew = !coll && Date.now() - it.createdAt < 1500, open = openId === it.id && !selecting, sel = selected.has(it.id);
    return `<div class="item ${it.rarity ? "" : "todo"} ${isNew ? "enter" : ""} ${sel ? "selected" : ""}" data-id="${esc(it.id)}">
      <button class="row-main" data-act="${selecting ? "pick" : "toggle"}" aria-expanded="${open}" ${selecting ? `aria-pressed="${sel}"` : ""}>
        ${selecting ? `<span class="pick" aria-hidden="true">${sel ? ico("check") : ""}</span>` : ""}
        ${thumb(it)}
        <span class="row-text">
          <span class="name">${esc(it.nameFR)}</span>
          <span class="meta">${metaHtml(it)}</span>
        </span>
        <span class="row-side">
          ${priceHtml(it)}
          <span class="tags">${gemPrice(it) ? `<span class="tag gem" title="Pépite">${ico("gem")}</span>` : ""}${stockTag(it)}${it.qty > 1 ? `<span class="tag qty">×${it.qty}</span>` : ""}${it.firstEd ? `<span class="tag ed">1re</span>` : ""}${it.foil ? `<span class="tag ed">Foil</span>` : ""}<span class="tag">${LANG_SHORT[it.lang] || ""}</span>${coll || isSealed(it) ? "" : `<span class="tag">${esc(it.condition)}</span>`}</span>
        </span>
      </button>
      ${open && !coll ? editPanel(it) : ""}
    </div>`;
  }).join("");
}
/** Second line of a row: "MP20-FR167 · set", or for a sealed product "Display · Règne de Glace". */
const metaHtml = (it) => isSealed(it)
  ? `${esc(SEALED_TYPES[it.sealed]?.[0] || "Scellé")}${it.set && it.set !== SEALED_TYPES[it.sealed]?.[0] && it.set !== it.code.replace("-", "") ? ` · ${esc(it.set)}` : ""}${it.code ? ` · <span class="code">${esc(it.code)}</span>` : ""}`
  : `<span class="code">${esc(it.code)}</span> · ${esc(it.set)}`;
/** Sealed product: language, price, comment, own photo (shown in the list instead of the expansion logo). */
function sealedPanel(it) {
  return `<div class="edit">
    <label>Langue<select data-f="lang">${LANGS.map((l) => `<option value="${l}" ${l === it.lang ? "selected" : ""}>${LANG_SHORT[l]}</option>`).join("")}</select></label>
    <label>Prix de vente<input data-f="price" inputmode="decimal" placeholder="€" value="${esc(it.price)}"></label>
    <label class="full">Commentaire<input data-f="comment" placeholder="—" value="${esc(it.comment)}"></label>
    ${it.nameFR !== it.nameEN ? `<p class="full muted small">Cardmarket : ${esc(it.nameEN)}</p>` : ""}
    ${photoStrip(it)}
    ${marketLine(it)}
    <p class="full muted small scanned">Ajouté le ${new Date(it.createdAt).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })} à ${new Date(it.createdAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</p>
    <div class="edit-row full">
      <span class="qty"><button data-act="minus" aria-label="Retirer un exemplaire">${ico("minus")}</button><span>${it.qty}</span><button data-act="plus" aria-label="Ajouter un exemplaire">${ico("plus")}</button></span>
      <button class="chip" data-act="ownphoto" aria-label="Ajouter ta photo du produit">${ico("camera")} Photo</button>
      ${marketLinks(it)}
      <button class="del" data-act="del" aria-label="Supprimer">${ico("trash")}</button>
    </div>
  </div>`;
}
function editPanel(it) {
  if (isSealed(it)) return sealedPanel(it);
  return `<div class="edit">
    ${it.cands.length > 1 ? `<label class="full">Rareté<select data-f="rarity">${it.rarity ? "" : `<option value="">À choisir…</option>`}${it.cands.map((c) => `<option ${c.rarity === it.rarity ? "selected" : ""}>${esc(c.rarity)}</option>`).join("")}</select></label>` : ""}
    ${(() => { const row = versionRow(it); if (!row) return ""; const l = versionLabels(row);
      return `<label class="full">Version<select data-f="ver">${versionTodo(it) ? `<option value="">À choisir…</option>` : ""}${row[3].map((id, i) => `<option value="${id}" ${it.cm === id ? "selected" : ""}>${esc(l[i])}${cmPrice(id) ? ` · ${esc(pricePlain(cmPrice(id)))}` : ""}</option>`).join("")}</select></label>`; })()}
    <label>État<select data-f="condition">${COND.map((c) => `<option ${c === it.condition ? "selected" : ""}>${c}</option>`).join("")}</select></label>
    <label>Langue<select data-f="lang">${LANGS.map((l) => `<option value="${l}" ${l === it.lang ? "selected" : ""}>${LANG_SHORT[l]}</option>`).join("")}</select></label>
    <label>Prix de vente<input data-f="price" inputmode="decimal" placeholder="€" value="${esc(it.price)}"></label>
    <label>Commentaire<input data-f="comment" placeholder="—" value="${esc(it.comment)}"></label>
    ${stockLine(it)}
    ${photoStrip(it)}
    ${marketLine(it)}
    <p class="full muted small scanned">Scannée le ${new Date(it.createdAt).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })} à ${new Date(it.createdAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</p>
    <div class="edit-row full">
      <span class="qty"><button data-act="minus" aria-label="Retirer un exemplaire">${ico("minus")}</button><span>${it.qty}</span><button data-act="plus" aria-label="Ajouter un exemplaire">${ico("plus")}</button></span>
      ${gameOf(it) === "rb" ? "" : `<button class="chip ${it.firstEd ? "on" : ""}" data-act="ed" aria-pressed="${it.firstEd}">1re édition</button>`}
      ${foilBtn(it)}
      ${marketLinks(it)}
      <button class="del" data-act="del" aria-label="Supprimer">${ico("trash")}</button>
    </div>
  </div>`;
}
function photoStrip(it) {
  const ps = (it.photos || []).map((id) => photoCache?.find((p) => p.id === id)).filter(Boolean);
  return ps.length ? `<div class="full photo-strip">${ps.map((p) => `<button type="button" class="ps" data-act="photo" data-photo="${p.id}"><img src="${blobUrl(p)}" alt="Photo"></button>`).join("")}</div>` : "";
}
function stockLine(it) {
  const s = stockOf(it);
  return s ? `<p class="stock-line full">${ico("stack")} Déjà <strong>${s.n}</strong> dans ton stock Cardmarket${s.lang && s.lang !== s.n ? `, dont ${s.lang} en ${LANG_SHORT[it.lang] || ""}` : ""}.</p>` : "";
}
const itemOf = (el) => items.find((x) => x.id === el.closest("[data-id]")?.dataset.id);
$("list").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-act]"); if (!b) return;
  const a = b.dataset.act, rowId = b.closest("[data-id]")?.dataset.id;
  if (a === "toggle" && listMode === "collection") { openCardPage(rowId); return; }
  if (a === "toggle") { openId = openId === rowId ? null : rowId; renderList(); return; }
  if (a === "pick") { selected.has(rowId) ? selected.delete(rowId) : selected.add(rowId); renderList(); return; }
  if (a === "photo") { openViewer(photoCache.findIndex((p) => p.id === b.dataset.photo)); return; }
  const it = itemOf(b); if (!it) return;
  if (a === "ownphoto") { pickOwnPhoto(it); return; }
  if (a === "plus") it.qty += 1;
  else if (a === "minus") { if (it.qty <= 1) return; it.qty -= 1; }
  else if (a === "ed") it.firstEd = !it.firstEd;
  else if (a === "foil") it.foil = !it.foil;
  else if (a === "del") { items = items.filter((x) => x !== it); openId = null; toast(`${it.nameFR} retirée`); }
  saveItems(); renderLast();
});
$("list").addEventListener("change", (e) => {
  const f = e.target.dataset.f; const it = itemOf(e.target); if (!f || !it) return;
  if (f === "rarity") setRarity(it, e.target.value);
  else if (f === "ver") { if (e.target.value) it.cm = Number(e.target.value); }
  else if (f === "price") it.price = e.target.value.trim().replace(",", ".");
  else it[f] = e.target.value.trim();
  saveItems(); renderLast();
});
let searchT;
$("listSearch").addEventListener("input", (e) => { clearTimeout(searchT); searchT = setTimeout(() => { query = e.target.value; showMax = PAGE; renderList(); }, 120); });
$("listSort").addEventListener("change", (e) => { sortBy = e.target.value; showMax = PAGE; renderList(); });
$("listFilter").addEventListener("change", (e) => { filter = e.target.value; showMax = PAGE; renderList(); });
$("moreBtn").addEventListener("click", () => { showMax += PAGE; renderList(); });
$("statTodoBox").addEventListener("click", () => { filter = filter === "todo" ? "all" : "todo"; $("listFilter").value = filter; renderList(); });
const LIST_MODE_NAMES = { session: "Session", collection: "Ma Collection", history: "Historique" };
function setListMode(m) {
  listMode = m; openId = null; selecting = false; selected.clear(); showMax = PAGE;
  setListHub(false); $("listModeName").textContent = LIST_MODE_NAMES[m] || "";
  renderList(); window.scrollTo(0, 0);
}
/** "Liste" page: 3 big buttons (Sessions / Ma Collection / Historique) before the list itself. */
function setListHub(on) {
  $("view-list").classList.toggle("hub", on);
  if (on) {
    selecting = false; selected.clear(); renderBulkBar();
    const n = items.reduce((t, x) => t + x.qty, 0), coll = collection().reduce((t, x) => t + x.qty, 0);
    $("hubSessionSub").textContent = `« ${current.name} » · ${n} carte${n > 1 ? "s" : ""}`;
    $("hubCollSub").textContent = `${coll} carte${coll > 1 ? "s" : ""} au total`;
    $("hubHistSub").textContent = `${sessions.length} session${sessions.length > 1 ? "s" : ""}`;
    window.scrollTo(0, 0);
  }
}
$("listHub").addEventListener("click", (e) => { const b = e.target.closest("[data-mode]"); if (b) setListMode(b.dataset.mode); });
$("listBackBtn").addEventListener("click", () => setListHub(true));
/** From "Ma collection": open the session and scroll to (and unfold) that card. */
function openCardInSession(s, key) {
  listMode = "session"; switchSession(s); setListMode("session");
  const card = key.split("|").slice(0, 2).join("|");
  const target = items.find((x) => colKey(x) === key) || items.find((x) => colKey(x).startsWith(card + "|")); if (!target) return;
  if (!visibleItems(listSource()).includes(target)) {
    query = ""; $("listSearch").value = ""; filter = "all"; $("listFilter").value = "all";
    if (listGame !== "all" && gameOf(target) !== listGame) listGame = "all";
  }
  const idx = visibleItems(listSource()).indexOf(target);
  if (idx >= showMax) showMax = Math.ceil((idx + 1) / PAGE) * PAGE;
  openId = target.id; renderList();
  const row = $("list").querySelector(`[data-id="${CSS.escape(target.id)}"]`); if (!row) return;
  // on phones a scroll made in the same frame as the re-render can be lost: do it again once laid out
  const go = () => { if (!row.isConnected) return; const r = row.getBoundingClientRect(); window.scrollTo(0, Math.max(0, window.scrollY + r.top - Math.max(80, (innerHeight - r.height) / 3))); };
  go(); requestAnimationFrame(() => requestAnimationFrame(go)); setTimeout(go, 250);
  row.classList.add("flash"); setTimeout(() => row.classList.remove("flash"), 1600);
}

/* ----- product page (from "Ma collection"): one card on its own page, same edits as in a session ----- */
let cardPg = null, collScroll = 0;
function openCardPage(colId) {
  const key = colId.slice(4);
  const s = sessions.find((x) => x === current && x.items.some((y) => colKey(y) === key)) || sessions.find((x) => x.items.some((y) => colKey(y) === key));
  if (!s) return;
  collScroll = window.scrollY;
  cardPg = { sid: s.id, id: s.items.find((y) => colKey(y) === key).id, key };
  showView("card"); renderCardPage();
}
function cardCtx() { const s = sessions.find((x) => x.id === cardPg?.sid); return { s, it: s?.items.find((x) => x.id === cardPg.id) }; }
function closeCardPage() {
  cardPg = null; showView("list", true); renderList();
  window.scrollTo(0, collScroll); requestAnimationFrame(() => window.scrollTo(0, collScroll));
}
function renderCardPage() {
  const { s, it } = cardCtx();
  if (!it) { closeCardPage(); return; }
  cardPg.key = colKey(it);
  const copies = sessions.map((x) => ({ s: x, it: x.items.find((y) => colKey(y) === cardPg.key) })).filter((x) => x.it);
  const total = copies.reduce((n, x) => n + x.it.qty, 0);
  $("cardPage").innerHTML = `
    <div class="card-hero">
      ${thumb(it, true)}
      <div class="card-hero-txt">
        <h1 class="card-name">${esc(it.nameFR)}</h1>
        <span class="meta">${metaHtml(it)}</span>
        ${it.nameEN && it.nameEN !== it.nameFR ? `<span class="muted small">${esc(it.nameEN)}</span>` : ""}
        <span class="tags">${it.rarity ? `<span class="tag">${esc(it.rarity)}</span>` : `<span class="tag warn">Rareté à choisir</span>`}${gemPrice(it) ? `<span class="tag gem" title="Pépite">${ico("gem")}</span>` : ""}</span>
      </div>
      ${priceHtml(it)}
    </div>
    <p class="muted small card-count">${total} exemplaire${total > 1 ? "s" : ""} dans ta collection${copies.length > 1 ? `, réparti${total > 1 ? "s" : ""} dans ${copies.length} sessions` : ""}</p>
    ${copies.length > 1 ? `<div class="chips card-sess">${copies.map((o) => `<button class="chip ${o.s === s ? "on" : ""}" data-act="csess" data-sid="${o.s.id}">${esc(o.s.name)} · ×${o.it.qty}</button>`).join("")}</div>` : ""}
    <div class="item card-item ${it.rarity ? "" : "todo"}" data-id="${esc(it.id)}">${editPanel(it)}</div>
    <button class="btn sess-link" data-act="opensession" type="button">${ico("stack")}<span>Session « ${esc(s.name)} »</span>${ico("chev")}</button>`;
}
/** Run an edit in the card's own session (it may not be the current one), then save it. */
function cardEdit(fn) {
  const { s, it } = cardCtx(); if (!it) return;
  const cur = current; current = s; items = s.items;
  try { fn(it); } finally { s.items = items; current = cur; items = cur.items; }
  if (lastAdded && !items.some((x) => x.id === lastAdded.id)) lastAdded = null;
  saveSession(s); renderLast(); renderCardPage();
}
$("cardPage").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-act]"); if (!b || !cardPg) return;
  const a = b.dataset.act, { s, it } = cardCtx(); if (!it) return;
  if (a === "csess") { const o = sessions.find((x) => x.id === b.dataset.sid), c = o?.items.find((y) => colKey(y) === cardPg.key); if (c) { cardPg.sid = o.id; cardPg.id = c.id; renderCardPage(); } return; }
  if (a === "photo") { openViewer(photoCache.findIndex((p) => p.id === b.dataset.photo)); return; }
  if (a === "ownphoto") { pickOwnPhoto(it, s); return; }
  if (a === "opensession") { const key = colKey(it); cardPg = null; showView("list", true); openCardInSession(s, key); return; }
  if (a === "del") { toast(`${it.nameFR} retirée`); cardEdit(() => { items = items.filter((x) => x !== it); }); return; }
  cardEdit(() => {
    if (a === "plus") it.qty += 1;
    else if (a === "minus") { if (it.qty > 1) it.qty -= 1; }
    else if (a === "ed") it.firstEd = !it.firstEd;
    else if (a === "foil") it.foil = !it.foil;
  });
});
$("cardPage").addEventListener("change", (e) => {
  const f = e.target.dataset.f; if (!f || !cardPg) return;
  cardEdit((it) => {
    if (f === "rarity") {
      setRarity(it, e.target.value);
      if (!items.includes(it)) { const twin = items.find((x) => mergeKey(x) === mergeKey(it)); if (twin) cardPg.id = twin.id; }
    } else if (f === "ver") { if (e.target.value) it.cm = Number(e.target.value); }
    else if (f === "price") it.price = e.target.value.trim().replace(",", ".");
    else it[f] = e.target.value.trim();
  });
});
$("cardBackBtn").addEventListener("click", closeCardPage);

/* ----- grouped actions ----- */
$("selectBtn").addEventListener("click", () => { selecting = !selecting; selected.clear(); openId = null; renderList(); });
/** Remove matching cards from every session (used from "Ma collection"). */
function removeFromAllSessions(match) {
  for (const s of sessions) {
    const kept = s.items.filter((it) => !match(it));
    if (kept.length !== s.items.length) { s.items = kept; s.updatedAt = Date.now(); }
  }
  items = current.items;
  if (lastAdded && !items.some((x) => x.id === lastAdded.id)) lastAdded = null;
}
/* ----- "Vider cette session" / "Tout supprimer" ----- */
let wipeArmed = 0;
$("wipeBtn").addEventListener("click", () => {
  const coll = listMode === "collection";
  if (Date.now() - wipeArmed > 4000) { wipeArmed = Date.now(); renderList(); setTimeout(() => { if (wipeArmed && Date.now() - wipeArmed >= 4000) { wipeArmed = 0; renderList(); } }, 4100); return; }
  wipeArmed = 0;
  if (coll) {
    const n = sessions.length;
    const dead = store.get("cs-deleted", []); for (const s of sessions) dead.push({ id: s.id, at: Date.now() }); store.set("cs-deleted", dead);
    sessions = [newSession()]; switchSession(sessions[0]);
    toast(`Tout supprimé (${n} session${n > 1 ? "s" : ""})`);
  } else {
    items = []; lastAdded = null; saveItems(); renderLast(); toast("Session vidée");
  }
});
$("renameBtn").addEventListener("click", () => { const i = $("sessionTitle"); i.focus(); i.select(); });
$("sessionTitle").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
$("sessionTitle").addEventListener("input", growTitle);
/** The session name wraps on as many lines as it needs (never cut). */
function growTitle() { const t = $("sessionTitle"); t.style.height = "auto"; if (t.scrollHeight) t.style.height = t.scrollHeight + 2 + "px"; } // + its 1px borders
/** Numbers that cannot wrap (stat boxes): shrink the font until they fit their box. */
function fitText() {
  for (const el of document.querySelectorAll(".stat-v")) {
    if (!el.offsetParent) continue;
    el.style.fontSize = "";
    let fs = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth + 1 && fs > 9) { fs -= 0.5; el.style.fontSize = fs + "px"; }
  }
}
window.addEventListener("resize", () => { fitText(); growTitle(); });

/* ----- Historique: every session, newest first, grouped by day ----- */
let histRename = null, histDel = null;
function dayLabel(t) {
  const d = new Date(t), today = new Date(); const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(today) - day(d)) / 86400000);
  if (diff === 0) return "Aujourd'hui";
  if (diff === 1) return "Hier";
  return d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}
function renderHistory() {
  const sorted = [...sessions].sort((a, b) => b.createdAt - a.createdAt);
  let html = `<div class="hist-actions"><button class="btn primary" data-h="new">${ico("plus")} Nouvelle session</button><label class="btn" title="Importer un export de stock Cardmarket ou PowerTools">${ico("share")} Importer un CSV<input type="file" id="importCsv" accept=".csv,text/csv" hidden></label></div>`, lastDay = "";
  for (const s of sorted) {
    const day = dayLabel(s.createdAt);
    if (day !== lastDay) { html += `<h3 class="hday">${esc(day.charAt(0).toUpperCase() + day.slice(1))}</h3>`; lastDay = day; }
    const { n, v } = sessionStats(s), cur = s === current;
    const start = new Date(s.createdAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    const lastScan = s.items.reduce((m, x) => Math.max(m, x.createdAt || 0), 0);
    const end = lastScan && lastScan - s.createdAt > 60000 ? ` → ${new Date(lastScan).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : "";
    const thumbs = [...s.items].sort((a, b) => unitPrice(b) - unitPrice(a)).slice(0, 3).map((it) => thumb(it)).join("");
    html += `<div class="hrow ${cur ? "on" : ""}" data-sid="${s.id}">
      ${histRename === s.id
        ? `<form class="hrename" data-h="renameform"><input value="${esc(s.name)}" maxlength="60" aria-label="Nouveau nom"><button class="btn primary small" type="submit">OK</button></form>`
        : `<button class="hopen" data-h="open">
            <span class="hthumbs">${thumbs || `<span class="thumb"></span>`}</span>
            <span class="row-text"><span class="name">${esc(s.name)}</span>
              <span class="meta">${ico("clock")} ${start}${end} · ${n} carte${n > 1 ? "s" : ""}${v ? ` · ≈ ${esc(eur(v))}` : ""}</span></span>
            ${cur ? `<span class="tag qty">en cours</span>` : ""}
          </button>
          <div class="hacts">
            <button class="icon-btn sm" data-h="rename" aria-label="Renommer">${ico("pencil")}</button>
            <button class="icon-btn sm del-ico" data-h="del" aria-label="Supprimer">${histDel === s.id ? "OK ?" : ico("trash")}</button>
          </div>`}
    </div>`;
  }
  $("history").innerHTML = html;
  const inp = $("history").querySelector(".hrename input"); if (inp) { inp.focus(); inp.select(); }
}
$("history").addEventListener("click", (e) => {
  const b = e.target.closest("[data-h]"); if (!b || b.tagName === "FORM") return;
  if (b.dataset.h === "new") { startNewSession(); if (!items.length) setListMode("session"); return; }
  const s = sessions.find((x) => x.id === b.closest("[data-sid]")?.dataset.sid); if (!s) return;
  if (b.dataset.h === "open") { switchSession(s); setListMode("session"); return; }
  if (b.dataset.h === "rename") { histRename = s.id; histDel = null; renderHistory(); return; }
  if (b.dataset.h === "del") {
    if (histDel !== s.id) { histDel = s.id; renderHistory(); setTimeout(() => { if (histDel === s.id) { histDel = null; renderHistory(); } }, 4000); return; }
    histDel = null; deleteSession(s); renderHistory(); toast("Session supprimée");
  }
});
$("history").addEventListener("submit", (e) => {
  e.preventDefault();
  const s = sessions.find((x) => x.id === e.target.closest("[data-sid]")?.dataset.sid);
  const v = e.target.querySelector("input").value.trim();
  histRename = null;
  if (s && v) { s.name = v; s.updatedAt = Date.now(); saveItems(); toast("Session renommée"); }
  renderHistory();
});
function renderBulkBar() {
  const on = selecting && listMode !== "history";
  $("bulkBar").hidden = !on; document.body.classList.toggle("bulk-on", on);
  if (!on) return;
  const n = selected.size, coll = listMode === "collection";
  $("bulkCount").textContent = `${n} sélectionnée${n > 1 ? "s" : ""}`;
  $("bulkBar").querySelectorAll(".bulk-actions button").forEach((b) => { b.disabled = !n; b.hidden = coll && b.dataset.bulk !== "del"; });
  $("bulkBar").querySelector('[data-bulk="all"]').textContent = n && n === visibleItems(listSource()).length ? "Aucune" : "Tout";
}
const picked = () => items.filter((x) => selected.has(x.id));
function openBulk(title, html) { $("bulkTitle").textContent = title; $("bulkBody").innerHTML = html; $("bulkSheet").hidden = false; }
const closeBulk = () => ($("bulkSheet").hidden = true);
function endBulk(msg) { closeBulk(); selected.clear(); saveItems(); renderLast(); if (msg) toast(msg); }
let bulkDelArmed = 0;
$("bulkBar").addEventListener("click", (e) => {
  const b = e.target.closest("[data-bulk]"); if (!b) return;
  const n = selected.size, act = b.dataset.bulk;
  if (act === "done") { selecting = false; selected.clear(); renderList(); return; }
  if (act === "all") { const vis = visibleItems(listSource()); if (n && n === vis.length) selected.clear(); else vis.forEach((x) => selected.add(x.id)); renderList(); return; }
  if (!n) return;
  if (act === "cond") openBulk(`État de ${n} carte${n > 1 ? "s" : ""}`, `<div class="chips big">${COND.map((c) => `<button class="chip" data-set-cond="${c}">${c}</button>`).join("")}</div>`);
  if (act === "comment") openBulk(`Commentaire de ${n} carte${n > 1 ? "s" : ""}`, `<form id="bulkCommentForm" class="acc-form"><input id="bulkComment" placeholder="ex. CM40-01 (vide pour effacer)"><button class="btn primary wide" type="submit">Appliquer</button></form>`);
  if (act === "move") openBulk(`Déplacer ${n} carte${n > 1 ? "s" : ""} vers…`, `<div class="slist">${sessions.filter((s) => s !== current).map((s) => `<button class="sess-link" data-move="${s.id}"><span>${esc(s.name)}</span><span class="muted small">${sessionStats(s).n} cartes</span>${ico("chev")}</button>`).join("")}<button class="btn primary wide" data-move="new">${ico("plus")} Nouvelle session</button></div>`);
  if (act === "del") {
    if (Date.now() - bulkDelArmed > 4000) { bulkDelArmed = Date.now(); b.querySelector("span").textContent = "Confirmer ?"; setTimeout(() => (b.querySelector("span").textContent = "Supprimer"), 4000); return; }
    bulkDelArmed = 0; b.querySelector("span").textContent = "Supprimer";
    if (listMode === "collection") removeFromAllSessions((it) => selected.has("col:" + colKey(it)));
    else items = items.filter((x) => !selected.has(x.id));
    endBulk(`${n} ligne${n > 1 ? "s" : ""} supprimée${n > 1 ? "s" : ""}`);
  }
});
$("bulkClose").addEventListener("click", closeBulk);
$("bulkSheet").addEventListener("click", (e) => {
  if (e.target === $("bulkSheet")) return closeBulk();
  const c = e.target.closest("[data-set-cond]");
  if (c) { picked().forEach((it) => (it.condition = c.dataset.setCond)); return endBulk(`État ${c.dataset.setCond} appliqué`); }
  const m = e.target.closest("[data-move]");
  if (m) {
    let target = sessions.find((s) => s.id === m.dataset.move);
    if (m.dataset.move === "new") { target = newSession(); sessions.unshift(target); }
    if (!target) return;
    const moving = picked();
    for (const it of moving) {
      const twin = target.items.find((x) => mergeKey(x) === mergeKey(it));
      if (twin) { twin.qty += it.qty; mergePhotos(twin, it); } else target.items.unshift(it);
    }
    target.updatedAt = Date.now();
    items = items.filter((x) => !selected.has(x.id));
    if (lastAdded && selected.has(lastAdded.id)) lastAdded = null;
    endBulk(`${moving.length} carte${moving.length > 1 ? "s" : ""} déplacée${moving.length > 1 ? "s" : ""} vers « ${target.name} »`);
  }
});
$("bulkSheet").addEventListener("submit", (e) => {
  if (e.target.id !== "bulkCommentForm") return;
  e.preventDefault();
  const v = $("bulkComment").value.trim();
  picked().forEach((it) => (it.comment = v));
  endBulk(v ? "Commentaire appliqué" : "Commentaires effacés");
});

/* ----- import a Cardmarket / PowerTools stock export as a new session ----- */
const cleanCmName = (n) => String(n || "").replace(/\s*\(V\.\d+[^)]*\)\s*$/, "").replace(/^"+|"+$/g, "").trim();
function itemFromCsv(r) {
  const setCode = String(r.setCode || "").toUpperCase().replace(/-[A-Z]$/, ""), cn = String(r.cn || "").trim();
  const key = `${setCode}-${cn}`;
  const lang = LANGS.includes(r.language) ? r.language : settings.lang;
  const cmId = parseInt(r.cardmarketId, 10) || 0;
  const it = {
    id: uid(), createdAt: Date.parse(r.listedAt) || Date.now(), key, code: `${setCode}-${REGION_OF[lang] || "EN"}${cn}`, prefix: setCode, cn,
    lang, firstEd: String(r.isFirstEd).toLowerCase() === "true", ...(String(r.isFoil).toLowerCase() === "true" ? { foil: true } : {}), condition: COND.includes(r.condition) ? r.condition : "NM",
    comment: r.comment || "", qty: parseInt(r.quantity, 10) || 1, price: String(r.price || "").replace(",", "."), cands: [],
  };
  const cands = DATA?.prints[key] ? candidatesFor(key) : [];
  const c = cands.find((x) => (Array.isArray(x.cm) ? x.cm.includes(cmId) : x.cm === cmId) && cmId)
    || cands.find((x) => x.rarity === r.rarity) || (cands.length === 1 ? cands[0] : null);
  if (c) {
    applyCandidate(it, c);
    // the card database lacks some French names: the export has them
    if (cleanCmName(r.nameFR) && it.nameFR === it.nameEN) it.nameFR = cleanCmName(r.nameFR);
  } else { it.card = -1; it.nameEN = cleanCmName(r.name); it.nameFR = cleanCmName(r.nameFR) || it.nameEN; it.set = r.set || setCode; }
  it.rarity = r.rarity || it.rarity || "";
  if (cmId) it.cm = cmId; // the export knows the exact Cardmarket product
  return it;
}
function importListings(text) {
  const rows = parseCsv(text.replace(/^﻿/, ""));
  const head = (rows.shift() || []).map((h) => h.trim());
  if (!head.includes("cardmarketId") || !head.includes("quantity")) throw new Error("format");
  const col = (n) => head.indexOf(n), ci = { id: col("cardmarketId"), set: col("setCode"), cn: col("cn"), rar: col("rarity") };
  if (ci.set >= 0 && ci.cn >= 0 && ci.rar >= 0) learnCmIds(rows, ci);
  const its = rows.map((r) => itemFromCsv(Object.fromEntries(head.map((h, i) => [h, r[i]])))).filter((it) => it.qty > 0);
  if (!its.length) throw new Error("empty");
  const d = new Date();
  const s = { ...newSession(its), name: `Import Cardmarket · ${d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" })} ${d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` };
  sessions.unshift(s);
  return s;
}
$("history").addEventListener("change", async (e) => {
  if (e.target.id !== "importCsv") return;
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  if (!DATA) { toast("La base de cartes charge encore, réessaie dans un instant."); return; }
  try {
    toast("Import en cours…");
    const s = importListings(await f.text());
    switchSession(s); setListMode("session");
    const n = s.items.reduce((a, x) => a + x.qty, 0);
    toast(`${s.items.length.toLocaleString("fr-FR")} annonces importées (${n.toLocaleString("fr-FR")} cartes)`);
  } catch (err) {
    console.warn(err);
    toast(err.message === "format" ? "Ce fichier n'est pas un export de stock Cardmarket (colonnes cardmarketId et quantity absentes)."
      : err.message === "empty" ? "Aucune carte trouvée dans ce fichier." : "Import impossible : " + err.message);
  }
});

/* ----- top of the session (or of the collection) ----- */
function renderInsights(src = items, coll = false) {
  const box = $("insights");
  $("insightsTitle").textContent = coll ? "Top de la collection" : "Top de la session";
  const priced = src.map((it) => ({ it, p: itemPrice(it) })).filter((x) => x.p && x.p.lo === x.p.hi);
  box.hidden = priced.length < 2;
  if (box.hidden) return;
  const top = [...priced].sort((a, b) => b.p.lo - a.p.lo).slice(0, 10);
  const bySet = new Map();
  for (const { it, p } of priced) bySet.set(it.set, (bySet.get(it.set) || 0) + p.lo * it.qty);
  const sets = [...bySet.entries()].sort((a, b) => b[1] - a[1]);
  const shownSets = sets.slice(0, 8), rest = sets.slice(8).reduce((n, [, v]) => n + v, 0);
  const max = shownSets[0]?.[1] || 1;
  $("insightsBody").innerHTML = `
    <h3 class="ins-title">Les ${top.length} cartes les plus chères</h3>
    <ol class="top">${top.map(({ it, p }, i) => `
      <li><span class="rank">${i + 1}</span>${thumb(it)}
        <span class="row-text"><span class="name">${esc(it.nameFR)}</span><span class="meta"><span class="code">${esc(it.code)}</span>${it.qty > 1 ? ` · ×${it.qty}` : ""}</span></span>
        <span class="price">${esc(eur(p.lo))}</span></li>`).join("")}
    </ol>
    <h3 class="ins-title">Valeur par extension</h3>
    <div class="bars">${shownSets.map(([s, v]) => `
      <div class="bar"><div class="bar-head"><span class="bar-name">${esc(s)}</span><span class="bar-val">${esc(eur(v))}</span></div>
        <div class="bar-track"><span style="width:${Math.max(3, (v / max) * 100).toFixed(1)}%"></span></div></div>`).join("")}
      ${rest ? `<div class="bar muted small">+ ${sets.length - 8} autres extensions : ${esc(eur(rest))}</div>` : ""}
    </div>
    <p class="muted small">Calculé avec ton prix de vente quand il est renseigné, sinon le prix moyen 1 jour Cardmarket de la version exacte.</p>`;
}

/* ================= sessions UI ================= */
function sessionStats(s) {
  let n = 0, v = 0; for (const x of s.items) { n += x.qty; const p = itemPrice(x); if (p && p.lo === p.hi) v += p.lo * x.qty; }
  return { n, v };
}
function renderSessionBar() {
  $("sessionName").textContent = current.name;
  const { n } = sessionStats(current);
  $("sessionCount").textContent = n;
}
function deleteSession(s) {
  const dead = store.get("cs-deleted", []); dead.push({ id: s.id, at: Date.now() }); store.set("cs-deleted", dead);
  sessions = sessions.filter((x) => x !== s);
  if (!sessions.length) sessions = [newSession()];
  if (s === current) switchSession(sessions[0]); else saveItems();
}
let delArmed = null;
function renderSessions() {
  $("sessionList").innerHTML = sessions.map((s) => {
    const { n, v } = sessionStats(s);
    const d = new Date(s.updatedAt || s.createdAt).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
    return `<div class="srow ${s === current ? "on" : ""}" data-sid="${s.id}">
      <button class="sopen" data-act="open"><span class="name">${esc(s.name)}</span>
        <span class="meta">${n} carte${n > 1 ? "s" : ""}${v ? ` · ≈ ${eur(v)}` : ""} · ${d}${s === current ? " · en cours" : ""}</span></button>
      <button class="del" data-act="del" aria-label="Supprimer la session">${delArmed === s.id ? "Confirmer ?" : ico("trash")}</button>
    </div>`;
  }).join("");
}
function openSheet() { delArmed = null; renderSessions(); $("sheet").hidden = false; }
$("sessionBar").addEventListener("click", (e) => { if (!e.target.closest("#newSessionBtn")) openSheet(); });
$("switchSessionBtn").addEventListener("click", openSheet); // same session list, from the List page
$("newSessionBtn").addEventListener("click", startNewSession);
$("sheetNew").addEventListener("click", () => { startNewSession(); $("sheet").hidden = true; });
$("sheetClose").addEventListener("click", () => ($("sheet").hidden = true));
$("sheet").addEventListener("click", (e) => {
  if (e.target === $("sheet")) { $("sheet").hidden = true; return; }
  const b = e.target.closest("button[data-act]"); if (!b) return;
  const s = sessions.find((x) => x.id === b.closest("[data-sid]").dataset.sid); if (!s) return;
  if (b.dataset.act === "open") { switchSession(s); $("sheet").hidden = true; toast(`Session « ${s.name} » ouverte`); return; }
  if (delArmed !== s.id) { delArmed = s.id; renderSessions(); setTimeout(() => { if (delArmed === s.id) { delArmed = null; renderSessions(); } }, 4000); return; }
  delArmed = null; deleteSession(s); renderSessions(); toast("Session supprimée");
});
$("sessionTitle").addEventListener("change", (e) => {
  const v = e.target.value.trim(); if (!v) { e.target.value = current.name; return; }
  current.name = v; saveItems();
});

/* ================= export ================= */
const HEAD = ["cardmarketId", "quantity", "name", "set", "setCode", "cn", "condition", "language", "isFirstEd", "isSigned", "price", "comment", "nameDE", "nameES", "nameFR", "nameIT", "rarity", "listedAt"];
const q = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
/** The Cardmarket product id of an item, or "" when it is not known. With the rarity chosen, the current
    database is asked again: cards saved before it could tell the versions apart get their id at export. */
function cmIdOf(it) {
  if (typeof it.cm === "number" && it.cm) return it.cm;
  if (Array.isArray(it.cm) && it.cm.length === 1) return it.cm[0];
  if (!it.rarity || isSealed(it)) return "";
  const D = dataFor(gameOf(it)), rows = D?.prints?.[it.key] || [];
  const row = rows.find((r) => r[0] === it.card && r[2] === it.rarity);
  if (row && typeof row[3] === "number" && row[3]) { it.cm = row[3]; return row[3]; }
  if (row && Array.isArray(row[3]) && row[3].length === 1) return row[3][0];
  // version not chosen (original / reprint, alternate artworks): the default edition setting
  if (versionRow(it)) {
    const ids = row[3];
    if (settings.edition === "cheapest") { const lo = (i) => cmPrice(i)?.lo ?? Infinity; return ids.reduce((a, b) => (lo(b) < lo(a) ? b : a)); }
    return Math.max(...ids);
  }
  // learned from an imported Cardmarket export (same set code, number and rarity), and one of the products
  // the database lists for this print
  const learned = CMIDS[stockKey(it.prefix, it.cn, it.rarity)];
  if (learned && (!row || !Array.isArray(row[3]) || row[3].includes(learned) || row[4] > row[3].length)) { it.cm = learned; return learned; }
  return "";
}
function buildCsv(list = listSource()) {
  const rows = new Map();
  for (const it of list) {
    if (!it.rarity) continue;
    const id = cmIdOf(it);
    let price = it.price;
    if (!price && settings.priceTrend && id) price = shownPrice(priceRow(id)) ?? "";
    const k = [id || it.key, it.rarity, it.lang, it.firstEd, !!it.foil, it.condition, price, it.comment].join("|");
    const r = rows.get(k);
    if (r) r.qty += it.qty; else rows.set(k, { it, id, price, qty: it.qty });
  }
  // Riftbound exports use the "isFoil" column instead of "isFirstEd"
  const rb = list.length && list.every((it) => gameOf(it) === "rb");
  const lines = [(rb ? HEAD.map((h) => h === "isFirstEd" ? "isFoil" : h) : HEAD).map(q).join(",")];
  for (const { it, id, price, qty } of rows.values())
    lines.push([id, qty, it.nameEN, it.set, it.prefix, it.cn, it.condition, it.lang, (rb ? it.foil : it.firstEd) ? "true" : "", "", price, it.comment, "", "", it.nameFR, "", isSealed(it) ? "" : it.rarity, ""].map(q).join(","));
  return { csv: lines.join("\r\n") + "\r\n", count: rows.size };
}
$("exportBtn").addEventListener("click", async () => {
  // a Cardmarket export holds one game: with "Tous" and several games in the list, ask which one
  const games = new Set(listSource().map(gameOf));
  if (games.size > 1) { toast("Cette liste mélange plusieurs jeux : choisis un jeu avec les logos en haut, puis exporte."); bump($("listGames")); return; }
  const { csv, count } = buildCsv();
  if (!count) { toast("Rien à exporter (choisis la rareté des cartes en orange)."); return; }
  const slug = (listMode === "collection" ? "ma collection" : current.name).normalize("NFD").replace(/\p{M}/gu, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
  const gname = games.size === 1 ? GAMES[[...games][0]].name.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^A-Za-z0-9]+/g, "-").toLowerCase() + "-" : "";
  const name = `cardmarket-${gname}${slug || "scan"}.csv`;
  const file = new File(["﻿" + csv], name, { type: "text/csv" });
  // phone: share sheet (Save to Files, AirDrop…); computer: the folder chosen once, else a plain download
  try {
    if (isPhone && navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e?.name === "AbortError") return; }
  if (!isPhone && window.showDirectoryPicker) {
    const r = await saveInExportDir(file, name);
    if (r !== "fallback") return;
  }
  toast(`Fichier téléchargé : ${name}`);
  const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = name;
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
});

/* ----- computer: CSV exports go to a folder chosen once (Chrome / Edge), remembered on this computer ----- */
const isPhone = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
async function pickExportDir() {
  const dir = await window.showDirectoryPicker({ id: "card-scanner-csv", mode: "readwrite", startIn: "documents" });
  await idb.set("exportDir", dir); renderExportDir();
  return dir;
}
/** "ok", "cancel" (the person closed the folder chooser) or "fallback" (no folder possible: normal download). */
async function saveInExportDir(file, name) {
  try {
    let dir = await idb.get("exportDir").catch(() => null);
    if (!dir) { toast("Choisis le dossier où ranger tes exports CSV (une seule fois)."); dir = await pickExportDir(); }
    let perm = await dir.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") perm = await dir.requestPermission({ mode: "readwrite" });
    if (perm !== "granted") return "fallback";
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await w.write(file); await w.close();
    toast(`Enregistré dans « ${dir.name} » : ${name}`);
    return "ok";
  } catch (e) {
    if (e?.name === "AbortError") return "cancel";
    console.warn(e); return "fallback";
  }
}
async function renderExportDir() {
  const row = $("exportDirRow"); row.hidden = isPhone || !window.showDirectoryPicker;
  if (row.hidden) return;
  const dir = await idb.get("exportDir").catch(() => null);
  $("exportDirName").textContent = dir ? `« ${dir.name} »` : "Pas encore choisi : il sera demandé au premier export.";
  $("exportDirBtn").textContent = dir ? "Changer" : "Choisir";
}
$("exportDirBtn").addEventListener("click", async () => { try { const d = await pickExportDir(); toast(`Les exports iront dans « ${d.name} »`); } catch (e) { if (e?.name !== "AbortError") console.warn(e); } });
renderExportDir();
/* ================= settings & navigation ================= */
function bindSettings() {
  $("setCond").value = settings.cond; $("setLang").value = settings.lang; $("setComment").value = settings.comment; $("setEdition").value = settings.edition;
  $("setPriceTrend").checked = settings.priceTrend; $("setSound").checked = settings.sound; $("setDebug").checked = settings.debug;
  $("setGem").value = settings.gem;
  const save = () => {
    const gem = Math.max(0, Number(String($("setGem").value).replace(",", ".")) || 0);
    Object.assign(settings, { cond: $("setCond").value, lang: $("setLang").value, edition: $("setEdition").value, comment: $("setComment").value.trim(), priceTrend: $("setPriceTrend").checked, sound: $("setSound").checked, debug: $("setDebug").checked, gem });
    store.set("cs-settings", settings);
    if (!settings.debug) $("debug").hidden = true;
    renderList();
  };
  ["setCond", "setLang", "setEdition", "setComment", "setPriceTrend", "setSound", "setDebug", "setGem"].forEach((id) => $(id).addEventListener("change", save));
}
let clearArmed = 0;
$("clearBtn").addEventListener("click", () => {
  const idle = `${ico("trash")} Supprimer cette session`;
  if (Date.now() - clearArmed > 4000) { clearArmed = Date.now(); $("clearBtn").innerHTML = `${ico("trash")} Confirmer la suppression ?`; setTimeout(() => ($("clearBtn").innerHTML = idle), 4000); return; }
  clearArmed = 0; deleteSession(current); $("clearBtn").innerHTML = idle; toast("Session supprimée");
});
/* ----- pages: auth → home → scanner / lists / settings ----- */
const VIEWS = ["auth", "home", "scan", "list", "settings", "photos", "card"];
let view = null;
/** keepList: back to the list as it was (from a product page), not to the 3-button "Liste" page. */
function showView(v, keepList = false) {
  view = v;
  if (v !== "card") cardPg = null;
  for (const n of VIEWS) $("view-" + n).hidden = v !== n;
  $("tabs").hidden = v === "auth";
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.dataset.view === (v === "card" ? "list" : v)));
  window.scrollTo(0, 0);
  if (v !== "scan" && (scanning || (camMode === "photo" && liveTrack()))) pauseScan();
  else if (v !== "scan" && visualWarmup) releaseVisualScanner();
  if (v === "scan") warmVisualScanner();
  if (v === "photos") renderPhotos();
  if (v === "scan") autoStartCamera(); // the camera starts by itself when the Scanner opens
  if (v === "home") renderHome();
  if (v === "list") { if (keepList) setListHub(false); else setListHub(true); growTitle(); }
  fitText();
}
$("scanBackBtn").addEventListener("click", () => showView("home"));
$("tabs").addEventListener("click", (e) => { const b = e.target.closest(".tab"); if (b) showView(b.dataset.view); });
$("view-home").addEventListener("click", (e) => { const b = e.target.closest("[data-go]"); if (b) showView(b.dataset.go); });
function renderHome() {
  const md = user?.user_metadata || {};
  const name = (md.full_name || md.name || md.custom_claims?.global_name || "").split(" ")[0] || (user?.email ? user.email.split("@")[0] : "");
  $("homeHello").textContent = user ? `Bonjour ${name}` : "Mode sans compte";
  const { n } = sessionStats(current);
  $("homeScanSub").textContent = n ? `Continuer « ${current.name} » · ${n} carte${n > 1 ? "s" : ""}` : `Session « ${current.name} »`;
  $("homeListSub").textContent = `${sessions.length} session${sessions.length > 1 ? "s" : ""}`;
  let cards = 0, val = 0; for (const s of sessions) { const st = sessionStats(s); cards += st.n; val += st.v; }
  $("homeCards").textContent = cards;
  $("homeValue").textContent = val ? eur(val) : "—";
  fitText();
  updateHomeSync();
}
function updateHomeSync(state) {
  const pill = $("homeSync");
  pill.className = "sync-pill " + (user ? (state || (lastSync ? "ok" : "")) : "");
  $("homeSyncTxt").textContent = !user ? "Sans compte" : state === "busy" ? "Synchro…" : state === "err" ? "Synchro en échec" : "Synchronisé";
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden && (scanning || stream)) stopCamera(true); // app in the background: release the camera
  if (document.hidden) gpuLive(false);
  if (document.hidden && visualWarmup) releaseVisualScanner(true);
  else if (!document.hidden && wantScan && !scanning && !$("view-scan").hidden) startCamera();
  else if (!document.hidden && view === "scan") warmVisualScanner();
});
$("startBtn").addEventListener("click", () => {
  scanning ? stopCamera() : startCamera();
});
function autoStartCamera() {
  if (view !== "scan" || scanning || starting) return;
  if (!DATA) { setTimeout(autoStartCamera, 500); return; } // card database still loading
  startCamera();
}
// the audio context cannot start without a touch (iPhone): resume it on the first one
document.addEventListener("pointerdown", () => audioCtx?.resume?.(), { passive: true });
// camera refused or lost: touching the status line tries again
$("status").addEventListener("click", () => { if (!scanning && !starting && view === "scan") startCamera(); });

/* ================= photo mode: pictures of cards for listings ================= */
function renderGame() {
  $("gameMode").querySelectorAll(".seg").forEach((b) => b.classList.toggle("on", b.dataset.game === game));
  $("manualCode").placeholder = game === "rb" ? "Code, ex. VEN-136a" : game === "op" ? "Code, ex. OP12-118" : game === "pk" ? "Numéro, ex. 21/149 ou PBL 071" : "Code ou nom de carte";
  $("sealedWrap").hidden = !SEALED_GAMES.includes(game);
  $("binderBtn").hidden = game !== "ygo";
  $("foilBtn").hidden = game !== "rb";
  $("foilBtn").classList.toggle("on", scanFoil); $("foilBtn").setAttribute("aria-pressed", scanFoil);
  $("sealedSummary").textContent = `Ajouter un produit scellé ${GAME_NAME[game] || ""}`;
  $("sealedQuery").placeholder = game === "op" ? "Ex. display OP-05, starter deck" : "Ex. display règne de glace, ETB 151";
  if (SEALED_GAMES.includes(game) && $("sealedWrap").open) ensureSealed(game);
  ensureGame(game);
}
$("foilBtn").addEventListener("click", () => {
  scanFoil = !scanFoil;
  $("foilBtn").classList.toggle("on", scanFoil); $("foilBtn").setAttribute("aria-pressed", scanFoil);
  toast(scanFoil ? "Foil activé : les cartes scannées seront en Foil" : "Foil désactivé");
});
$("gameMode").addEventListener("click", (e) => {
  const b = e.target.closest("[data-game]"); if (!b || b.dataset.game === game) return;
  game = b.dataset.game; settings.game = game; store.set("cs-settings", settings);
  releaseVisualScanner(true, true); // the Yu-Gi-Oh visual engine never keeps running for another game
  if (view === "scan") warmVisualScanner(); // no-op unless the new game is Yu-Gi-Oh
  reads = []; last = null; changed = true; failStreak = 0; showHint(null);
  renderGame();
  toast(`Jeu : ${GAME_NAME[game]}`);
  if (!scanning) setStatus(`${GAME_NAME[game]} — touche ici pour lancer la caméra`);
});
let camMode = settings.camMode === "photo" ? "photo" : "scan";
function renderCamMode() {
  $("camMode").querySelectorAll(".seg").forEach((b) => b.classList.toggle("on", b.dataset.cam === camMode));
  $("stage").classList.toggle("photo-mode", camMode === "photo");
  $("importPhotoBtn").hidden = camMode === "photo";
  $("galleryBtn").hidden = camMode !== "photo";
}
function enterPhotoMode() {
  setStatus(scanning ? "Mode photo : chaque carte reconnue est photographiée et ajoutée" : "Mode photo : touche ici pour lancer la caméra");
}
$("camMode").addEventListener("click", (e) => {
  const b = e.target.closest("[data-cam]"); if (!b || b.dataset.cam === camMode) return;
  camMode = b.dataset.cam; settings.camMode = camMode; store.set("cs-settings", settings);
  renderCamMode();
  if (camMode === "photo") enterPhotoMode();
  else setStatus(scanning ? "Place une carte dans le cadre" : "Touche ici pour lancer la caméra");
});
let photoCache = null; // [{id, createdAt, thumb, blob, w, h, code, name, key}]
async function loadPhotos() {
  try { photoCache = (await idb.photos()).sort((a, b) => b.createdAt - a.createdAt); } catch (e) { console.warn(e); photoCache = []; }
  updatePhotoBadge(); renderList(); renderLast(); // card lines can now show their own photos
}
const objUrls = new Map();
const blobUrl = (p, which = "thumb") => { const k = p.id + which; if (!objUrls.has(k)) objUrls.set(k, URL.createObjectURL(p[which])); return objUrls.get(k); };
function dropUrls(id) { for (const w of ["thumb", "blob"]) { const k = id + w; if (objUrls.has(k)) { URL.revokeObjectURL(objUrls.get(k)); objUrls.delete(k); } } }
function updatePhotoBadge() {
  const n = photoCache?.length || 0;
  $("photoCount").textContent = n; $("photoCount").classList.toggle("zero", !n);
  const latest = photoCache?.[0];
  $("galleryThumb").hidden = !latest; $("galleryIco").style.display = latest ? "none" : ""; // (svg has no "hidden" property)
  if (latest) $("galleryThumb").src = blobUrl(latest);
  $("homePhotoSub").textContent = n ? `${n} photo${n > 1 ? "s" : ""}` : "Pour tes annonces";
}
const toBlob = (c, q = 0.92) => new Promise((res) => c.toBlob(res, "image/jpeg", q));
/** Picture of the card in the frame (small margin, full camera resolution), grabbed right now. */
function capturePhoto(r = guideInVideo(), source = cam) {
  const m = 0.05;
  const x = Math.max(0, r.x - r.w * m), y = Math.max(0, r.y - r.h * m);
  const w = Math.min((source.videoWidth || source.width) - x, r.w * (1 + 2 * m)), h = Math.min((source.videoHeight || source.height) - y, r.h * (1 + 2 * m));
  const full = grab(source, x, y, w, h, 2400);
  // shutter flash, driven by timers so it never stays white
  const snap = $("snap"); snap.style.transition = "none"; snap.style.opacity = "0.85";
  setTimeout(() => { snap.style.transition = "opacity .3s ease-out"; snap.style.opacity = "0"; }, 60);
  setTimeout(() => { snap.style.transition = "none"; snap.style.opacity = "0"; }, 450);
  return full;
}
/** Store the picture and link it to the card line it was taken for. */
async function attachPhoto(full, it, itemId, sess = current) {
  try {
    const thumbC = grab(full, 0, 0, full.width, full.height, 360);
    const p = { id: uid(), createdAt: Date.now(), w: full.width, h: full.height, blob: await toBlob(full, 0.92), thumb: await toBlob(thumbC, 0.8),
      code: it.code, name: it.nameFR || it.nameEN || "", key: it.key, itemId: itemId || "", sessionId: sess.id };
    await idb.putPhoto(p);
    photoCache = [p, ...(photoCache || [])]; updatePhotoBadge(); bump($("galleryBtn"));
    const line = sess.items.find((x) => x.id === itemId);
    if (line) { line.photos = [...(line.photos || []), p.id]; saveSession(sess); renderLast(); }
    if (view === "photos") renderPhotos();
  } catch (e) { console.warn(e); toast("Photo non enregistrée (mémoire du téléphone pleine ?)"); }
}
$("galleryBtn").addEventListener("click", () => showView("photos"));
/** Own picture of a sealed product (camera or gallery): stored on this phone, shown first in the list. */
function pickOwnPhoto(it, sess = current) {
  // Recent Android shows only the photo picker for accept="image/*" (no camera): ask first, then use capture for the camera.
  const ov = document.createElement("div"); ov.className = "vpick photo-src";
  ov.innerHTML = `<div class="pick-card" role="dialog" aria-label="Ajouter une photo">
    <p class="pick-title">Ajouter une photo</p>
    <div class="pick-list"><button type="button" class="pick-opt" data-src="cam">${ico("camera")}<span class="pick-rar">Prendre une photo</span></button>
    <button type="button" class="pick-opt" data-src="gal">${ico("image")}<span class="pick-rar">Choisir dans la galerie</span></button></div>
    <button type="button" class="pick-later" data-src="no">Annuler</button></div>`;
  ov.addEventListener("click", (e) => {
    const b = e.target.closest("[data-src]"); if (!b && e.target !== ov) return;
    ov.remove(); if (b && b.dataset.src !== "no") openOwnPhotoInput(it, sess, b.dataset.src === "cam");
  });
  document.body.appendChild(ov);
}
function openOwnPhotoInput(it, sess, camera) {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*";
  if (camera) inp.setAttribute("capture", "environment");
  inp.addEventListener("change", async () => {
    const f = inp.files?.[0]; if (!f) return;
    try {
      const bmp = await createImageBitmap(f, { imageOrientation: "from-image" });
      const full = grab(bmp, 0, 0, bmp.width, bmp.height, 1600); bmp.close?.();
      const before = it.photos || [];
      await attachPhoto(full, it, it.id, sess);
      const line = sess.items.find((x) => x.id === it.id);
      if (line?.photos?.length > before.length) { const id = line.photos[line.photos.length - 1]; line.photos = [id, ...before]; saveSession(sess); renderLast(); }
      if (cardPg) renderCardPage();
      toast("Photo ajoutée");
    } catch (e) { console.warn(e); toast("Cette image n'a pas pu être lue"); }
  });
  inp.click();
}

/* ----- "Mes photos" ----- */
let photoSelecting = false; const photoSel = new Set(); let viewerIdx = -1;
async function renderPhotos() {
  if (!photoCache) await loadPhotos();
  const ps = photoCache;
  $("photoEmpty").hidden = ps.length > 0;
  const bytes = ps.reduce((n, p) => n + (p.blob?.size || 0) + (p.thumb?.size || 0), 0);
  const size = bytes >= 1e6 ? `${(bytes / 1e6).toFixed(bytes >= 1e8 ? 0 : 1).replace(".", ",")} Mo` : `${Math.max(1, Math.round(bytes / 1e3))} Ko`;
  $("photoClearBtn").hidden = !ps.length;
  $("photoInfo").textContent = ps.length ? `${ps.length} photo${ps.length > 1 ? "s" : ""} · ${size} sur ce téléphone (non synchronisées). Touche une photo pour l'ouvrir, la partager ou l'enregistrer dans ta galerie.` : "";
  $("photoSelectBtn").hidden = !ps.length;
  $("photoSelectBtn").querySelector("span").textContent = photoSelecting ? "Terminer" : "Sélectionner";
  $("view-photos").classList.toggle("selecting", photoSelecting);
  $("photoActions").hidden = !photoSelecting;
  $("photoSelCount").textContent = `${photoSel.size} sélectionnée${photoSel.size > 1 ? "s" : ""}`;
  $("photoActions").querySelectorAll('[data-pa="share"],[data-pa="del"]').forEach((b) => (b.disabled = !photoSel.size));
  $("photoGrid").innerHTML = ps.map((p) => `
    <button class="ph ${photoSel.has(p.id) ? "selected" : ""}" data-pid="${p.id}" aria-label="${esc(p.name || p.code || "Photo")}">
      <img src="${blobUrl(p)}" alt="" loading="lazy">
      ${photoSelecting ? `<span class="pick">${photoSel.has(p.id) ? ico("check") : ""}</span>` : ""}
      ${p.code ? `<span class="ph-code">${esc(p.code)}</span>` : ""}
    </button>`).join("");
}
$("photoSelectBtn").addEventListener("click", () => { photoSelecting = !photoSelecting; photoSel.clear(); renderPhotos(); });
$("view-photos").addEventListener("click", (e) => {
  if (e.target.closest("[data-go-photo]")) { camMode = "photo"; settings.camMode = "photo"; store.set("cs-settings", settings); renderCamMode(); enterPhotoMode(); showView("scan"); return; }
  const t = e.target.closest("[data-pid]"); if (!t) return;
  const id = t.dataset.pid;
  if (photoSelecting) { photoSel.has(id) ? photoSel.delete(id) : photoSel.add(id); renderPhotos(); return; }
  openViewer(photoCache.findIndex((p) => p.id === id));
});
const photoFile = (p, i = 0) => new File([p.blob], `${(p.code || "carte").replace(/[^\w-]+/g, "")}${p.name ? "-" + p.name.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\w]+/g, "-").slice(0, 40) : ""}${i ? "-" + i : ""}.jpg`, { type: "image/jpeg" });
async function sharePhotos(list) {
  const files = list.map((p, i) => photoFile(p, list.length > 1 ? i + 1 : 0));
  try {
    if (navigator.canShare?.({ files })) { await navigator.share({ files }); return; }
  } catch (e) { if (e?.name === "AbortError") return; }
  for (const f of files) { const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000); }
}
async function deletePhotos(ids) {
  for (const id of ids) { try { await idb.delPhoto(id); } catch {} dropUrls(id); }
  photoCache = photoCache.filter((p) => !ids.includes(p.id)); updatePhotoBadge();
}
/** Free the space: delete every picture, keep every card, quantity and session (only the links to the pictures go). */
let photoClearArmed = 0;
$("photoClearBtn").addEventListener("click", async (e) => {
  const b = e.currentTarget, label = "Vider toutes les photos";
  if (Date.now() - photoClearArmed > 4000) {
    photoClearArmed = Date.now(); b.textContent = "Confirmer ? Tes cartes et listes sont conservées";
    setTimeout(() => (b.textContent = label), 4000); return;
  }
  photoClearArmed = 0; b.textContent = label;
  const ids = (photoCache || []).map((p) => p.id), gone = new Set(ids);
  await deletePhotos(ids);
  for (const s of sessions) {
    let touched = false;
    for (const it of s.items || []) if (it.photos?.some((id) => gone.has(id))) { it.photos = it.photos.filter((id) => !gone.has(id)); touched = true; }
    if (touched) saveSession(s);
  }
  photoSel.clear(); photoSelecting = false; renderPhotos(); renderLast();
  toast(`${ids.length} photo${ids.length > 1 ? "s" : ""} supprimée${ids.length > 1 ? "s" : ""} · tes cartes sont conservées`);
});
let photoDelArmed = 0;
$("photoActions").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-pa]"); if (!b) return;
  if (b.dataset.pa === "all") { if (photoSel.size === photoCache.length) photoSel.clear(); else photoCache.forEach((p) => photoSel.add(p.id)); renderPhotos(); return; }
  const list = photoCache.filter((p) => photoSel.has(p.id)); if (!list.length) return;
  if (b.dataset.pa === "share") return sharePhotos(list);
  if (b.dataset.pa === "del") {
    if (Date.now() - photoDelArmed > 4000) { photoDelArmed = Date.now(); b.querySelector("span").textContent = "Confirmer ?"; setTimeout(() => (b.querySelector("span").textContent = "Supprimer"), 4000); return; }
    photoDelArmed = 0; await deletePhotos(list.map((p) => p.id)); photoSel.clear(); photoSelecting = false; renderPhotos(); toast(`${list.length} photo${list.length > 1 ? "s" : ""} supprimée${list.length > 1 ? "s" : ""}`);
  }
});
function openViewer(i) {
  if (i < 0 || !photoCache[i]) return;
  viewerIdx = i; const p = photoCache[i];
  $("viewerImg").src = blobUrl(p, "blob");
  $("viewerPos").textContent = `${i + 1} / ${photoCache.length}`;
  const d = new Date(p.createdAt);
  const fake = { code: p.code, nameFR: p.name, nameEN: p.name, lang: REGION[(p.code.split("-")[1] || "").replace(/\d.*$/, "")] || "French", cm: 0 };
  $("viewerInfo").innerHTML = `<strong>${esc(p.name || "Carte non identifiée")}</strong>
    <span class="muted small">${p.code ? `<span class="code">${esc(p.code)}</span> · ` : ""}${d.toLocaleDateString("fr-FR")} à ${d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })} · ${p.w}×${p.h}</span>
    ${p.code ? `<div class="edit-row">${marketLinks(fake)}</div>` : ""}`;
  $("viewer").hidden = false;
}
let viewerDelArmed = 0;
$("viewer").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-v]"); if (!b) return;
  const a = b.dataset.v;
  if (a === "close") { $("viewer").hidden = true; renderPhotos(); return; }
  if (a === "prev") return openViewer(viewerIdx > 0 ? viewerIdx - 1 : photoCache.length - 1);
  if (a === "next") return openViewer(viewerIdx < photoCache.length - 1 ? viewerIdx + 1 : 0);
  if (a === "share") return sharePhotos([photoCache[viewerIdx]]);
  if (a === "del") {
    if (Date.now() - viewerDelArmed > 4000) { viewerDelArmed = Date.now(); toast("Appuie encore sur la corbeille pour supprimer cette photo"); return; }
    viewerDelArmed = 0; await deletePhotos([photoCache[viewerIdx].id]);
    if (!photoCache.length) { $("viewer").hidden = true; renderPhotos(); return; }
    openViewer(Math.min(viewerIdx, photoCache.length - 1));
  }
});
// swipe between photos
let swipeX = null;
$("viewer").addEventListener("touchstart", (e) => { swipeX = e.touches[0].clientX; }, { passive: true });
$("viewer").addEventListener("touchend", (e) => {
  if (swipeX == null) return; const dx = e.changedTouches[0].clientX - swipeX; swipeX = null;
  if (Math.abs(dx) > 60) openViewer(dx < 0 ? (viewerIdx + 1) % photoCache.length : (viewerIdx - 1 + photoCache.length) % photoCache.length);
});
renderCamMode(); renderGame(); loadPhotos();
$("photoInput").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) scanPhoto(f); });
/* ----- manual add: by set code, or by name with suggestions ----- */
const REGION_OF = { French: "FR", English: "EN", German: "DE", Italian: "IT", Spanish: "SP", Portuguese: "PT" };
let nameIdx = null, cardPrints = null;
function buildNameIndex() {
  if (nameIdx || !DATA) return;
  nameIdx = DATA.cards.map((c, i) => ({ i, fr: fold(c[1]), en: fold(c[0]) }));
  cardPrints = new Map();
  for (const [key, list] of Object.entries(DATA.prints))
    for (const e of list) { if (!cardPrints.has(e[0])) cardPrints.set(e[0], []); cardPrints.get(e[0]).push({ key, set: DATA.sets[e[1]], rarity: e[2] }); }
}
const looksLikeCode = (s) => /^[a-z0-9]{2,5}-[a-z]{0,2}\d/i.test(s.trim());
function searchNames(q) {
  buildNameIndex();
  const f = fold(q); if (f.length < 3) return [];
  const starts = [], inside = [];
  for (const n of nameIdx) {
    if (n.fr.startsWith(f) || n.en.startsWith(f)) starts.push(n);
    else if (n.fr.includes(f) || n.en.includes(f)) inside.push(n);
  }
  // exact name first, then the shortest names (the "base" card before its variants)
  const score = (n) => (n.fr === f || n.en === f ? -1000 : 0) + Math.min(n.fr.length || 999, n.en.length);
  starts.sort((a, b) => score(a) - score(b)); inside.sort((a, b) => score(a) - score(b));
  return [...starts, ...inside].slice(0, 8).map((n) => n.i);
}
function showSuggest(html) { $("suggest").innerHTML = html; $("suggest").hidden = !html; }
function suggestCards(q) {
  if (!DATA || game !== "ygo" || looksLikeCode(q)) return showSuggest("");
  const hits = searchNames(q);
  showSuggest(hits.length ? hits.map((i) => {
    const [en, fr, id] = DATA.cards[i];
    return `<button type="button" class="sug" data-card="${i}">
      <span class="thumb sm">${id ? `<img src="img/${id}.webp" alt="" loading="lazy" onerror="this.remove()">` : ""}</span>
      <span class="row-text"><span class="name">${esc(fr || en)}</span>${fr && fr !== en ? `<span class="meta">${esc(en)}</span>` : ""}</span>
      <span class="muted small">${(cardPrints.get(i) || []).length} version${(cardPrints.get(i) || []).length > 1 ? "s" : ""}</span></button>`;
  }).join("") : `<p class="muted small sug-empty">Aucune carte trouvée pour « ${esc(q)} ».</p>`);
}
function suggestPrints(i) {
  const [en, fr] = DATA.cards[i];
  const prints = (cardPrints.get(i) || []).slice().sort((a, b) => a.set.localeCompare(b.set, "fr"));
  showSuggest(`<p class="sug-head"><button type="button" class="link-btn" data-back="1">← Retour</button><strong>${esc(fr || en)}</strong> · choisis la version</p>
    ${prints.map((p) => `<button type="button" class="sug" data-key="${esc(p.key)}" data-rar="${esc(p.rarity)}" data-cardidx="${i}">
      ${rarBadge(p.rarity)}<span class="row-text"><span class="name code">${esc(p.key.replace("-", `-${REGION_OF[settings.lang] || "FR"}`))}</span><span class="meta">${esc(p.set)}</span></span></button>`).join("")}`);
}
let sugT;
$("manualCode").addEventListener("input", (e) => { clearTimeout(sugT); sugT = setTimeout(() => suggestCards(e.target.value), 150); });
$("suggest").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.back) return suggestCards($("manualCode").value);
  if (b.dataset.card) return suggestPrints(Number(b.dataset.card));
  if (b.dataset.key) {
    const region = REGION_OF[settings.lang] || "FR", [pre, num] = b.dataset.key.split("-");
    const it = makeItem({ key: b.dataset.key, code: `${pre}-${region}${num}`, region });
    const c = it.cands.find((x) => x.rarity === b.dataset.rar && x.card === Number(b.dataset.cardidx)) || it.cands.find((x) => x.rarity === b.dataset.rar);
    if (c) applyCandidate(it, c);
    $("manualCode").value = ""; showSuggest(""); commit(it, "manual");
  }
});
$("manualForm").addEventListener("submit", (e) => {
  e.preventDefault(); if (!DATA) return;
  const v = $("manualCode").value;
  const m = matchManual(v);
  if (m) { $("manualCode").value = ""; showSuggest(""); commit(makeItem(m), "manual"); return; }
  if (game === "rb") { toast("Code Riftbound non reconnu. Exemple : VEN-136a ou SFD 087/221"); return; }
  if (game === "op") { toast("Code One Piece non reconnu. Exemple : OP12-118 ou ST01-001"); return; }
  if (game === "pk") { toast("Numéro Pokémon non reconnu. Exemple : 21/149 ou PBL 071"); return; }
  const hits = looksLikeCode(v) ? [] : searchNames(v);
  if (hits.length === 1) return suggestPrints(hits[0]);
  if (hits.length) return suggestCards(v);
  toast("Ni code ni nom reconnu. Exemple : MP20-FR167 ou Galant Granite");
});
let sealedT;
$("sealedWrap").addEventListener("toggle", () => { if ($("sealedWrap").open) { ensureSealed(game); $("sealedQuery").focus(); } });
$("sealedQuery").addEventListener("input", (e) => { clearTimeout(sealedT); sealedT = setTimeout(() => suggestSealed(e.target.value), 150); });
$("sealedForm").addEventListener("submit", (e) => { e.preventDefault(); clearTimeout(sealedT); suggestSealed($("sealedQuery").value); $("sealedQuery").blur(); });
$("sealedSuggest").addEventListener("click", (e) => {
  const b = e.target.closest("[data-sealed]"); if (!b || !SEALED[game]) return;
  const it = makeSealed(game, Number(b.dataset.sealed));
  $("sealedQuery").value = ""; $("sealedSuggest").hidden = true; $("sealedSuggest").innerHTML = "";
  commit(it, "manual");
});
/* "+ Item scellé" in the list: search sheet, the product goes to the current session (and so to the collection) */
let sheetGame = "pk";
function openSealedSheet() {
  sheetGame = SEALED_GAMES.includes(listGame) ? listGame : SEALED_GAMES.includes(game) ? game : sheetGame;
  openBulk("Ajouter un item scellé", `
    <div class="segmented" id="sealedGames" role="tablist">${SEALED_GAMES.map((g) => `<button type="button" class="seg ${g === sheetGame ? "on" : ""}" data-sgame="${g}">${GAME_NAME[g]}</button>`).join("")}</div>
    <form class="manual" id="sheetSealedForm" autocomplete="off"><input id="sheetSealedQuery" type="search" placeholder="Ex. display règne de glace, ETB 151" aria-label="Rechercher un produit scellé" autocapitalize="off" spellcheck="false"></form>
    <p class="muted small">Ajouté à la session « ${esc(current.name)} », donc à ta collection.</p>
    <div class="suggest" id="sheetSealedSuggest" hidden></div>`);
  ensureSealed(sheetGame);
  setTimeout(() => $("sheetSealedQuery")?.focus(), 50);
}
$("addSealedBtn").addEventListener("click", openSealedSheet);
$("bulkBody").addEventListener("input", (e) => {
  if (e.target.id !== "sheetSealedQuery") return;
  clearTimeout(sealedT); sealedT = setTimeout(() => suggestSealed(e.target.value, sheetGame, $("sheetSealedSuggest")), 150);
});
$("bulkBody").addEventListener("submit", (e) => { if (e.target.id === "sheetSealedForm") { e.preventDefault(); $("sheetSealedQuery").blur(); } });
$("bulkBody").addEventListener("click", (e) => {
  const sg = e.target.closest("[data-sgame]");
  if (sg) {
    sheetGame = sg.dataset.sgame; ensureSealed(sheetGame);
    $("sealedGames").querySelectorAll(".seg").forEach((b) => b.classList.toggle("on", b === sg));
    $("sheetSealedQuery").placeholder = sheetGame === "op" ? "Ex. display OP-05, starter deck" : "Ex. display règne de glace, ETB 151";
    suggestSealed($("sheetSealedQuery").value, sheetGame, $("sheetSealedSuggest")); return;
  }
  const b = e.target.closest("[data-sealed]"); if (!b || !SEALED[b.dataset.sg]) return;
  const it = makeSealed(b.dataset.sg, Number(b.dataset.sealed));
  closeBulk();
  if (listMode === "history") setListMode("session");
  commit(it, "manual");
  openId = lastAdded?.id || null; renderList();
});
/* "+ Singles" in the list: add a card by hand, without scanning (set code or name, any game). It goes to the
   current session and its detail panel opens, to set language, condition, price, Cardmarket comment… */
const SINGLE_GAMES = ["ygo", "pk", "op", "rb"];
let singleGame = "ygo", singleT, singleHits = [], singleGroups = [];
const singleIdx = {};
/** Per game: names grouped (same name = one result) and every version of each card. */
function singleIndex(g) {
  if (singleIdx[g]) return singleIdx[g];
  const D = dataFor(g); if (!D) return null;
  const groups = new Map(), prints = new Map(), seen = new Set();
  D.cards.forEach((c, i) => {
    const k = fold(c[1] || c[0]) + "|" + fold(c[0]);
    let gr = groups.get(k); if (!gr) groups.set(k, (gr = { fr: fold(c[1]), en: fold(c[0]), cards: [] }));
    gr.cards.push(i);
  });
  const keys = Object.keys(D.prints);
  if (g === "pk") keys.sort((a, b) => b.includes("-") - a.includes("-")); // "PBL-071" before "21/149"
  for (const key of keys) for (const e of D.prints[key]) {
    const id = `${e[0]}|${e[1]}|${e[2]}|${e[3]}`; if (seen.has(id)) continue; seen.add(id);
    if (!prints.has(e[0])) prints.set(e[0], []);
    prints.get(e[0]).push({ key, card: e[0], set: D.sets[e[1]], rarity: e[2], cm: e[3] || 0 });
  }
  return (singleIdx[g] = { groups: [...groups.values()], prints });
}
/** Code printed on the card, from a database key. */
function singleCode(g, key) {
  const [pre, num] = key.split("-");
  if (g === "ygo") return `${pre}-${REGION_OF[settings.lang] || "FR"}${num}`;
  if (g === "pk") { if (num) return `${pre} ${num}`; const [n, t] = key.split("/"); return `${n.padStart(t.length, "0")}/${t}`; }
  if (g === "rb") return `${pre}-${(num || "").toLowerCase().replace(/^(sp|r|t)/, (x) => x.toUpperCase())}`;
  return key;
}
const singleImg = (g, card) => {
  const D = dataFor(g), f = D?.cards[card]?.[2]; if (!f) return "";
  const src = g === "ygo" ? `img/${f}.webp` : GAMES[g].img(D.img + f);
  return `<img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`;
};
function singleShow(html) { const box = $("singleSuggest"); if (box) { box.innerHTML = html; box.hidden = !html; } }
function singleVersions(hits, head) {
  singleHits = hits.slice(0, 150);
  const D = dataFor(singleGame);
  singleShow(head + (singleHits.length ? singleHits.map((h, i) => {
    const p = cmPrice(h.cm), nm = D.cards[h.card];
    return `<button type="button" class="sug" data-single="${i}"><span class="thumb sm">${singleImg(singleGame, h.card)}</span>
      <span class="row-text"><span class="name">${esc(nm[1] || nm[0])}</span><span class="meta"><span class="code">${esc(singleCode(singleGame, h.key))}</span> · ${esc(h.set)}</span><span class="meta">${rarBadge(h.rarity)} ${esc(h.rarity)}</span></span>
      ${p ? `<span class="sug-price">${esc(pricePlain(p))}</span>` : ""}</button>`;
  }).join("") + (hits.length > singleHits.length ? `<p class="muted small sug-empty">${hits.length - singleHits.length} autres versions : précise avec le code d'extension.</p>` : "")
    : `<p class="muted small sug-empty">Aucune version trouvée.</p>`));
}
/** Versions of one name (all cards bearing it), newest sets last as in the database. */
function singleGroup(i) {
  const gr = singleGroups[i], S = singleIndex(singleGame); if (!gr || !S) return;
  const D = dataFor(singleGame), nm = D.cards[gr.cards[0]];
  const hits = gr.cards.flatMap((c) => S.prints.get(c) || []).sort((a, b) => a.set.localeCompare(b.set, "fr") || a.key.localeCompare(b.key));
  singleVersions(hits, `<p class="sug-head"><button type="button" class="link-btn" data-sback="1">← Retour</button><strong>${esc(nm[1] || nm[0])}</strong> · choisis la version</p>`);
}
/** Versions matching a set code: exact code first, otherwise every code starting with what was typed. */
function singleByCode(q) {
  const g = singleGame, D = dataFor(g), S = singleIndex(g), prev = game;
  let m = null; game = g;
  // Yu-Gi-Oh "MP20-FR16" is still being typed: list MP20-FR160…169 rather than MP20-FR016
  if (g !== "ygo" || /\d{3}\s*$/.test(q)) try { m = matchManual(q); } catch { m = null; } finally { game = prev; }
  game = prev;
  if (m && D.prints[m.key]) return candidatesFor(m.key, g).map((c) => ({ ...c, key: m.key }));
  const norm = (s) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const n = norm(q), n2 = g === "ygo" ? norm(q.replace(/^([A-Z0-9]{2,5})[- ]?(FR|EN|DE|IT|SP|PT)(?=\d)/i, "$1")) : n;
  if (n.length < 3) return [];
  const keys = Object.keys(D.prints).filter((k) => { const x = norm(k); return x.startsWith(n) || x.startsWith(n2); }).sort().slice(0, 40);
  return keys.flatMap((key) => candidatesFor(key, g).map((c) => ({ ...c, key })));
}
async function singleSearch() {
  const q = ($("singleQuery")?.value || "").trim(), g = singleGame;
  if (!q) return singleShow("");
  if (!dataFor(g)) { singleShow(`<p class="muted small sug-empty">Chargement de la base ${esc(GAME_NAME[g])}…</p>`); await (g === "ygo" ? null : ensureGame(g)); if (g !== singleGame || !dataFor(g)) return; }
  const S = singleIndex(g); if (!S) return;
  if (/\d/.test(q)) {
    const hits = singleByCode(q);
    if (hits.length) return singleVersions(hits, "");
  }
  const f = fold(q); if (f.length < 2) return singleShow("");
  const starts = [], inside = [];
  for (const gr of S.groups) {
    if (gr.fr.startsWith(f) || gr.en.startsWith(f)) starts.push(gr);
    else if (f.length >= 3 && (gr.fr.includes(f) || gr.en.includes(f))) inside.push(gr);
  }
  const score = (n) => (n.fr === f || n.en === f ? -1000 : 0) + Math.min(n.fr.length || 999, n.en.length);
  starts.sort((a, b) => score(a) - score(b)); inside.sort((a, b) => score(a) - score(b));
  singleGroups = [...starts, ...inside].slice(0, 12);
  if (singleGroups.length === 1) return singleGroup(0);
  const D = dataFor(g);
  singleShow(singleGroups.length ? singleGroups.map((gr, i) => {
    const [en, fr] = D.cards[gr.cards[0]], nv = gr.cards.reduce((s, c) => s + (S.prints.get(c) || []).length, 0);
    return `<button type="button" class="sug" data-sgroup="${i}"><span class="thumb sm">${singleImg(g, gr.cards[0])}</span>
      <span class="row-text"><span class="name">${esc(fr || en)}</span>${fr && fr !== en ? `<span class="meta">${esc(en)}</span>` : ""}</span>
      <span class="muted small">${nv} version${nv > 1 ? "s" : ""}</span></button>`;
  }).join("") : `<p class="muted small sug-empty">Aucune carte trouvée pour « ${esc(q)} ».</p>`);
}
const SINGLE_PH = { ygo: "Ex. MP20-FR167 ou Galant Granite", pk: "Ex. PBL 071, 21/149 ou Pikachu", op: "Ex. OP05-119 ou Luffy", rb: "Ex. VEN-136 ou Jinx" };
function openSinglesSheet() {
  singleGame = SINGLE_GAMES.includes(listGame) ? listGame : SINGLE_GAMES.includes(game) ? game : "ygo";
  openBulk("Ajouter des cartes à l'unité", `
    <div class="segmented" id="singleGames" role="tablist">${SINGLE_GAMES.map((g) => `<button type="button" class="seg ${g === singleGame ? "on" : ""}" data-singlegame="${g}">${GAME_NAME[g]}</button>`).join("")}</div>
    <form class="manual" id="singleForm" autocomplete="off"><input id="singleQuery" type="search" placeholder="${esc(SINGLE_PH[singleGame])}" aria-label="Code d'extension ou nom de la carte" autocapitalize="off" spellcheck="false"></form>
    <p class="muted small">Ajoutée à la session « ${esc(current.name)} ». Tu règles ensuite langue, état, prix et commentaire.</p>
    <div class="suggest" id="singleSuggest" hidden></div>`);
  if (singleGame !== "ygo") ensureGame(singleGame);
  setTimeout(() => $("singleQuery")?.focus(), 50);
}
$("addSinglesBtn").addEventListener("click", openSinglesSheet);
$("bulkBody").addEventListener("input", (e) => {
  if (e.target.id !== "singleQuery") return;
  clearTimeout(singleT); singleT = setTimeout(singleSearch, 150);
});
$("bulkBody").addEventListener("submit", (e) => { if (e.target.id === "singleForm") { e.preventDefault(); clearTimeout(singleT); singleSearch(); $("singleQuery").blur(); } });
$("bulkBody").addEventListener("click", (e) => {
  const sg = e.target.closest("[data-singlegame]");
  if (sg) {
    singleGame = sg.dataset.singlegame;
    $("singleGames").querySelectorAll(".seg").forEach((b) => b.classList.toggle("on", b === sg));
    $("singleQuery").placeholder = SINGLE_PH[singleGame];
    if (singleGame !== "ygo") ensureGame(singleGame);
    singleSearch(); return;
  }
  if (e.target.closest("[data-sback]")) return singleSearch();
  const gb = e.target.closest("[data-sgroup]"); if (gb) return singleGroup(Number(gb.dataset.sgroup));
  const b = e.target.closest("[data-single]"); if (!b) return;
  const h = singleHits[Number(b.dataset.single)], g = singleGame; if (!h) return;
  const it = makeItem({ key: h.key, code: singleCode(g, h.key), region: g === "ygo" ? REGION_OF[settings.lang] || "FR" : "", game: g });
  const c = it.cands.find((x) => x.card === h.card && x.rarity === h.rarity && x.cm === h.cm) || it.cands.find((x) => x.card === h.card && x.rarity === h.rarity);
  if (c) applyCandidate(it, c);
  closeBulk();
  if (listMode !== "session") setListMode("session");
  if (listGame !== "all" && listGame !== g) listGame = "all";
  commit(it, "manual");
  openId = lastAdded?.id || null; renderList();
});
let toastT;
function toast(msg) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 2800); }

/* ================= account & sync (Supabase) ================= */
// Public project address and publishable key: safe in the app, the table's row-level security
// only lets each signed-in account read and write its own sessions.
const SUPA_URL = "https://rolyrskjpqlbsiirskko.supabase.co";
const SUPA_KEY = "sb_publishable_k30We2l_8JEPLvNjlxihgg_8lt2vdAd";
const sb = window.supabase?.createClient(SUPA_URL, SUPA_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, flowType: "implicit", storageKey: "cs-auth" } }) || null;
// Back from Google / Discord: the access comes in the address (#access_token=…), read it once and clean the address.
const oauthReturn = (() => {
  const h = new URLSearchParams(location.hash.slice(1)), q = new URLSearchParams(location.search);
  const r = { at: h.get("access_token"), rt: h.get("refresh_token"), err: h.get("error_description") || q.get("error_description") };
  if (r.at || r.err) history.replaceState(null, "", location.pathname);
  return r;
})();
let user = null, syncing = false, syncAgain = false, syncTimer = null, lastSync = store.get("cs-lastsync", 0);

function scheduleSync(ms = 2500) { if (!user) return; clearTimeout(syncTimer); syncTimer = setTimeout(sync, ms); }
const iso = (t) => new Date(Number.isFinite(t) ? t : Date.now()).toISOString();
const toRow = (s) => ({ id: s.id, name: s.name, items: s.items, created_at: iso(s.createdAt || s.updatedAt), updated_at: iso(s.updatedAt || s.createdAt), deleted: false });
const isAuthError = (e) => /jwt|token|401|PGRST30/i.test(`${e?.code} ${e?.message} ${e?.status}`);
async function sync() {
  if (!sb || !user || !navigator.onLine || !dataReady) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true; setCloud("busy");
  let skipped = [];
  try {
    // Light first pass: only names and dates. The cards of a session are downloaded only when it changed elsewhere.
    const HEAD = "id,name,created_at,updated_at,deleted";
    let { data: remote, error } = await sb.from("scan_sessions").select(HEAD);
    if (error && isAuthError(error)) {
      // access expired while the app was closed: renew it once, then retry
      const { error: re } = await sb.auth.refreshSession();
      if (re) throw re;
      ({ data: remote, error } = await sb.from("scan_sessions").select(HEAD));
    }
    if (error) throw error;
    const dead = store.get("cs-deleted", []);
    const byId = new Map(remote.map((r) => [r.id, r]));
    const needItems = remote.filter((r) => {
      if (r.deleted || dead.some((d) => d.id === r.id && d.at >= Date.parse(r.updated_at))) return false;
      const l = sessions.find((s) => s.id === r.id);
      return !l || Date.parse(r.updated_at) > (l.updatedAt || 0);
    }).map((r) => r.id);
    const remoteItems = new Map();
    for (let i = 0; i < needItems.length; i += 10) {
      const { data, error: ei } = await sb.from("scan_sessions").select("id,items").in("id", needItems.slice(i, i + 10));
      if (ei) throw ei;
      for (const r of data) remoteItems.set(r.id, r.items || []);
    }
    let changedLocal = false;
    // 1. bring remote changes in
    for (const r of remote) {
      const rt = Date.parse(r.updated_at), l = sessions.find((s) => s.id === r.id);
      if (r.deleted) { if (l && (l.updatedAt || 0) <= rt) { sessions = sessions.filter((s) => s !== l); changedLocal = true; } continue; }
      if (!remoteItems.has(r.id)) continue;
      fixItems(remoteItems.get(r.id));
      if (!l) { sessions.push({ id: r.id, name: r.name, items: remoteItems.get(r.id), createdAt: Date.parse(r.created_at), updatedAt: rt }); changedLocal = true; }
      else { l.name = r.name; l.items = remoteItems.get(r.id); l.updatedAt = rt; changedLocal = true; }
    }
    // 2. send local changes and deletions out
    // (a brand-new empty session stays local until it holds a card, so devices don't pile up empty lists)
    const up = sessions.filter((s) => { const r = byId.get(s.id); return r ? (s.updatedAt || 0) > Date.parse(r.updated_at) : s.items.length > 0; }).map(toRow);
    // Deleted sessions are sent as "deleted" rows with every column filled: in a batch, a missing
    // column is sent as null, and created_at may not be null.
    for (const d of dead) if (!byId.get(d.id)?.deleted) {
      const r = byId.get(d.id);
      up.push({ id: d.id, name: r?.name || "", items: [], created_at: r?.created_at || iso(d.at), updated_at: iso(d.at), deleted: true });
    }
    if (up.length) {
      const { error: e2 } = await sb.from("scan_sessions").upsert(up, { defaultToNull: false });
      if (e2) {
        if (isAuthError(e2)) throw e2;
        // One bad session must not block the others: send them one by one and set aside the ones refused.
        for (const row of up) {
          const { error: e3 } = await sb.from("scan_sessions").upsert([row], { defaultToNull: false });
          if (e3) { console.warn("session refused", row.id, e3); skipped.push({ row, e: e3 }); }
        }
      }
    }
    store.set("cs-deleted", []);
    if (changedLocal) {
      if (!sessions.length) sessions = [newSession()];
      sessions.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
      if (!sessions.includes(current)) { current = sessions[0]; lastAdded = null; }
      else items = current.items;
      items = current.items;
      persist(); renderList(); renderSessionBar(); renderLast();
      if (!$("sheet").hidden) renderSessions();
    }
    lastSync = Date.now(); store.set("cs-lastsync", lastSync);
    if (skipped.length) {
      const e = skipped[0].e, name = skipped[0].row.name || "session supprimée";
      setCloud("err", `${skipped.length} session(s) non envoyée(s), dont « ${name} » (${[e.code, e.message].filter(Boolean).join(" · ").slice(0, 140)}). Les autres sont synchronisées.`);
    } else setCloud("ok");
  } catch (e) {
    console.warn(e);
    const detail = [e?.code, e?.message || String(e)].filter(Boolean).join(" · ").slice(0, 160);
    setCloud("err", `La synchronisation a échoué (${detail}). Nouvel essai automatique.`);
  } finally {
    syncing = false;
    if (syncAgain) { syncAgain = false; scheduleSync(500); }
  }
}
function setCloud(state, msg) {
  $("cloudDot").className = "cloud " + (state || "");
  if (!user) return;
  updateHomeSync(state);
  if (view === "home" && state === "ok") renderHome();
  $("accStatus").textContent = msg || (state === "busy" ? "Synchronisation…" : lastSync ? `Synchronisé à ${new Date(lastSync).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : "Connecté");
}
function renderAccount() {
  const on = !!user;
  $("accTitle").textContent = on ? (user.email || user.user_metadata?.full_name || "Compte connecté") : "Compte";
  $("accGuest").hidden = on; $("accActions").hidden = !on;
  if (on) setCloud(lastSync ? "ok" : "");
  else { $("cloudDot").className = "cloud"; $("accStatus").textContent = "Sans compte : tes sessions restent sur cet appareil."; }
  updateHomeSync();
}
let authMode = "in";
$("authMode").addEventListener("click", (e) => {
  const b = e.target.closest("[data-mode]"); if (!b) return;
  authMode = b.dataset.mode;
  $("authMode").querySelectorAll(".seg").forEach((s) => s.classList.toggle("on", s === b));
  $("authSubmit").textContent = authMode === "up" ? "Créer mon compte" : "Se connecter";
  $("loginPass").setAttribute("autocomplete", authMode === "up" ? "new-password" : "current-password");
});
$("guestBtn").addEventListener("click", () => { store.set("cs-guest", true); showView("home"); });
$("toAuthBtn").addEventListener("click", () => showView("auth"));
// E-mail + password: works without an e-mail sending service (Supabase "Confirm email" turned off).
function authError(m = "") {
  if (/invalid login credentials/i.test(m)) return "E-mail ou mot de passe incorrect.";
  if (/already registered|already exists/i.test(m)) return "Ce compte existe déjà : utilise « Se connecter ».";
  if (/password should be|at least/i.test(m)) return "Mot de passe trop court : 8 caractères minimum.";
  if (/email not confirmed/i.test(m)) return "Compte non confirmé : désactive « Confirm email » dans Supabase (voir le guide).";
  if (/rate limit|too many/i.test(m)) return "Trop de tentatives : réessaie dans une minute.";
  if (/fetch|network/i.test(m)) return "Pas de connexion internet.";
  if (/provider is not enabled|unsupported provider/i.test(m)) return "Ce mode de connexion n'est pas encore activé.";
  if (/access_denied|denied|cancel/i.test(m)) return "Connexion annulée.";
  return "Connexion impossible : " + m;
}
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!sb) { toast("Connexion indisponible pour le moment. Vérifie ta connexion internet."); return; }
  const email = $("loginEmail").value.trim(), password = $("loginPass").value;
  if (!email || password.length < 8) { toast("Entre ton e-mail et un mot de passe d'au moins 8 caractères."); return; }
  const signup = authMode === "up";
  $("authSubmit").disabled = true; $("authSubmit").textContent = signup ? "Création…" : "Connexion…";
  const { data, error } = signup ? await sb.auth.signUp({ email, password }) : await sb.auth.signInWithPassword({ email, password });
  $("authSubmit").disabled = false; $("authSubmit").textContent = signup ? "Créer mon compte" : "Se connecter";
  if (error) { toast(authError(error.message)); return; }
  if (signup && !data.session) { toast(authError("email not confirmed")); return; }
  user = data.session.user; store.set("cs-guest", false);
  $("loginPass").value = ""; renderAccount(); showView("home");
  toast(signup ? "Compte créé, bienvenue !" : "Connecté");
});
// Google / Discord: shown only once turned on in Supabase (Authentication → Providers).
async function showOAuthButtons() {
  try {
    const r = await fetch(`${SUPA_URL}/auth/v1/settings`, { headers: { apikey: SUPA_KEY }, cache: "no-store" });
    const ext = (await r.json()).external || {};
    let any = false;
    for (const b of document.querySelectorAll("[data-provider]")) { b.hidden = !ext[b.dataset.provider]; any ||= !b.hidden; }
    $("oauthBox").hidden = !any;
  } catch { /* offline: e-mail only */ }
}
$("oauthBox").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-provider]"); if (!b) return;
  if (!sb || !navigator.onLine) { toast("Pas de connexion internet."); return; }
  b.disabled = true;
  const { error } = await sb.auth.signInWithOAuth({ provider: b.dataset.provider, options: { redirectTo: location.origin + location.pathname } });
  if (error) { b.disabled = false; toast(authError(error.message)); }
  setTimeout(() => { b.disabled = false; }, 8000); // came back without signing in
});
if (sb) showOAuthButtons();
if (sb && oauthReturn.at) {
  store.set("cs-guest", false);
  sb.auth.setSession({ access_token: oauthReturn.at, refresh_token: oauthReturn.rt || "" })
    .then(({ error }) => toast(error ? authError(error.message) : "Connecté"));
} else if (oauthReturn.err) setTimeout(() => toast(authError(oauthReturn.err)), 600);
$("syncBtn").addEventListener("click", () => sync());
$("logoutBtn").addEventListener("click", async () => {
  await sb.auth.signOut(); store.set("cs-guest", false);
  showView("auth"); toast("Déconnecté. Tes sessions restent sur cet appareil.");
});
// First screen: the home page when signed in (or when the person chose to go on without an account), else sign-in.
let routed = false;
// A session saved on this phone counts as signed in right away: confirming it with Supabase can take
// several seconds after a long pause (the access token is renewed first), and we must not show the
// sign-in screen meanwhile. If the session really is invalid, Supabase sends SIGNED_OUT and we go back.
const hasStoredSession = () => { try { return !!localStorage.getItem("cs-auth"); } catch { return false; } };
function route() {
  if (routed) return; routed = true;
  showView(user || hasStoredSession() || oauthReturn.at || store.get("cs-guest", false) ? "home" : "auth");
  $("splash").hidden = true;
}
setTimeout(route, 2500); // never stay on the splash (no network, auth library missing…)
if (sb) {
  sb.auth.onAuthStateChange((ev, session) => {
    const was = user?.id; user = session?.user || null; renderAccount();
    if (user && user.id !== was) scheduleSync(200);
    if (ev === "INITIAL_SESSION") route();
    if (user && view === "auth" && ev !== "SIGNED_OUT") showView("home"); // session confirmed after a slow start
    if (ev === "SIGNED_OUT" && view && view !== "auth") showView("auth");
    if (view === "home") renderHome();
  });
  window.addEventListener("online", () => scheduleSync(500));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) scheduleSync(800); });
  setInterval(() => { if (!document.hidden) scheduleSync(0); }, 60000);
}

/* ================= boot ================= */
bindSettings(); renderList(); renderSessionBar(); renderLast(); renderAccount(); renderStockInfo(); loadData(); loadSessions();
if (!sb) route();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(() => {});
window.__cs = { // debug helpers
  binderCards, binderReadCard, scanBinderPages, setCam(c) { cam = c; }, useScanner(s) { visualScanner = s; engineP = null; }, /* tests: replays use their own scanner, the code reader follows it */ getEngine, readCodeArea, askVisualCard, askVersion, replayVisualSession, get rec() { return rec; }, enhance, turnedStrip, readCodeStrip, replayFrame, passcodeIn, byPasscode, matchAll, matchManual, matchRiftbound, matchOnePiece, matchPokemon, pickByName, readOnePieceLang, guideInVideo, get EXTRA() { return EXTRA; }, makeItem, get RB() { return RB; }, buildCsv, grab, detectText, recognize, readCodes, celebrate, get items() { return items; }, get DATA() { return DATA; },
  async testStream(s) { stream = s; video.srcObject = s; await video.play(); await getEngine(); scanning = wantScan = true; reads = []; changed = true; loop(); },
};

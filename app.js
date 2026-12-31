// Flip – Vokabelkarten
// Vokabeln: data.csv aus dem Repo. Lernstände: Firestore unter users/<uid>/flip/state,
// zusätzlich lokal im Browser, damit alles sofort da ist und offline nichts verloren geht.
// ?demo=1 startet ohne Konto, der Lernstand bleibt dann nur in diesem Browser.

import { firebaseConfig } from "./firebase-config.js";

const CSV_URL = "https://raw.githubusercontent.com/dr-oc-ms/flip/main/data.csv";
const FB = "https://www.gstatic.com/firebasejs/11.0.2/";
const DEMO = new URLSearchParams(location.search).has("demo");
const SAFE_SAMPLE_SIZE = 15;
const LEVELS = 5;         // Orangestufen der Kacheln: eine je geschaffter Runde, ab der fünften volles Orange

const $ = (s) => document.querySelector(s);
const root = document.documentElement;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
};

/* ---------- Zustand ---------- */
let SETS = {};            // Name -> [{ id, en, de, ex }]
let NAMES = [];
let selected = null;
let dir = "de-en";        // startet immer auf Deutsch -> Englisch, das ist gewollt
let user = null;
let fb = null;
let under = "";           // die Karten unter der aktuellen Karte, einmal pro Runde gewürfelt

/* Lernstand je Stapel: { pool: [ids], done: [ids], finished: Anzahl Runden, last: Zeit der letzten Runde, at: Änderungszeit }
   pool und done leer = keine Runde offen. Beim Abgleich gewinnt je Stapel der neuere Stand (at). */
let state = {};
let dirty = new Set();
let saveTimer = null;

/* ---------- Vokabeln ---------- */
function buildSets(csv) {
  // fastMode muss aus bleiben: sonst trennt PapaParse auch Kommas innerhalb von Anführungszeichen
  const rows = Papa.parse(csv.replace(/\r\n?/g, "\n"), { header: true, skipEmptyLines: true, delimiter: ",", newline: "\n", fastMode: false }).data;
  const sets = {};
  for (const r of rows) {
    const v = (k) => (r[k] || "").trim();
    const name = v("Flip");
    if (!name || !v("English")) continue;
    const list = (sets[name] = sets[name] || []);
    // Der Beispielsatz und die Übersetzung dürfen sich ändern, ohne dass der Lernstand verloren geht
    let id = v("English"), n = 2;
    while (list.some((w) => w.id === id)) id = v("English") + " #" + n++;
    list.push({ id, en: v("English"), de: v("German"), ex: v("In a Sentence") });
  }
  return sets;
}
async function loadWords() {
  const err = $("#data-error");
  try {
    const res = await fetch(CSV_URL + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const csv = await res.text();
    SETS = buildSets(csv);
    if (!Object.keys(SETS).length) throw new Error("Keine Vokabeln in data.csv");
    store.set("flip:csv", csv);
    err.hidden = true;
  } catch (e) {
    console.warn("Vokabeln nicht geladen", e);
    const old = store.get("flip:csv");
    SETS = old && window.Papa ? buildSets(old) : {};
    err.textContent = old && window.Papa ? "Keine Verbindung. Du siehst die zuletzt geladenen Vokabeln." : "Die Vokabeln konnten nicht geladen werden. Bitte lade die Seite neu.";
    err.hidden = false;
  }
  NAMES = Object.keys(SETS).sort((a, b) => a.localeCompare(b, "de", { numeric: true }));
  if (!SETS[selected]) selected = NAMES[0] || null;
}
const isSafe = (name) => /safe/i.test(name);
const words = (n) => n + (n === 1 ? " Vokabel" : " Vokabeln");
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/* ---------- Runden ---------- */
const entry = (name) => state[name] || { pool: [], done: [], finished: 0, last: 0, at: 0 };
/* Offene Runde, abgeglichen mit der aktuellen Liste: gelöschte Vokabeln fallen raus, neue kommen dazu */
function round(name) {
  const e = entry(name);
  if (!e.pool.length || !SETS[name]) return null;
  const ids = new Set(SETS[name].map((w) => w.id));
  const pool = e.pool.filter((id) => ids.has(id));
  const done = e.done.filter((id) => ids.has(id));
  if (!isSafe(name)) for (const id of ids) if (!pool.includes(id) && !done.includes(id)) pool.push(id);
  return pool.length ? { pool, done } : null;
}
function put(name, part) {
  const old = entry(name);
  // Immer neuer als der bisherige Stand, auch wenn die Uhr eines Geräts nachgeht
  state[name] = { ...old, ...part, at: Math.max(Date.now(), old.at + 1) };
  saveCache();
  if (DEMO) return;
  dirty.add(name);
  saveDirty();
  setSync("Speichere …");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(sync, 800);
}
function newRound(name) {
  const ids = shuffle(SETS[name].map((w) => w.id));
  put(name, { pool: isSafe(name) ? ids.slice(0, SAFE_SAMPLE_SIZE) : ids, done: [] });
}

/* ---------- Speichern ---------- */
const key = () => "flip:state:" + user.uid;
const dirtyKey = () => "flip:dirty:" + user.uid;
function clean(raw) {
  const out = {};
  const ids = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string") : []);
  const num = (n) => (Number.isFinite(n) ? n : 0);
  for (const k in raw || {}) {
    const e = raw[k];
    if (e && typeof e === "object") out[k] = { pool: ids(e.pool), done: ids(e.done), finished: num(e.finished), last: num(e.last), at: num(e.at) };
  }
  return out;
}
function loadCache() {
  state = {}; dirty = new Set();
  try { state = clean(JSON.parse(store.get(key()) || "{}")); } catch (e) {}
  try { dirty = new Set(JSON.parse(store.get(dirtyKey()) || "[]")); } catch (e) {}
}
const saveCache = () => store.set(key(), JSON.stringify(state));
const saveDirty = () => store.set(dirtyKey(), JSON.stringify([...dirty]));
const setSync = (t) => { $("#sync").textContent = t; };

/* Holt den Online-Stand, führt ihn je Stapel zusammen und schreibt nur, was hier neuer ist.
   Als Transaktion, damit zwei Geräte sich nicht gegenseitig überschreiben. */
let syncing = null;
async function sync() {
  if (!fb || !user) return;
  clearTimeout(saveTimer);
  if (syncing) { await syncing; if (!dirty.size) return; }
  syncing = runSync();
  try { await syncing; } finally { syncing = null; }
}
async function runSync() {
  const uid = user.uid;
  const sent = new Map([...dirty].map((n) => [n, state[n]]));
  try {
    const { doc, getDoc, runTransaction } = fb.fs;
    const ref = doc(fb.db, "users", uid, "flip", "state");
    let remote;
    if (sent.size) {
      await runTransaction(fb.db, async (tx) => {
        const snap = await tx.get(ref);
        remote = clean(snap.exists() ? snap.data().sets : {});
        let write = false;
        for (const [n, e] of sent) if (e && e.at > (remote[n] ? remote[n].at : 0)) { remote[n] = e; write = true; }
        if (write) tx.set(ref, { sets: remote, updatedAt: Date.now() });
      });
    } else {
      const snap = await getDoc(ref);
      remote = clean(snap.exists() ? snap.data().sets : {});
    }
    if (!user || user.uid !== uid) return;
    for (const n in remote) if (remote[n].at > entry(n).at) state[n] = remote[n];
    for (const [n, e] of sent) if (!state[n] || state[n] === e || state[n].at <= (remote[n] ? remote[n].at : 0)) dirty.delete(n);
    saveCache(); saveDirty();
    setSync(dirty.size ? "Speichere …" : "Gespeichert ✓");
    if (!$("#home").hidden) renderHome();
  } catch (e) {
    console.warn("Abgleich fehlgeschlagen", e);
    if (!user || user.uid !== uid) return;
    setSync(e && e.code === "permission-denied"
      ? "Online-Speichern ist noch nicht freigeschaltet. Dein Stand liegt auf diesem Gerät."
      : "Offline. Dein Stand liegt auf diesem Gerät und wird später gespeichert.");
  }
}

/* ---------- Übersicht ---------- */
function show(id) {
  for (const v of ["loading", "login", "home", "learn"]) $("#" + v).hidden = v !== id;
  window.scrollTo(0, 0);  // alle Ansichten teilen sich eine Scroll-Position
}
const DIAMOND = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l9 10-9 10-9-10z"/></svg>';
function renderHome() {
  $("#grid").innerHTML = NAMES.map((name) => {
    const r = round(name), e = entry(name), num = name.match(/\d+/);
    const label = isSafe(name) ? DIAMOND : num ? Number(num[0]) : esc(name);
    const total = r ? r.pool.length + r.done.length : 0;
    const level = Math.min(LEVELS, e.finished);
    const cls = "tile" + (level ? " lv lv" + level : "") + (isSafe(name) || num ? "" : " is-text");
    const status = (e.finished ? `, ${e.finished}-mal geschafft` : "") + (r ? `, ${r.done.length} von ${total} gelernt` : "");
    return `<button type="button" class="${cls}" data-set="${esc(name)}" aria-pressed="${name === selected}" aria-label="${esc(name)}, ${words(SETS[name].length)}${status}">${label}${r ? `<span class="part"><i style="width:${(100 * r.done.length) / total}%"></i></span>` : ""}</button>`;
  }).join("");

  $("#current").hidden = !selected;
  $("#list-title").hidden = !selected;
  if (!selected) { $("#list").innerHTML = ""; return; }
  const r = round(selected), e = entry(selected), n = SETS[selected].length;
  $("#cur-name").textContent = selected;
  let info = words(n);
  if (r) info = `${r.done.length} von ${r.pool.length + r.done.length} gelernt`;
  else if (e.finished) info += `, ${e.finished}-mal geschafft, zuletzt am ` + new Date(e.last).toLocaleDateString("de-DE", { day: "numeric", month: "numeric" });
  else if (isSafe(selected) && n > SAFE_SAMPLE_SIZE) info += `, ${SAFE_SAMPLE_SIZE} zufällige pro Runde`;
  $("#cur-info").textContent = info;
  $("#cur-bar").hidden = !r;
  if (r) $("#cur-bar i").style.width = (100 * r.done.length) / (r.pool.length + r.done.length) + "%";
  $("#learn-btn").textContent = r ? "Weiterlernen" : "Stapel lernen";
  $("#restart-btn").hidden = !r || !r.done.length;
  $("#list").innerHTML = SETS[selected].map((w) =>
    `<div class="row"><p class="en" lang="en">${esc(w.en)}</p><p class="de">${esc(w.de)}</p>${w.ex ? `<p class="ex" lang="en">${esc(w.ex)}</p>` : ""}</div>`).join("");
}
function select(name) { selected = name; renderHome(); }

/* ---------- Lernen ---------- */
function startLearning(fresh) {
  if (!selected) return;
  if (fresh || !round(selected)) newRound(selected);
  // Drei Karten darunter in verschiedenen Ecken, einmal pro Start gewürfelt
  const corners = shuffle([[1, 1], [1, -1], [-1, 1], [-1, -1]]).slice(0, 3);
  under = corners.map(([h, v], i) => {
    const x = h * [16, 13, 10][i], rot = (h * v * (1 + Math.random() * 1.2)).toFixed(1);
    return `<div class="under" style="background:var(--paper${i < 2 ? 3 : 2});transform:translateX(${x}px) rotate(${rot}deg)"></div>`;
  }).join("");
  $("#learn-name").textContent = selected;
  show("learn");
  renderCard();
}
function progress(done, total) {
  $("#learn-bar i").style.width = (100 * done) / total + "%";
}
function renderCard() {
  const r = round(selected);
  $("#actions").hidden = $(".keys").hidden = !r;
  if (!r) return renderFinish();
  progress(r.done.length, r.pool.length + r.done.length);
  $("#left").textContent = r.pool.length;
  const w = SETS[selected].find((x) => x.id === r.pool[0]);
  const side = (lang) => {
    const t = w[lang];
    return `<span class="in"><span class="word${t.length > 45 ? " long" : ""}${/[^\s\/-]{16}/.test(t) ? " hyph" : ""}" lang="${lang}">${esc(t)}</span>${lang === "en" && w.ex ? `<span class="ex" lang="en">${esc(w.ex)}</span>` : ""}</span>`;
  };
  const [a, b] = dir.split("-");
  $("#stack").innerHTML = under + `<div class="flash" id="flash" data-id="${esc(w.id)}" role="button" tabindex="0" aria-label="Karte umdrehen"><span class="face front">${side(a)}</span><span class="face back" aria-hidden="true">${side(b)}</span></div>`;
}
function renderFinish() {
  progress(1, 1);
  $("#stack").innerHTML = `<div class="finish"><div class="well"><div class="knob"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>Geschafft</div></div>
    <p>${isSafe(selected) ? "Die Vokabeln sitzen noch." : `Du hast alle Vokabeln aus ${esc(selected)} mindestens einmal gewusst. Wenn du dir sicher bist, stell sie im Google Sheet auf „Stapel safe“ um.`}</p>
    <button type="button" class="cta" id="finish-btn">Zur Übersicht</button></div>`;
}
function flip() {
  const c = $("#flash");
  if (!c || c.dataset.gone) return;
  const f = c.classList.toggle("is-flipped");
  c.querySelector(".front").setAttribute("aria-hidden", f);
  c.querySelector(".back").setAttribute("aria-hidden", !f);
}
function answer(known) {
  const c = $("#flash"), r = round(selected);
  if (!c || !r || c.dataset.gone) return;  // schnelles Doppeltippen überspringt keine Karte
  c.dataset.gone = "1";
  c.classList.add(known ? "go-known" : "go-again");
  // Die sichtbare Karte zählt, auch wenn der Abgleich den Stapel inzwischen verändert hat
  const id = c.dataset.id, rest = r.pool.filter((x) => x !== id);
  if (!known) put(selected, { pool: [...rest, id], done: r.done.filter((x) => x !== id) });
  else if (rest.length) put(selected, { pool: rest, done: [...r.done.filter((x) => x !== id), id] });
  else put(selected, { pool: [], done: [], finished: entry(selected).finished + 1, last: Date.now() });
  setTimeout(() => { if (!$("#learn").hidden) renderCard(); }, 190);
}
function goHome() {
  show("home");
  renderHome();
  if (dirty.size) sync();
}

/* ---------- Zurücksetzen ---------- */
function openReset() {
  $("#reset-step1").hidden = false;
  $("#reset-step2").hidden = true;
  $("#reset-word").value = "";
  $("#reset-go").disabled = true;
  $("#reset").hidden = false;
  $("#reset-next").focus();
}
function closeReset() { $("#reset").hidden = true; }
const resetWordOk = () => /^l(ö|oe)schen$/i.test($("#reset-word").value.normalize("NFC").trim());
function doReset() {
  if (!resetWordOk()) return;
  // Jeden Stapel als neuer Nullstand sichern, sonst holt der Abgleich alte Stände anderer Geräte zurück
  for (const name of new Set([...NAMES, ...Object.keys(state)])) put(name, { pool: [], done: [], finished: 0, last: 0 });
  closeReset();
  renderHome();
}

/* ---------- Richtung und Theme ---------- */
const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
function renderDir() {
  const [a, b] = dir.toUpperCase().split("-");
  document.querySelectorAll("[data-dir]").forEach((el) => {
    el.innerHTML = a + ARROW + b;
    el.setAttribute("aria-label", dir === "de-en" ? "Richtung: Deutsch nach Englisch, umschalten" : "Richtung: Englisch nach Deutsch, umschalten");
  });
}
function toggleDir() {
  dir = dir === "de-en" ? "en-de" : "de-en";
  renderDir();
  if (!$("#learn").hidden && round(selected)) renderCard();
}
function applyTheme(t) {
  root.className = t === "dark" ? "t-dark" : "t-light";
  document.querySelectorAll("[data-theme-toggle]").forEach((b) => b.setAttribute("aria-checked", String(t === "dark")));
  $('meta[name="theme-color"]').setAttribute("content", t === "dark" ? "#1a181e" : "#efeeec");
}

/* ---------- Ereignisse ---------- */
function bind() {
  applyTheme(store.get("flip:theme") || "light");
  document.querySelectorAll("[data-theme-toggle]").forEach((b) => b.addEventListener("click", () => {
    const t = root.classList.contains("t-dark") ? "light" : "dark";
    applyTheme(t); store.set("flip:theme", t);
  }));
  renderDir();
  document.querySelectorAll("[data-dir]").forEach((b) => b.addEventListener("click", toggleDir));
  $("#grid").addEventListener("click", (e) => { const t = e.target.closest("[data-set]"); if (t) select(t.dataset.set); });
  $("#learn-btn").addEventListener("click", () => startLearning(false));
  $("#restart-btn").addEventListener("click", () => startLearning(true));
  $("#back-btn").addEventListener("click", goHome);
  $("#again-btn").addEventListener("click", () => answer(false));
  $("#known-btn").addEventListener("click", () => answer(true));
  $("#stack").addEventListener("click", (e) => { if (e.target.closest("#finish-btn")) goHome(); else if (e.target.closest("#flash")) flip(); });
  $("#logout").addEventListener("click", logout);
  $("#reset-open").addEventListener("click", openReset);
  $("#reset-cancel1").addEventListener("click", closeReset);
  $("#reset-cancel2").addEventListener("click", closeReset);
  $("#reset-next").addEventListener("click", () => { $("#reset-step1").hidden = true; $("#reset-step2").hidden = false; $("#reset-word").focus(); });
  $("#reset-word").addEventListener("input", () => { $("#reset-go").disabled = !resetWordOk(); });
  $("#reset-word").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doReset(); } });
  $("#reset-go").addEventListener("click", doReset);
  $("#reset").addEventListener("click", (e) => { if (e.target.id === "reset") closeReset(); });
  window.addEventListener("online", sync);
  document.addEventListener("visibilitychange", () => {
    // Beim Verlassen sofort sichern, beim Zurückkommen den Stand anderer Geräte holen
    if (document.visibilityState === "hidden" ? dirty.size : true) sync();
  });
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if (!$("#reset").hidden) { if (e.key === "Escape") closeReset(); return; }  // Kürzel ruhen, solange der Dialog offen ist
    const onButton = document.activeElement && document.activeElement.tagName === "BUTTON";
    let act = null;
    if (!$("#home").hidden) {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      const next = step && NAMES[NAMES.indexOf(selected) + step];
      if (next) act = () => select(next);
      else if (e.key === "Enter" && !onButton) act = () => startLearning(false);
    } else if (!$("#learn").hidden) {
      if (e.key === "Escape") act = goHome;
      else if ($("#finish-btn")) { if (e.key === "Enter") act = goHome; }
      else if (e.key === " " || (e.key === "Enter" && !onButton)) act = flip;
      else if (e.key === "ArrowLeft") act = () => answer(false);
      else if (e.key === "ArrowRight") act = () => answer(true);
    }
    if (!act) return;
    e.preventDefault();
    if (document.activeElement) document.activeElement.blur();  // sonst löst die Leertaste den Button zusätzlich aus
    act();
  });
}

/* ---------- Anmeldung ---------- */
function authMessage(e) {
  const c = (e && e.code) || "";
  if (["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found", "auth/invalid-login-credentials"].includes(c)) return "E-Mail oder Passwort stimmt nicht.";
  if (c === "auth/invalid-email") return "Bitte eine gültige E-Mail-Adresse eingeben.";
  if (c === "auth/too-many-requests") return "Zu viele Versuche. Bitte warte kurz und versuche es dann noch einmal.";
  if (c === "auth/network-request-failed") return "Keine Verbindung. Bitte prüfe dein Internet.";
  if (c === "auth/user-disabled") return "Dieses Konto ist gesperrt.";
  return "Das hat nicht geklappt. Bitte versuche es noch einmal.";
}
function bindLogin() {
  const err = $("#login-error"), btn = $("#login-btn");
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const email = $("#email").value.trim(), pw = $("#pw").value;
    if (!email || !pw) { err.textContent = "Bitte E-Mail und Passwort eingeben."; return; }
    if (!fb) { err.textContent = "Keine Verbindung zur Anmeldung. Bitte lade die Seite neu."; return; }
    btn.disabled = true; btn.textContent = "Anmelden …";
    try {
      await fb.api.signInWithEmailAndPassword(fb.auth, email, pw);
      $("#pw").value = "";
    } catch (x) { err.textContent = authMessage(x); }
    btn.disabled = false; btn.textContent = "Anmelden";
  });
  $("#reset-btn").addEventListener("click", async () => {
    const email = $("#email").value.trim();
    if (!email) { err.textContent = "Trag oben deine E-Mail ein, dann bekommst du einen Link."; return; }
    if (!fb) { err.textContent = "Keine Verbindung zur Anmeldung. Bitte lade die Seite neu."; return; }
    try {
      await fb.api.sendPasswordResetEmail(fb.auth, email);
      err.textContent = "Falls es ein Konto gibt, ist eine Mail zum Zurücksetzen unterwegs.";
    } catch (x) { err.textContent = authMessage(x); }
  });
}
async function logout() {
  if (DEMO) { location.href = location.pathname; return; }
  if (dirty.size) await sync();  // erst sichern, dann abmelden
  store.del("flip:uid");
  if (fb) try { await fb.api.signOut(fb.auth); return; } catch (e) {}
  user = null; show("login");
}
async function enter(u) {
  user = { uid: u.uid, email: u.email || "" };
  loadCache();
  $("#who").textContent = user.email;
  await words$;
  if (!user || user.uid !== u.uid) return;
  renderHome();
  show("home");
}

/* ---------- Start ---------- */
let words$;
async function start() {
  bind();
  words$ = loadWords();
  if (DEMO) {
    setSync("Ohne Konto: Dein Lernstand bleibt nur in diesem Browser.");
    $("#logout").textContent = "Zur Anmeldung";
    return enter({ uid: "demo" });
  }
  bindLogin();
  try {
    const [appM, authM, fsM] = await Promise.all(["app", "auth", "firestore"].map((m) => import(`${FB}firebase-${m}.js`)));
    const app = appM.initializeApp(firebaseConfig);
    fb = { api: authM, fs: fsM, auth: authM.getAuth(app), db: fsM.getFirestore(app) };
  } catch (e) {
    console.error(e);
    // Ohne Netz: mit dem zuletzt angemeldeten Konto lokal weiterlernen
    const uid = store.get("flip:uid");
    if (uid) { await enter({ uid }); setSync("Offline. Dein Stand liegt auf diesem Gerät und wird später gespeichert."); return; }
    show("login");
    $("#login-error").textContent = "Keine Verbindung zur Anmeldung. Bitte lade die Seite neu.";
    return;
  }
  fb.api.onAuthStateChanged(fb.auth, async (u) => {
    if (!u) { user = null; state = {}; dirty = new Set(); show("login"); return; }
    store.set("flip:uid", u.uid);
    await enter(u);
    setSync("Lade …");
    sync();
  });
}
start();

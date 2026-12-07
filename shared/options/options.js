// FlagScout — page d'options : saisie et test des clés API (VirusTotal, ipapi.is)

const t = (key) => browser.i18n.getMessage(key) || key; // raccourci i18n (texte localisé)
const $ = (id) => document.getElementById(id);           // raccourci getElementById
const TEST_TIMEOUT_MS = 9000;                            // délai max d'un test de clé

// Construit un <svg class="ic"><use href="#id"/></svg> (sans innerHTML).
// Évite innerHTML pour rester conforme aux règles CSP de l'extension.
const SVG_NS = "http://www.w3.org/2000/svg";
function svgIcon(symbolId) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ic");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", "#" + symbolId);
  svg.appendChild(use);
  return svg;
}

// Ajoute un bouton « œil » qui affiche/masque la valeur de chaque champ clé.
function setupReveal() {
  for (const input of document.querySelectorAll(".field-input > input")) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-eye";
    const icon = svgIcon("ic-eye-off");
    btn.appendChild(icon);
    btn.setAttribute("aria-label", t("optReveal"));
    btn.addEventListener("click", () => {
      // Bascule entre type password (masqué) et text (révélé) + icône/aria
      const reveal = input.type === "password";
      input.type = reveal ? "text" : "password";
      icon.firstChild.setAttribute("href", reveal ? "#ic-eye" : "#ic-eye-off");
      btn.setAttribute("aria-label", reveal ? t("optHide") : t("optReveal"));
    });
    input.after(btn); // place le bouton juste après le champ
  }
}

// Traduit tous les éléments porteurs d'un attribut data-i18n et fixe la langue.
function applyI18n() {
  document.documentElement.lang = browser.i18n.getUILanguage();
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const msg = t(el.dataset.i18n);
    if (msg) el.textContent = msg;
  }
}

// Charge les clés enregistrées et les place dans les champs du formulaire.
async function load() {
  try {
    const { apiKeys } = await browser.storage.local.get("apiKeys");
    const k = apiKeys || {};
    $("vt-key").value = k.virustotal || "";
    $("ipapi-key").value = k.ipapi || "";
  } catch { /* storage indispo */ }
}

// Champs de clés : service ↔ ids du champ et de son statut
const FIELDS = [
  { service: "virustotal", input: "vt-key",    status: "vt-status" },
  { service: "ipapi",      input: "ipapi-key", status: "ipapi-status" },
];

// Met à jour l'élément de statut d'un champ (classe CSS + texte).
function setStatus(el, kind, text) {
  el.className = "test-status" + (kind ? " " + kind : "");
  el.textContent = text || "";
}

let savedMsgTimer = null; // minuterie d'effacement du message « Enregistré »

// À l'enregistrement : on teste chaque clé non vide et on n'enregistre que les
// valides (check individuel). Une clé invalide affiche une erreur et n'est pas
// sauvegardée ; une clé vide est retirée.
async function save(e) {
  e.preventDefault(); // empêche le rechargement de page du <form>

  // Récupère les clés déjà enregistrées (pour le cas « réseau KO » plus bas)
  let stored = {};
  try { ({ apiKeys: stored = {} } = await browser.storage.local.get("apiKeys")); } catch {}

  // Désactive le bouton d'envoi pendant les tests réseau
  const submit = (e.submitter) || $("keys-form").querySelector('button[type="submit"]');
  if (submit) submit.disabled = true;

  const newKeys = {};
  let hadError = false;

  for (const f of FIELDS) {
    const val = $(f.input).value.trim();
    const status = $(f.status);
    if (!val) { setStatus(status, ""); continue; } // vide → clé retirée

    setStatus(status, "is-pending", t("optTesting"));
    const r = await TESTERS[f.service](val); // teste la clé via son API

    if (r === "ok") {
      newKeys[f.service] = val;
      setStatus(status, "is-ok", t("optTestOk"));
    } else if (r === "err" && val === (stored[f.service] || "")) {
      // Clé inchangée + réseau indisponible → on préserve l'existant
      newKeys[f.service] = val;
      setStatus(status, "is-ko", t("optTestErr"));
    } else {
      // Clé refusée (ko) ou nouvelle clé non vérifiable (err) → non enregistrée
      hadError = true;
      setStatus(status, "is-ko", r === "err" ? t("optTestErr") : t("optTestKo"));
    }
  }

  try { await browser.storage.local.set({ apiKeys: newKeys }); } catch { /* storage indispo */ }

  if (submit) submit.disabled = false;

  // Message de confirmation, effacé après ~3 s (minuterie relancée à chaque
  // enregistrement, pour ne pas effacer trop tôt le message suivant)
  const msg = $("saved-msg");
  msg.classList.toggle("is-error", hadError);
  msg.textContent = hadError ? t("optSaveErrors") : t("optSaved");
  clearTimeout(savedMsgTimer);
  savedMsgTimer = setTimeout(() => { msg.textContent = ""; msg.classList.remove("is-error"); }, 3200);
}

// ─── Test des clés ──────────────────────────────────────
// Renvoie "ok" | "ko" | "empty" | "err"
//   ok    = clé valide
//   ko    = clé refusée par l'API
//   empty = champ vide
//   err   = réseau/timeout (impossible de vérifier)

// Teste une clé VirusTotal via une requête sur une IP connue.
async function testVirusTotal(key) {
  if (!key) return "empty";
  try {
    const res = await fetch("https://www.virustotal.com/api/v3/ip_addresses/8.8.8.8", {
      headers: { "x-apikey": key },
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (res.status === 401) return "ko";              // clé invalide
    if (res.ok || res.status === 429) return "ok";    // 429 = clé valide mais quota atteint
    return "err";
  } catch {
    return "err";
  }
}

// Teste une clé ipapi.is via une requête sur une IP connue.
async function testIpapi(key) {
  if (!key) return "empty";
  try {
    const res = await fetch(`https://api.ipapi.is/?q=8.8.8.8&key=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) return "ko"; // clé refusée
    if (res.status === 429) return "ok";                        // clé valide, quota du jour atteint
    if (!res.ok) return "err";
    const j = await res.json();
    if (j && j.error) return "ko";       // erreur applicative (clé invalide)
    if (j && j.location) return "ok";    // réponse exploitable
    return "err";
  } catch {
    return "err";
  }
}

// Table service → fonction de test correspondante
const TESTERS = { virustotal: testVirusTotal, ipapi: testIpapi };

// Handler du bouton « Tester » : lance le test du service ciblé et affiche le résultat.
async function onTest(e) {
  const btn = e.currentTarget;
  const input = $(btn.dataset.target);
  const status = $(btn.dataset.status);
  const tester = TESTERS[btn.dataset.service];
  if (!input || !status || !tester) return;

  btn.disabled = true;
  setStatus(status, "is-pending", t("optTesting"));

  const result = await tester(input.value.trim());

  // Traduit le code de retour en classe CSS + message localisé
  setStatus(
    status,
    result === "ok" ? "is-ok" : result === "empty" ? "" : "is-ko",
    result === "ok"    ? t("optTestOk")
    : result === "ko"    ? t("optTestKo")
    : result === "empty" ? t("optTestEmpty")
    :                      t("optTestErr"),
  );
  btn.disabled = false;
}

// Remplit la section « À propos » : version du manifeste et année courante.
function fillAbout() {
  try { $("about-version").textContent = browser.runtime.getManifest().version; } catch {}
  $("about-year").textContent = String(new Date().getFullYear());
}

// ─── Vérificateur de version ────────────────────────────
// Interroge l'API publique d'AMO pour connaître la dernière version publiée
// et la compare à la version installée. AMO est le seul store de publication.
const AMO_API = "https://addons.mozilla.org/api/v5/addons/addon/flagscout@gnrs.ca/";
const UPDATE_TIMEOUT_MS = 9000;
const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 h entre deux appels à AMO

// Compare deux versions « a.b.c » numériquement.
// Renvoie 1 si v1 > v2, -1 si v1 < v2, 0 si égales.
function compareVersions(v1, v2) {
  const a = String(v1).split(".").map((n) => parseInt(n, 10) || 0);
  const b = String(v2).split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

// Met à jour l'affichage de l'état de mise à jour.
function setUpdateState(kind, text, { showLink = false, showRecheck = false } = {}) {
  const box = $("about-update");
  const txt = $("about-update-text");
  const link = $("about-update-link");
  const recheck = $("about-update-recheck");
  box.hidden = false;
  box.className = "about-update" + (kind ? " is-" + kind : "");
  txt.textContent = text || "";
  link.hidden = !showLink;
  recheck.hidden = !showRecheck;
}

// Affiche le résultat de la comparaison dernière version / version installée.
function showUpdateResult(latest, current) {
  if (compareVersions(latest, current) > 0) {
    setUpdateState("available", `${t("optUpdAvailable")} v${latest}`, { showLink: true });
  } else {
    setUpdateState("latest", t("optUpdLatest"), { showRecheck: true });
  }
}

// Interroge AMO et renvoie la dernière version publiée.
async function fetchLatestVersion() {
  const res = await fetch(AMO_API, {
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error("http " + res.status);
  const data = await res.json();
  const latest = data && data.current_version && data.current_version.version;
  if (!latest) throw new Error("no version");
  return latest;
}

// Vérifie la mise à jour. Le dernier résultat est mis en cache : il s'affiche
// instantanément à l'ouverture de la page, et AMO n'est réinterrogé que si le
// cache a expiré (ou sur « Revérifier », qui force).
async function checkForUpdate({ force = false } = {}) {
  const recheck = $("about-update-recheck");
  recheck.textContent = t("optUpdRecheck");

  let current = "";
  try { current = browser.runtime.getManifest().version; } catch {}

  let cached = null;
  try { ({ updateCheck: cached } = await browser.storage.local.get("updateCheck")); } catch {}
  const hasCache = !!(cached && cached.latest);
  const fresh = hasCache && Date.now() - (cached.at || 0) < UPDATE_CACHE_TTL_MS;

  if (hasCache && !force) {
    showUpdateResult(cached.latest, current);
    if (fresh) return;
  } else {
    setUpdateState("pending", t("optUpdChecking"));
  }

  try {
    const latest = await fetchLatestVersion();
    try { await browser.storage.local.set({ updateCheck: { latest, at: Date.now() } }); } catch {}
    showUpdateResult(latest, current);
  } catch {
    // Rafraîchissement silencieux en échec : on garde le résultat en cache affiché.
    if (!hasCache || force) setUpdateState("error", t("optUpdError"), { showRecheck: true });
  }
}

// « Mettre à jour » : demande au navigateur de chercher et d'installer tout de
// suite la nouvelle version (même mécanisme que about:addons → « Rechercher des
// mises à jour »), sans réinstaller. Firefox installe la mise à jour puis
// relance l'extension : cette page se ferme alors d'elle-même. Si le
// navigateur ne trouve rien (version pas encore diffusée, extension chargée
// hors store…), on se rabat sur la page AMO.
async function installUpdate(e) {
  const link = e.currentTarget;
  if (typeof browser.runtime.requestUpdateCheck !== "function") return; // lien AMO normal
  e.preventDefault();
  setUpdateState("pending", t("optUpdInstalling"));
  let res = null;
  try { res = await browser.runtime.requestUpdateCheck(); } catch {}
  const status = res && (res.status || res[0]);
  if (status === "update_available") {
    // Si le navigateur a différé l'installation, on l'applique en rechargeant.
    setTimeout(() => { try { browser.runtime.reload(); } catch {} }, 1500);
    return;
  }
  window.open(link.href, "_blank", "noreferrer");
  checkForUpdate({ force: true });
}

// ─── Statistiques locales ───────────────────────────────

const STATS_DAY_PREFIX = "statsDay:";
const STATS_RETENTION_DEFAULT = 1;

// Paliers de conservation (jours) et clé i18n du libellé.
const STATS_RETENTIONS = [
  { days: 1,   key: "statsRet24h" },
  { days: 7,   key: "statsRet7d" },
  { days: 30,  key: "statsRet30d" },
  { days: 90,  key: "statsRet90d" },
  { days: 365, key: "statsRet1y" },
];

// Lit les réglages stats (avec défauts).
async function getStatsSettings() {
  try {
    const { statsSettings } = await browser.storage.local.get("statsSettings");
    return {
      enabled: statsSettings ? statsSettings.enabled !== false : true,
      retentionDays: (statsSettings && statsSettings.retentionDays) || STATS_RETENTION_DEFAULT,
    };
  } catch {
    return { enabled: true, retentionDays: STATS_RETENTION_DEFAULT };
  }
}

// Écrit les réglages stats.
async function setStatsSettings(patch) {
  const cur = await getStatsSettings();
  const next = { ...cur, ...patch };
  try { await browser.storage.local.set({ statsSettings: next }); } catch {}
  return next;
}

// Affiche brièvement un petit message à côté des actions stats.
let statsMsgTimer = null;
function flashStatsMsg(text) {
  const el = $("stats-opt-msg");
  if (!el) return;
  el.textContent = text;
  clearTimeout(statsMsgTimer);
  statsMsgTimer = setTimeout(() => { el.textContent = ""; }, 3000);
}

// Initialise la section : remplit le sélecteur, charge l'état, câble les events.
async function setupStats() {
  const sel = $("stats-retention");
  if (sel) {
    sel.replaceChildren();
    for (const r of STATS_RETENTIONS) {
      const opt = document.createElement("option");
      opt.value = String(r.days);
      opt.textContent = t(r.key);
      sel.appendChild(opt);
    }
  }

  const s = await getStatsSettings();
  if ($("stats-enabled")) $("stats-enabled").checked = s.enabled;
  if (sel) {
    // Rétention hors paliers (réglage ancien ou modifié à la main) : on
    // l'ajoute au sélecteur plutôt que d'afficher à tort le premier palier.
    if (!STATS_RETENTIONS.some((r) => r.days === s.retentionDays)) {
      const opt = document.createElement("option");
      opt.value = String(s.retentionDays);
      opt.textContent = String(s.retentionDays);
      sel.appendChild(opt);
    }
    sel.value = String(s.retentionDays);
  }

  $("stats-enabled")?.addEventListener("change", async (e) => {
    await setStatsSettings({ enabled: e.target.checked });
    flashStatsMsg(t("optSaved"));
  });

  sel?.addEventListener("change", async (e) => {
    const days = parseInt(e.target.value, 10) || STATS_RETENTION_DEFAULT;
    await setStatsSettings({ retentionDays: days });
    // Purge immédiate au-delà de la nouvelle rétention.
    browser.runtime.sendMessage({ type: "PURGE_STATS" }).catch(() => {});
    flashStatsMsg(t("optSaved"));
  });

  $("stats-view-btn")?.addEventListener("click", () => {
    browser.tabs.create({ url: browser.runtime.getURL("stats/stats.html") });
  });

  $("stats-clear-btn")?.addEventListener("click", async () => {
    if (!window.confirm(t("statsClearConfirm"))) return; // effacement irréversible
    try {
      const all = await browser.storage.local.get(null);
      const keys = Object.keys(all).filter((k) => k.startsWith(STATS_DAY_PREFIX));
      if (keys.length) await browser.storage.local.remove(keys);
    } catch {}
    browser.runtime.sendMessage({ type: "STATS_CLEARED" }).catch(() => {});
    flashStatsMsg(t("statsCleared"));
  });
}

// Initialisation : i18n, à-propos, champs, chargement des clés, listeners.
document.addEventListener("DOMContentLoaded", () => {
  applyI18n();
  fillAbout();
  checkForUpdate();
  setupReveal();
  setupStats();
  load();
  $("keys-form").addEventListener("submit", save);
  for (const btn of document.querySelectorAll(".btn-test")) {
    btn.addEventListener("click", onTest);
  }
  $("about-update-link").textContent = t("optUpdGet");
  $("about-update-link").addEventListener("click", installUpdate);
  $("about-update-recheck").addEventListener("click", () => checkForUpdate({ force: true }));
});

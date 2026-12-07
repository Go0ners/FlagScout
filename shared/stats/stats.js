// FlagScout — page de statistiques locales (privées, sur l'appareil).
// Lit les buckets statsDay:<YYYY-MM-DD> dans storage.local, agrège sur la
// période choisie (chaque domaine compté une fois) et affiche les résultats.
// Aucun appel réseau : la carte du monde est embarquée (worldmap.js).

const t = (key) => browser.i18n.getMessage(key) || key; // raccourci i18n
const $ = (id) => document.getElementById(id);

const STATS_DAY_PREFIX = "statsDay:";
const RETENTION_DEFAULT = 1;
const TOP_N = 10;         // lignes visibles avant « Tout afficher »
const DOMAINS_PAGE = 100; // domaines affichés par tranche

// Bits des enregistrements de domaine (cf. core.js, format v2).
const F_DC = 1, F_VPN = 2, F_MOBILE = 4, F_V4 = 8, F_V6 = 16;

// Paliers de période (jours) et leur clé i18n de libellé.
const WINDOWS = [
  { days: 1,   key: "statsWin1d" },
  { days: 7,   key: "statsRet7d" },
  { days: 30,  key: "statsRet30d" },
  { days: 90,  key: "statsRet90d" },
  { days: 365, key: "statsRet1y" },
];

// Hébergeurs / CDN reconnus à partir du nom de FAI renvoyé par la géoloc.
const PROVIDERS = [
  ["Cloudflare", /cloudflare/i],
  ["Amazon (AWS)", /amazon|\baws\b|cloudfront/i],
  ["Google", /google/i],
  ["Microsoft (Azure)", /microsoft|azure/i],
  ["Akamai / Linode", /akamai|linode/i],
  ["Fastly", /fastly/i],
  ["Meta", /facebook|meta platforms/i],
  ["Apple", /\bapple\b/i],
  ["OVHcloud", /\bovh/i],
  ["Hetzner", /hetzner/i],
  ["DigitalOcean", /digitalocean/i],
  ["Scaleway", /scaleway/i],
  ["Oracle Cloud", /oracle/i],
  ["Alibaba Cloud", /alibaba|aliyun/i],
  ["Tencent Cloud", /tencent/i],
  ["Vercel", /vercel/i],
  ["Netlify", /netlify/i],
  ["GitHub", /github/i],
  ["Automattic", /automattic/i],
  ["Bunny CDN", /bunny/i],
  ["CDN77", /cdn77|datacamp/i],
  ["Edgio / Edgecast", /edgecast|edgio|limelight/i],
  ["Imperva", /incapsula|imperva/i],
  ["Gcore", /g-?core/i],
  ["Yandex", /yandex/i],
  ["IONOS", /ionos|1&1/i],
  ["Hostinger", /hostinger/i],
  ["Leaseweb", /leaseweb/i],
  ["Vultr", /vultr|choopa/i],
  ["Contabo", /contabo/i],
  ["Shopify", /shopify/i],
  ["Squarespace", /squarespace/i],
  ["Wix", /\bwix\b/i],
];

// ─── État de la page ────────────────────────────────────

const state = {
  settings: { enabled: true, retentionDays: RETENTION_DEFAULT },
  rawDays: {},        // { date: bucket brut } (pour l'export JSON)
  days: [],           // [{ date, bucket normalisé }] triés par date
  windowDays: 0,      // 0 = pas encore choisi (→ plus longue période disponible)
  view: null,         // { cur, prev } : collectes de la période et de la précédente
  filter: null,       // { dim: "country" | "isp" | "provider", value }
  hostTab: "provider", // onglet du bloc Hébergement : "provider" | "isp"
  expanded: {},       // liste → dépliée ?
  domainsShown: DOMAINS_PAGE,
  query: "",
};

// ─── Helpers ────────────────────────────────────────────

const lang = () => browser.i18n.getUILanguage();

// Traduit les éléments [data-i18n] et fixe la langue de la page.
function applyI18n() {
  document.documentElement.lang = lang();
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const msg = t(el.dataset.i18n);
    if (msg) el.textContent = msg;
  }
  $("domain-search").placeholder = t("statsSearch");
  $("filter-clear").title = t("statsClearFilter");
  $("filter-clear").setAttribute("aria-label", t("statsClearFilter"));
  $("window-seg").setAttribute("aria-label", t("statsWindow"));
}

// Date locale YYYY-MM-DD (fuseau local).
function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Date YYYY-MM-DD décalée de `n` jours (calcul en heure locale).
function addDays(date, n) {
  const [y, m, d] = date.split("-").map(Number);
  return localDate(new Date(y, m - 1, d + n));
}

// Libellé court d'une date YYYY-MM-DD (ex. « 5 oct. »).
let dayFmt = null;
function fmtDay(date, withWeekday) {
  const [y, m, d] = date.split("-").map(Number);
  const opts = withWeekday ? { weekday: "short", day: "numeric", month: "short" } : { day: "numeric", month: "short" };
  try {
    if (withWeekday) return new Intl.DateTimeFormat(lang(), opts).format(new Date(y, m - 1, d));
    if (!dayFmt) dayFmt = new Intl.DateTimeFormat(lang(), opts);
    return dayFmt.format(new Date(y, m - 1, d));
  } catch {
    return date;
  }
}

let numFmt = null;
function fmtNum(n) {
  try {
    if (!numFmt) numFmt = new Intl.NumberFormat(lang());
    return numFmt.format(n);
  } catch {
    return String(n);
  }
}
const pct = (n, total) => (total ? Math.round((n / total) * 100) : 0);
const inc = (obj, key, n = 1) => { obj[key] = (obj[key] || 0) + n; };

// Convertit un code pays ISO en emoji drapeau (paire de symboles régionaux).
function flagFromCC(cc) {
  if (!/^[A-Z]{2}$/.test(cc || "")) return "🏳️";
  const A = 0x1F1E6;
  return String.fromCodePoint(A + cc.charCodeAt(0) - 65, A + cc.charCodeAt(1) - 65);
}

// Nom de pays localisé à partir du code ISO (via Intl, repli sur le code).
let regionNames = null;
function countryName(cc) {
  if (!cc) return t("statsUnknownCountry");
  try {
    if (!regionNames) regionNames = new Intl.DisplayNames([lang()], { type: "region" });
    return regionNames.of(cc) || cc;
  } catch {
    return cc;
  }
}

// Hébergeur / CDN correspondant à un nom de FAI (mémoïsé), ou "".
const providerCache = new Map();
function providerOf(isp) {
  if (!isp) return "";
  if (!providerCache.has(isp)) {
    const hit = PROVIDERS.find(([, re]) => re.test(isp));
    providerCache.set(isp, hit ? hit[0] : "");
  }
  return providerCache.get(isp);
}

// Lit les réglages stats (avec défauts).
async function getSettings() {
  try {
    const { statsSettings } = await browser.storage.local.get("statsSettings");
    const days = statsSettings && Number(statsSettings.retentionDays);
    return {
      enabled: statsSettings ? statsSettings.enabled !== false : true,
      retentionDays: Number.isInteger(days) && days > 0 ? days : RETENTION_DEFAULT,
    };
  } catch {
    return { enabled: true, retentionDays: RETENTION_DEFAULT };
  }
}

// ─── Lecture des buckets ────────────────────────────────

// Bucket v1 (avant la mise à jour) : compteurs agrégés + liste de domaines.
// Les valeurs non numériques (bucket abîmé) sont ignorées.
function normalizeLegacy(raw) {
  const num = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  const counts = (o) => {
    const out = {};
    if (o && typeof o === "object") for (const [k, n] of Object.entries(o)) if (num(n)) out[k] = num(n);
    return out;
  };
  return {
    total: num(raw.total),
    byCountry: counts(raw.byCountry), byIsp: counts(raw.byIsp),
    domains: Array.isArray(raw.domains) ? raw.domains.filter((h) => typeof h === "string") : [],
  };
}

// Ramène un bucket lu (v1 ou v2) à { isps, domains, legacy }.
function normalizeBucket(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.v !== 2) return { isps: [], domains: {}, legacy: normalizeLegacy(raw) };
  return {
    isps: Array.isArray(raw.isps) ? raw.isps : [],
    domains: raw.domains && typeof raw.domains === "object" ? raw.domains : {},
    legacy: raw.legacy && typeof raw.legacy === "object" ? normalizeLegacy(raw.legacy) : null,
  };
}

// Récupère tous les buckets journaliers.
async function loadDays() {
  let all = {};
  try { all = await browser.storage.local.get(null); } catch {}
  state.rawDays = {};
  state.days = [];
  for (const [k, raw] of Object.entries(all)) {
    if (!k.startsWith(STATS_DAY_PREFIX)) continue;
    const date = k.slice(STATS_DAY_PREFIX.length);
    const bucket = normalizeBucket(raw);
    if (!bucket) continue;
    state.rawDays[date] = raw;
    state.days.push({ date, bucket });
  }
  state.days.sort((a, b) => (a.date < b.date ? -1 : 1));
}

// ─── Agrégation ─────────────────────────────────────────

// Rassemble les domaines vus entre `from` et `to` (YYYY-MM-DD inclus).
// Chaque domaine n'est compté qu'une fois sur la période, avec les attributs
// de son jour le plus récent. Les buckets v1 n'ont que des compteurs : ils
// sont ajoutés tels quels aux répartitions (approximation domaine-jour).
function collect(from, to) {
  const domains = new Map(); // host → { host, cc, isp, flags, last, seen }
  const perDay = new Map();  // date → { list: [entrée du jour…], legacy: n }
  const legacy = { total: 0, byCountry: {}, byIsp: {}, hosts: new Map() }; // hosts : host → dernière date
  for (const { date, bucket } of state.days) {
    if (date < from || date > to) continue;
    const list = [];
    for (const [host, rec] of Object.entries(bucket.domains)) {
      if (!Array.isArray(rec)) continue;
      const isp = typeof bucket.isps[rec[1]] === "string" ? bucket.isps[rec[1]] : "";
      const prev = domains.get(host);
      const e = {
        host, isp,
        cc: /^[A-Z]{2}$/.test(rec[0]) ? rec[0] : "",
        flags: rec[2] | 0,
        last: date,
        seen: (prev ? prev.seen : 0) + 1,
      };
      domains.set(host, e);
      list.push(e);
    }
    let legacyCount = 0;
    const l = bucket.legacy;
    if (l) {
      legacyCount = l.domains.length || l.total;
      legacy.total += l.total;
      for (const [cc, n] of Object.entries(l.byCountry)) inc(legacy.byCountry, cc, n);
      for (const [isp, n] of Object.entries(l.byIsp)) inc(legacy.byIsp, isp, n);
      for (const h of l.domains) legacy.hosts.set(h, date);
    }
    perDay.set(date, { list, legacy: legacyCount });
  }
  // Un domaine connu en v2 n'est plus « ancien format ».
  for (const h of domains.keys()) legacy.hosts.delete(h);
  return { from, to, domains: [...domains.values()], perDay, legacy };
}

// Un domaine correspond-il au filtre actif ?
function matches(e, f) {
  if (!f) return true;
  if (f.dim === "country") return e.cc === f.value;
  if (f.dim === "isp") return e.isp === f.value;
  return providerOf(e.isp) === f.value;
}

// Compte les répartitions d'une liste de domaines (+ compteurs v1 éventuels).
function tally(entries, legacy) {
  const r = { n: entries.length, byCountry: {}, byIsp: {}, byProvider: {}, ipKnown: 0, v6: 0 };
  for (const e of entries) {
    if (e.cc) inc(r.byCountry, e.cc);
    if (e.isp) {
      inc(r.byIsp, e.isp);
      const p = providerOf(e.isp);
      if (p) inc(r.byProvider, p);
    }
    if (e.flags & (F_V4 | F_V6)) r.ipKnown++;
    if (e.flags & F_V6) r.v6++;
  }
  if (legacy) {
    r.n += legacy.total;
    for (const [cc, n] of Object.entries(legacy.byCountry)) inc(r.byCountry, cc, n);
    for (const [isp, n] of Object.entries(legacy.byIsp)) {
      inc(r.byIsp, isp, n);
      const p = providerOf(isp);
      if (p) inc(r.byProvider, p, n);
    }
  }
  return r;
}

// Vue filtrée d'une collecte : domaines retenus, nombre de domaines uniques
// et répartitions. Les compteurs v1 ne sont pas filtrables (pas de détail par
// domaine) : ils ne comptent que sans filtre.
function filtered(col, f) {
  const entries = f ? col.domains.filter((e) => matches(e, f)) : col.domains;
  const legacy = f ? null : col.legacy;
  return {
    entries,
    unique: entries.length + (legacy ? legacy.hosts.size : 0),
    tally: tally(entries, legacy),
  };
}

// Recalcule les collectes de la période (et de la précédente, si la
// rétention la couvre, pour la comparaison).
function computeView() {
  const today = localDate();
  const w = state.windowDays;
  const from = addDays(today, -(w - 1));
  const cur = collect(from, today);
  const prev = state.settings.retentionDays >= 2 * w ? collect(addDays(from, -w), addDays(from, -1)) : null;
  state.view = { cur, prev };
}

// Entrées triées (décroissant) d'une répartition { clé: n }.
function sortedEntries(obj, toEntry) {
  return Object.entries(obj).map(([key, value]) => ({ key, value, ...toEntry(key) })).sort((a, b) => b.value - a.value);
}

// ─── Rendu : éléments communs ───────────────────────────

// Évolution par rapport à la période précédente (en % ou en valeur absolue).
function makeDelta(cur, prev, asPercent) {
  if (prev == null || prev <= 0) return null;
  const diff = asPercent ? Math.round(((cur - prev) / prev) * 100) : cur - prev;
  const sign = diff > 0 ? "+" : diff < 0 ? "−" : "±";
  return {
    text: `${sign}${fmtNum(Math.abs(diff))}${asPercent ? " %" : ""} ${t("statsVsPrev")}`,
    cls: diff > 0 ? "up" : diff < 0 ? "down" : "",
  };
}

// Carte indicateur : libellé, valeur (nombre ou texte), sous-ligne optionnelle.
// Avec `onClick`, la carte est un bouton (pose le filtre correspondant).
function kpiCard({ label, value, isText, sub, subCls, title, onClick }) {
  const card = document.createElement(onClick ? "button" : "div");
  card.className = "kpi";
  if (onClick) { card.type = "button"; card.addEventListener("click", onClick); }
  if (title) card.title = title;
  const lab = document.createElement("div");
  lab.className = "kpi-lab";
  lab.textContent = label;
  const num = document.createElement("div");
  num.className = "kpi-num" + (isText ? " is-text" : "");
  num.textContent = value;
  card.append(lab, num);
  if (sub) {
    const s = document.createElement("div");
    s.className = "kpi-sub" + (subCls ? " " + subCls : "");
    s.textContent = sub;
    card.appendChild(s);
  }
  return card;
}

// Construit une liste de barres proportionnelles. Si `dim` est fourni, les
// lignes sont des boutons qui posent (ou retirent) le filtre correspondant.
// entries : [{ code?, label, value, key }] triés décroissants.
function renderBarList(container, entries, { total, dim, withFlag, moreBtn, listId }) {
  container.replaceChildren();
  const expanded = !!state.expanded[listId];
  const shown = moreBtn && !expanded ? entries.slice(0, TOP_N) : entries;
  const max = entries.length ? entries[0].value : 0;
  const selected = state.filter && state.filter.dim === dim ? state.filter.value : null;

  for (const { code, label, value, key } of shown) {
    const row = document.createElement(dim ? "button" : "div");
    row.className = "bar-row";
    if (dim) {
      row.type = "button";
      row.setAttribute("aria-pressed", String(selected === key));
      if (selected === key) row.classList.add("selected");
      row.addEventListener("click", () => setFilter(dim, key));
    }

    const head = document.createElement("div");
    head.className = "bar-head";
    const name = document.createElement("span");
    name.className = "bar-label";
    if (withFlag) {
      const flag = document.createElement("span");
      flag.className = "bar-flag";
      flag.textContent = flagFromCC(code);
      name.append(flag, document.createTextNode(label));
    } else {
      name.textContent = label;
    }
    name.title = label;
    const val = document.createElement("span");
    val.className = "bar-val";
    val.textContent = total ? `${fmtNum(value)} · ${pct(value, total)} %` : fmtNum(value);
    head.append(name, val);

    const track = document.createElement("div");
    track.className = "bar-track";
    const fill = document.createElement("div");
    fill.className = "bar-fill";
    fill.style.width = max > 0 ? `${Math.round((value / max) * 100)}%` : "0%";
    track.appendChild(fill);

    row.append(head, track);
    container.appendChild(row);
  }

  if (moreBtn) {
    moreBtn.hidden = entries.length <= TOP_N;
    moreBtn.textContent = expanded ? t("statsShowLess") : `${t("statsShowAll")} (${entries.length})`;
  }
}

// Petit message dans une section vide.
function emptyNote(container, key) {
  const p = document.createElement("p");
  p.className = "empty-note";
  p.textContent = t(key);
  container.replaceChildren(p);
}

// Affiche un message d'état (désactivé / vide) et masque le contenu.
function showState(msgKey) {
  const msg = $("state-msg");
  msg.textContent = t(msgKey);
  msg.hidden = false;
  $("content").hidden = true;
}

// Notification temporaire en bas de page (export, import…).
let toastTimer = null;
function flash(text) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

// ─── Rendu : sections ───────────────────────────────────

function renderFilterBar() {
  const f = state.filter;
  $("filter-bar").hidden = !f;
  if (!f) return;
  $("filter-label").textContent = f.dim === "country" ? `${flagFromCC(f.value)} ${countryName(f.value)}` : f.value;
}

// Indicateurs : domaines, pays, pays principal, hébergeur principal, IPv6.
// Sous un filtre, les indicateurs de la dimension filtrée sont tautologiques
// (« 1 pays », « 100 % en France ») : ils sont masqués.
function renderKpis(cur, prev) {
  const T = cur.tally;
  const fdim = state.filter && state.filter.dim;
  const countries = Object.keys(T.byCountry).length;
  const cards = [];

  const dU = prev && makeDelta(cur.unique, prev.unique, true);
  cards.push(kpiCard({ label: t("statsUnique"), value: fmtNum(cur.unique), sub: dU && dU.text, subCls: dU && dU.cls }));

  const dC = prev && makeDelta(countries, Object.keys(prev.tally.byCountry).length, false);
  if (fdim !== "country") {
    cards.push(kpiCard({ label: t("statsCountries"), value: fmtNum(countries), sub: dC && dC.text, subCls: dC && dC.cls }));
  }

  const [topC] = fdim === "country" ? [] : sortedEntries(T.byCountry, () => ({}));
  if (topC) {
    cards.push(kpiCard({
      label: t("statsTopCountry"),
      value: `${flagFromCC(topC.key)} ${countryName(topC.key)}`,
      isText: true,
      sub: t("statsShareOf").replace("{n}", pct(topC.value, T.n)),
      onClick: () => setFilter("country", topC.key),
    }));
  }

  // Hébergeur reconnu en priorité, sinon le réseau (FAI) le plus fréquent.
  const [topP] = sortedEntries(T.byProvider, () => ({}));
  const [topI] = sortedEntries(T.byIsp, () => ({}));
  const top = topP ? { dim: "provider", ...topP } : topI ? { dim: "isp", ...topI } : null;
  if (top && fdim !== "provider" && fdim !== "isp") {
    cards.push(kpiCard({
      label: t("statsTopProvider"),
      value: top.key,
      isText: true,
      title: top.key,
      sub: t("statsShareOf").replace("{n}", pct(top.value, T.n)),
      onClick: () => setFilter(top.dim, top.key),
    }));
  }

  // Part des domaines joignables en IPv6 (domaines dont la pile IP est connue).
  if (T.ipKnown) {
    cards.push(kpiCard({ label: t("statsIpv6"), value: `${pct(T.v6, T.ipKnown)} %`, sub: t("statsIpv6Sub") }));
  }

  $("kpis").replaceChildren(...cards);
}

// Histogramme des domaines distincts par jour (masqué sur un seul jour).
function renderActivity(col) {
  const card = $("activity-card");
  card.hidden = state.windowDays <= 1;
  if (card.hidden) return;

  const f = state.filter;
  const points = [];
  for (let d = col.from; d <= col.to; d = addDays(d, 1)) {
    const day = col.perDay.get(d);
    const n = day ? day.list.filter((e) => matches(e, f)).length + (f ? 0 : day.legacy) : 0;
    points.push({ date: d, n });
  }
  const max = Math.max(1, ...points.map((p) => p.n));
  const box = $("activity");
  box.replaceChildren();
  box.classList.toggle("dense", points.length > 60);
  for (const p of points) {
    const bar = document.createElement("div");
    bar.className = "act-bar";
    bar.title = `${fmtDay(p.date, true)} · ${fmtNum(p.n)} ${t("statsDomainsUnit")}`;
    const fill = document.createElement("div");
    fill.className = "act-fill";
    fill.style.height = p.n ? `${Math.max(2, Math.round((p.n / max) * 100))}%` : "0";
    bar.appendChild(fill);
    box.appendChild(bar);
  }
  const avg = points.reduce((s, p) => s + p.n, 0) / points.length;
  $("activity-from").textContent = fmtDay(col.from);
  $("activity-to").textContent = fmtDay(col.to);
  $("activity-avg").textContent = t("statsAvgPerDay").replace("{n}", fmtNum(Math.round(avg)));
}

// Carte du monde : construite une fois, recolorée à chaque rendu.
const mapPaths = new Map(); // cc → { path, title }
function buildMap() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", WORLD_MAP.viewBox);
  svg.setAttribute("class", "world-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", t("statsMap"));
  for (const [cc, d] of Object.entries(WORLD_MAP.paths)) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    const title = document.createElementNS(NS, "title");
    path.appendChild(title);
    path.addEventListener("click", () => { if (path.classList.contains("has-data")) setFilter("country", cc); });
    svg.appendChild(path);
    mapPaths.set(cc, { path, title });
  }
  $("world").appendChild(svg);
}

function renderMap(T) {
  const values = T.byCountry;
  const max = Math.max(0, ...Object.values(values));
  const selected = state.filter && state.filter.dim === "country" ? state.filter.value : null;
  for (const [cc, { path, title }] of mapPaths) {
    const v = values[cc] || 0;
    path.classList.toggle("has-data", v > 0);
    path.classList.toggle("selected", cc === selected);
    // Échelle logarithmique : quelques pays dominent souvent (US, IE…).
    path.style.fillOpacity = v > 0 && max > 0 ? (0.25 + 0.75 * (Math.log1p(v) / Math.log1p(max))).toFixed(2) : "";
    title.textContent = v > 0 ? `${countryName(cc)} · ${fmtNum(v)} (${pct(v, T.n)} %)` : countryName(cc);
    if (cc === selected) path.parentNode.appendChild(path); // contour au premier plan
  }
}

// Classement des pays et bloc Hébergement (onglet hébergeurs ou réseaux).
function renderLists(tallyFor) {
  const TC = tallyFor("country");
  renderBarList($("by-country"), sortedEntries(TC.byCountry, (cc) => ({ code: cc, label: countryName(cc) })),
    { total: TC.n, dim: "country", withFlag: true, moreBtn: $("more-country"), listId: "country" });

  const tab = state.hostTab;
  $("tab-provider").setAttribute("aria-selected", String(tab === "provider"));
  $("tab-isp").setAttribute("aria-selected", String(tab === "isp"));
  const TH = tallyFor(tab);
  const entries = sortedEntries(tab === "provider" ? TH.byProvider : TH.byIsp, (k) => ({ label: k }));
  if (entries.length) {
    renderBarList($("by-host"), entries, { total: TH.n, dim: tab, moreBtn: $("more-host"), listId: tab });
  } else {
    emptyNote($("by-host"), tab === "provider" ? "statsProvidersEmpty" : "statsNoMatch");
    $("more-host").hidden = true;
  }
}

// Domaines de la vue courante (filtre appliqué), plus récents d'abord.
function currentDomains() {
  const { cur } = state.view;
  const list = state.filter ? cur.domains.filter((e) => matches(e, state.filter)) : [...cur.domains];
  if (!state.filter) {
    for (const [host, last] of cur.legacy.hosts) list.push({ host, cc: "", isp: "", flags: 0, last, seen: 1 });
  }
  return list.sort((a, b) => (a.last !== b.last ? (a.last < b.last ? 1 : -1) : a.host.localeCompare(b.host)));
}

function renderDomains() {
  const q = state.query.trim().toLowerCase();
  let list = currentDomains();
  $("domains-count").textContent = `(${fmtNum(list.length)})`;
  if (q) {
    list = list.filter((e) => e.host.includes(q) || e.isp.toLowerCase().includes(q) ||
      (e.cc && countryName(e.cc).toLowerCase().includes(q)));
  }
  const box = $("domain-list");
  box.replaceChildren();
  if (!list.length) { emptyNote(box, "statsNoMatch"); $("domains-more").hidden = true; return; }

  for (const e of list.slice(0, state.domainsShown)) {
    const row = document.createElement("div");
    row.className = "dom-row";
    const flag = document.createElement("span");
    flag.className = "bar-flag";
    flag.textContent = e.cc ? flagFromCC(e.cc) : "·";
    flag.title = e.cc ? countryName(e.cc) : t("statsUnknownCountry");
    const host = document.createElement("span");
    host.className = "dom-host";
    host.textContent = e.host;
    host.title = e.host;
    const isp = document.createElement("span");
    isp.className = "dom-isp";
    isp.textContent = providerOf(e.isp) || e.isp || "";
    isp.title = e.isp || "";
    const last = document.createElement("span");
    last.className = "dom-last";
    last.textContent = fmtDay(e.last);
    row.append(flag, host, isp, last);
    box.appendChild(row);
  }
  $("domains-more").hidden = list.length <= state.domainsShown;
}

// Rend l'ensemble des stats pour la période et le filtre courants.
function render() {
  const { cur, prev } = state.view;
  if (!cur.domains.length && !cur.legacy.total && !cur.legacy.hosts.size) { showState("statsEmpty"); return; }
  $("state-msg").hidden = true;
  $("content").hidden = false;

  const f = state.filter;
  const all = filtered(cur, null);
  const sel = f ? filtered(cur, f) : all;
  const prevSel = prev ? filtered(prev, f) : null;
  // Filtrage croisé : une répartition ignore le filtre posé sur sa propre
  // dimension (la liste des pays reste visible quand un pays est choisi).
  const tallyFor = (dim) => (!f || f.dim === dim ? all.tally : sel.tally);

  renderFilterBar();
  renderKpis(sel, prevSel && prevSel.unique ? prevSel : null);
  renderMap(tallyFor("country"));
  renderLists(tallyFor);
  renderActivity(cur);
  renderDomains();
}

// Pose le filtre (ou le retire si on reclique sur la même valeur).
function setFilter(dim, value) {
  const f = state.filter;
  state.filter = f && f.dim === dim && f.value === value ? null : { dim, value };
  state.domainsShown = DOMAINS_PAGE;
  render();
}

// ─── Période ────────────────────────────────────────────

// Paliers proposés, bornés par la rétention configurée (au moins un palier
// couvrant toute la rétention).
function allowedWindows(retentionDays) {
  const allowed = WINDOWS.filter((w) => w.days <= retentionDays);
  if (!allowed.some((w) => w.days === retentionDays)) {
    const exact = WINDOWS.find((w) => w.days >= retentionDays) || WINDOWS[WINDOWS.length - 1];
    if (!allowed.includes(exact)) allowed.push(exact);
  }
  return allowed;
}

// Boutons segmentés de période ; la plus longue période est choisie par défaut.
function fillWindowSeg(retentionDays) {
  const seg = $("window-seg");
  const allowed = allowedWindows(retentionDays);
  if (!allowed.some((w) => w.days === state.windowDays)) state.windowDays = allowed[allowed.length - 1].days;
  seg.replaceChildren();
  seg.hidden = allowed.length < 2; // un seul choix : inutile d'afficher le sélecteur
  for (const w of allowed) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = t(w.key);
    btn.setAttribute("aria-pressed", String(w.days === state.windowDays));
    btn.addEventListener("click", () => {
      if (w.days === state.windowDays) return;
      state.windowDays = w.days;
      state.domainsShown = DOMAINS_PAGE;
      for (const b of seg.children) b.setAttribute("aria-pressed", String(b === btn));
      computeView();
      render();
    });
    seg.appendChild(btn);
  }
}

// ─── Actions ────────────────────────────────────────────

// Déclenche le téléchargement d'un fichier généré localement.
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Export JSON de tout l'historique (réimportable), relu depuis storage.
async function exportJson() {
  await loadDays();
  const payload = {
    app: "FlagScout", kind: "stats", version: 2,
    exportedAt: new Date().toISOString(),
    days: state.rawDays,
  };
  download(`flagscout-stats-${localDate()}.json`, JSON.stringify(payload, null, 1), "application/json");
}

// Export CSV des domaines de la vue courante (période + filtre).
function exportCsv() {
  if (!state.view) return;
  // Échappement CSV + neutralisation des formules (=, +, -, @) pour les tableurs.
  const cell = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const yn = (b) => (b ? 1 : 0);
  const lines = [["domain", "country_code", "country", "isp", "provider", "datacenter", "vpn", "mobile",
    "ipv4", "ipv6", "last_seen", "days_seen"].join(",")];
  for (const e of currentDomains()) {
    lines.push([
      e.host, e.cc, e.cc ? countryName(e.cc) : "", e.isp, providerOf(e.isp),
      yn(e.flags & F_DC), yn(e.flags & F_VPN), yn(e.flags & F_MOBILE),
      yn(e.flags & F_V4), yn(e.flags & F_V6), e.last, e.seen,
    ].map(cell).join(","));
  }
  // BOM pour qu'Excel lise l'UTF-8 correctement.
  download(`flagscout-domains-${localDate()}.csv`, "﻿" + lines.join("\r\n"), "text/csv");
}

// Import d'un export JSON : fusion faite par le background (file des stats).
async function importJson(file) {
  let days = null;
  try {
    const data = JSON.parse(await file.text());
    if (data && data.app === "FlagScout" && data.kind === "stats" && data.days && typeof data.days === "object") {
      days = data.days;
    }
  } catch {}
  if (!days) { flash(t("statsImportError")); return; }

  let imported = 0;
  try {
    const res = await browser.runtime.sendMessage({ type: "STATS_IMPORT", days });
    imported = (res && res.imported) || 0;
  } catch {}
  flash(imported ? t("statsImportDone").replace("{n}", fmtNum(imported)) : t("statsImportNone"));
  await refresh();
}

// Efface tous les buckets journaliers et prévient le background.
async function clearHistory() {
  if (!window.confirm(t("statsClearConfirm"))) return; // effacement irréversible
  try {
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith(STATS_DAY_PREFIX));
    if (keys.length) await browser.storage.local.remove(keys);
  } catch {}
  // Réinitialise le cache mémoire du background (sinon il réécrirait l'ancien jour).
  browser.runtime.sendMessage({ type: "STATS_CLEARED" }).catch(() => {});
  state.filter = null;
  flash(t("statsCleared"));
  await refresh();
}

// (Re)charge les réglages et les données, puis rend la période courante.
async function refresh() {
  state.settings = await getSettings();
  fillWindowSeg(state.settings.retentionDays);
  if (!state.settings.enabled) { showState("statsDisabled"); return; }
  await loadDays();
  computeView();
  render();
}

// ─── Init ───────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", async () => {
  applyI18n();
  buildMap();
  // Ancien réglage « Mon pays » (bloc retiré) : on ne le garde pas.
  browser.storage.local.remove("statsHomeCountry").catch(() => {});

  // Menu d'actions : se ferme après un choix, un clic ailleurs ou Échap.
  const menu = $("menu");
  const closeMenu = () => { menu.open = false; };
  document.addEventListener("click", (e) => { if (!menu.contains(e.target)) closeMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
  const action = (id, fn) => $(id).addEventListener("click", () => { closeMenu(); fn(); });
  action("export-json-btn", exportJson);
  action("export-csv-btn", exportCsv);
  action("import-btn", () => $("import-file").click());
  action("clear-btn", clearHistory);
  action("options-btn", () => browser.runtime.openOptionsPage());
  $("import-file").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = ""; // permet de réimporter le même fichier
    if (file) await importJson(file);
  });

  $("filter-clear").addEventListener("click", () => { state.filter = null; render(); });
  $("more-country").addEventListener("click", () => {
    state.expanded.country = !state.expanded.country;
    render();
  });
  $("more-host").addEventListener("click", () => {
    state.expanded[state.hostTab] = !state.expanded[state.hostTab];
    render();
  });
  for (const tab of ["provider", "isp"]) {
    $(`tab-${tab}`).addEventListener("click", () => { state.hostTab = tab; render(); });
  }
  $("domain-search").addEventListener("input", (e) => {
    state.query = e.target.value;
    state.domainsShown = DOMAINS_PAGE;
    renderDomains();
  });
  $("domains-more").addEventListener("click", () => {
    state.domainsShown += DOMAINS_PAGE;
    renderDomains();
  });

  // Réglages modifiés dans les options (activation, rétention) : on suit.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.statsSettings) refresh();
  });

  await refresh();
});

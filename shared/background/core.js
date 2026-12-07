// FlagScout — cœur du background (commun à tous les navigateurs)
//
// Logique indépendante du navigateur : résolution d'IP, géolocalisation, cache,
// rendu de l'icône, messagerie avec le popup. Les rares différences entre
// navigateurs (résolution DNS, injection d'en-tête) sont fournies par un
// « adaptateur de plateforme » passé à init() :
//
//   platform.dnsResolve(hostname, flags)  → { addresses: [...] }
//   platform.installTileReferer()         → installe l'ajout du Referer OSM
//
// L'objet global `browser` est fourni soit nativement (Firefox), soit via le
// polyfill `browser.* → chrome.*` (Chromium), importé avant ce module.

// Adaptateur de plateforme (renseigné par init()).
let platform = null;

// --- Constantes de configuration (durées de cache et délais réseau) ---
const GEO_TTL_MS = 24 * 3600 * 1000;        // Durée de validité d'une géoloc en cache (24 h)
const GEO_CACHE_MAX = 500;                  // Nombre maximal d'IP gardées dans le cache géo
const GEO_FAIL_TTL_MS = 2 * 60 * 1000;      // Cache négatif d'une géoloc en échec (2 min)
const GEO_AUTH_BACKOFF_MS = 15 * 60 * 1000; // Pause après une clé ipapi.is refusée (15 min)
const PUBLIC_IP_TTL_MS = 5 * 60 * 1000;     // Fraîcheur de l'IP publique avant re-fetch (5 min)
const DNS_TIMEOUT_MS = 5000;                // Délai max d'une résolution DNS
const GEO_TIMEOUT_MS = 5000;                // Délai max d'un appel de géolocalisation
const PUBLIC_IP_TIMEOUT_MS = 10000;         // Délai max du fetch de l'IP publique
const FLAG_TIMEOUT_MS = 4000;               // Délai max du téléchargement d'un drapeau PNG
const FLAG_FAIL_TTL_MS = 5 * 60 * 1000;     // Pause avant de retenter un drapeau en échec (5 min)

// État par onglet : { url, hostname, status, siteIp, siteIpv4, siteIpv6, info,
//                     incognito, privateIp, geoError }
// status: "NonHttp" | "Resolving" | "Resolved" | "IpOnly" | "NoIp"
const tabs = new Map();

// IPs vues via webRequest : tabId -> { hostname, ip }
// (l'IP réellement contactée par le navigateur, source la plus fiable)
const wrIps = new Map();

// Traitements d'onglet en cours : tabId -> { host, promise }
// (une navigation émet « url » puis « complete » : on ne la traite qu'une fois)
const pipelines = new Map();

// Cache mémoire ip -> { info, cachedAt }
// (premier niveau de cache, doublé par storage.local pour la persistance)
const geoMem = new Map();

// IP publique de l'utilisateur (valeur, horodatage du fetch, dernière erreur)
let userPublicIp = null;
let userPublicIpAt = 0;
let userPublicIpError = null;

// ---------- Utils ----------

// Vrai si l'URL est résoluble par DNS, c.-à-d. http(s) (exclut about:, file:, …).
function isResolvable(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

// Extrait le nom d'hôte d'une URL, normalisé (minuscule, sans point final).
function hostnameOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

// Regex validant une IPv4 complète (chaque octet entre 0 et 255).
const RE_IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

// Vrai si `s` est une IPv4 littérale valide.
function isIPv4(s) { return typeof s === "string" && RE_IPV4.test(s); }

// Vrai si `s` est une IPv6 littérale valide.
function isIPv6(s) {
  if (typeof s !== "string" || s.length < 2) return false;
  try { new URL(`http://[${s}]/`); return s.includes(":"); } catch { return false; }
}

// Vrai si `s` est une IP, quelle que soit la famille.
function isIp(s) { return isIPv4(s) || isIPv6(s); }

// Rejette `promise` si elle n'aboutit pas dans `ms` millisecondes.
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// IPv4 → entier non signé 32 bits.
function ipv4ToInt(ip) {
  return ip.split(".").reduce((n, octet) => ((n << 8) | Number(octet)) >>> 0, 0);
}

// IPv6 → tableau de 8 groupes de 16 bits, ou null si l'adresse est malformée.
// Gère « :: », l'IPv4 embarquée (::ffff:1.2.3.4), les crochets et l'identifiant de zone.
function ipv6Groups(ip) {
  let s = String(ip).toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const embedded = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (embedded) {
    if (!isIPv4(embedded[2])) return null;
    const n = ipv4ToInt(embedded[2]);
    s = embedded[1] + (n >>> 16).toString(16) + ":" + (n & 0xffff).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const parts = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 16));
}

// Plages IPv4 non routables sur Internet (RFC 6890) : [base, masque].
const IPV4_NON_PUBLIC = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
].map(([base, bits]) => [ipv4ToInt(base), (~0 << (32 - bits)) >>> 0]);

// Vrai si `ip` est une adresse publique (géolocalisable). Les adresses privées,
// de bouclage, de lien local, CGNAT, de documentation ou multicast n'ont pas de
// géolocalisation : inutile — et indiscret — de les envoyer à un service tiers.
function isPublicIp(ip) {
  if (isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return !IPV4_NON_PUBLIC.some(([base, mask]) => ((n & mask) >>> 0) === base);
  }
  const g = ipv6Groups(ip);
  if (!g) return isIPv6(ip); // forme inattendue : on garde le comportement historique
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 8)) return false;                          // ::      (non spécifiée)
  if (zeros(0, 7) && g[7] === 1) return false;            // ::1     (bouclage)
  if (zeros(0, 5) && g[5] === 0xffff) {                   // ::ffff:a.b.c.d (IPv4 mappée)
    return isPublicIp(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return false;           // fc00::/7  (ULA, privée)
  if ((g[0] & 0xffc0) === 0xfe80) return false;           // fe80::/10 (lien local)
  if ((g[0] & 0xff00) === 0xff00) return false;           // ff00::/8  (multicast)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;   // 2001:db8::/32 (documentation)
  if (g[0] === 0x0100 && zeros(1, 4)) return false;       // 100::/64  (discard)
  return true;
}

// ---------- Cache géo (mémoire + storage.local) ----------

// Lit une géoloc en cache pour `ip`, ou null si absente/expirée.
async function geoCacheGet(ip) {
  const mem = geoMem.get(ip);
  if (mem && Date.now() - mem.cachedAt < GEO_TTL_MS) return mem.info;
  try {
    const { geoCache = {} } = await browser.storage.local.get("geoCache");
    const e = geoCache[ip];
    if (e && Date.now() - e.cachedAt < GEO_TTL_MS) {
      geoMem.set(ip, { info: e, cachedAt: e.cachedAt }); // remonte en cache mémoire
      return e;
    }
  } catch {}
  return null;
}

// Écritures du cache persistant, sérialisées : deux géolocs simultanées ne
// doivent pas s'écraser (lecture-modification-écriture de l'objet entier).
let geoWriteChain = Promise.resolve();

// Écrit une géoloc en cache (mémoire + storage), avec horodatage, puis purge.
// `persist: false` (navigation privée) : mémoire seule, aucune trace sur disque.
async function geoCacheSet(ip, info, persist = true) {
  const entry = { ...info, cachedAt: Date.now() };
  geoMem.set(ip, { info: entry, cachedAt: entry.cachedAt });
  if (!persist) return;
  geoWriteChain = geoWriteChain.then(() => persistGeoEntry(ip, entry));
  await geoWriteChain;
}

// Ajoute une entrée au cache persistant puis l'élague (jamais en échec).
async function persistGeoEntry(ip, entry) {
  try {
    const { geoCache = {} } = await browser.storage.local.get("geoCache");
    geoCache[ip] = entry;
    // Éviction : 1) entrées expirées 2) limite de taille (LRU sur cachedAt)
    const now = Date.now();
    for (const k of Object.keys(geoCache)) {
      if (now - geoCache[k].cachedAt >= GEO_TTL_MS) delete geoCache[k];
    }
    const keys = Object.keys(geoCache);
    if (keys.length > GEO_CACHE_MAX) {
      keys.sort((a, b) => geoCache[a].cachedAt - geoCache[b].cachedAt);
      for (const k of keys.slice(0, keys.length - GEO_CACHE_MAX)) delete geoCache[k];
    }
    await browser.storage.local.set({ geoCache });
  } catch {}
}

// ---------- Lookup géo (api.ipapi.is) ----------
//
// Deux formats de réponse coexistent depuis le 1er septembre 2026 :
//  - avec clé : réponse complète (location.country_code, company{}, asn{}, is_vpn…) ;
//  - sans clé : réponse réduite et plate (country = NOM du pays, lat/lon,
//    company/asn en chaînes, aucun indicateur VPN/Proxy/Tor/Datacenter), limitée
//    à 30 requêtes par jour et par IP cliente. Au-delà : HTTP 429, puis blocage
//    pare-feu de 24 h si l'on insiste — d'où la pause globale plus bas.

const geoStr = (v) => (typeof v === "string" && v ? v : null);
const geoNum = (v) => (typeof v === "number" && isFinite(v) ? v : null);

// Convertit la réponse brute d'ipapi.is en objet interne compact, ou null si
// la réponse est inexploitable (pas de pays).
function normalizeGeoResponse(j) {
  if (!j || typeof j !== "object") return null;
  if (j.location && typeof j.location === "object") return normalizeFullGeo(j);
  if (typeof j.country === "string") return normalizeAnonymousGeo(j);
  return null;
}

// Réponse complète (requête avec clé) : exige un code pays ISO valide.
function normalizeFullGeo(j) {
  const loc = j.location;
  const cc = typeof loc.country_code === "string" ? loc.country_code.toUpperCase() : "";
  const country = typeof loc.country === "string" ? loc.country : "";
  if (!/^[A-Z]{2}$/.test(cc) || !country) return null;
  const isp = (j.company && j.company.name)
    || (j.asn && j.asn.org)
    || (j.datacenter && j.datacenter.datacenter)
    || null;
  return {
    countryCode: cc,
    countryName: country,
    city: geoStr(loc.city),
    region: geoStr(loc.state),
    isp: isp || null,
    lat: geoNum(loc.latitude),
    lon: geoNum(loc.longitude),
    isVpn: !!j.is_vpn,
    isProxy: !!j.is_proxy,
    isTor: !!j.is_tor,
    isDatacenter: !!j.is_datacenter,
    isMobile: !!j.is_mobile,
  };
}

// Réponse anonyme (sans clé) : seul le nom du pays est fourni → code ISO déduit.
// Si le nom est inconnu, countryCode vaut null (drapeau générique, le reste s'affiche).
function normalizeAnonymousGeo(j) {
  const country = j.country.trim();
  if (!country) return null;
  const direct = [j.country_code, j.cc].find((v) => typeof v === "string" && /^[A-Za-z]{2}$/.test(v));
  const asnOrg = typeof j.asn === "string" ? j.asn.replace(/^AS\d+\s*/i, "").trim() : "";
  return {
    countryCode: direct ? direct.toUpperCase() : countryCodeFromName(country),
    countryName: country,
    city: geoStr(j.city),
    region: geoStr(j.region),
    isp: geoStr(j.company) || asnOrg || null,
    lat: geoNum(j.lat),
    lon: geoNum(j.lon),
    // Indicateurs réservés aux requêtes avec clé depuis le 1er sept. 2026
    isVpn: false,
    isProxy: false,
    isTor: false,
    isDatacenter: false,
    isMobile: false,
  };
}

// Variantes de noms de pays absentes des noms CLDR (Intl.DisplayNames) :
// dénominations ISO « longues », anciens noms, formes courantes → code ISO.
const COUNTRY_ALIASES = {
  "United States of America": "US", "USA": "US", "UK": "GB", "Great Britain": "GB",
  "Czech Republic": "CZ", "Turkey": "TR", "Türkiye": "TR", "Russian Federation": "RU",
  "Republic of Korea": "KR", "Korea, Republic of": "KR",
  "Democratic People's Republic of Korea": "KP", "Korea, Democratic People's Republic of": "KP",
  "Iran, Islamic Republic of": "IR", "Viet Nam": "VN",
  "Hong Kong": "HK", "Macao": "MO", "Macau": "MO", "Taiwan, Province of China": "TW",
  "Myanmar": "MM", "Burma": "MM",
  "Palestine": "PS", "State of Palestine": "PS", "Palestine, State of": "PS",
  "Ivory Coast": "CI", "Congo": "CG", "Republic of the Congo": "CG",
  "Democratic Republic of the Congo": "CD", "DR Congo": "CD",
  "Congo, The Democratic Republic of the": "CD",
  "Swaziland": "SZ", "Macedonia": "MK", "Brunei Darussalam": "BN",
  "Lao People's Democratic Republic": "LA", "Syrian Arab Republic": "SY",
  "Republic of Moldova": "MD", "Moldova, Republic of": "MD",
  "United Republic of Tanzania": "TZ", "Tanzania, United Republic of": "TZ",
  "Bolivia, Plurinational State of": "BO", "Venezuela, Bolivarian Republic of": "VE",
  "Holy See": "VA", "Vatican": "VA", "East Timor": "TL", "Cabo Verde": "CV",
  "Virgin Islands, U.S.": "VI", "Virgin Islands, British": "VG",
  "Heard Island and McDonald Islands": "HM", "United States Minor Outlying Islands": "UM",
  "Pitcairn": "PN", "Bonaire": "BQ", "Bonaire, Sint Eustatius and Saba": "BQ",
  "Micronesia, Federated States of": "FM", "Federated States of Micronesia": "FM",
  "Falkland Islands (Malvinas)": "FK", "Saint Helena, Ascension and Tristan da Cunha": "SH",
  "Kosovo": "XK",
  "United Kingdom of Great Britain and Northern Ireland": "GB", "Netherlands (Kingdom of the)": "NL",
  "People's Republic of China": "CN", "Republic of Ireland": "IE",
  "Hong Kong SAR": "HK", "Macao SAR": "MO", "Congo Republic": "CG",
  "Åland": "AX", "Faeroe Islands": "FO", "Palestinian Territory": "PS",
  "U.S. Minor Outlying Islands": "UM", "Bonaire, Saint Eustatius and Saba": "BQ",
  "Saint Martin (French part)": "MF", "Sint Maarten (Dutch part)": "SX",
  "Libyan Arab Jamahiriya": "LY", "Vatican City State": "VA",
  "Kyrgyz Republic": "KG", "Slovak Republic": "SK",
};

// Normalise un nom de pays pour la comparaison (accents, casse, « & », « St. »,
// ponctuation et article « the » ignorés).
function normCountryName(s) {
  return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\bst\.?\s/g, "saint ")
    .replace(/['’`.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\bthe\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

let countryCodesByName = null; // nom normalisé → code ISO (construit à la demande)

// Code ISO 3166-1 alpha-2 d'un nom de pays anglais, ou null s'il est inconnu.
function countryCodeFromName(name) {
  if (/^[A-Za-z]{2}$/.test(name)) return name.toUpperCase();
  if (!countryCodesByName) {
    countryCodesByName = new Map();
    try {
      const names = new Intl.DisplayNames(["en"], { type: "region" });
      for (let a = 65; a <= 90; a++) {
        for (let b = 65; b <= 90; b++) {
          const cc = String.fromCharCode(a, b);
          const label = names.of(cc);
          if (!label || label === cc) continue;
          // Codes obsolètes (FX, UK, SU, ZR…) : même nom que le code actuel
          // (France, United Kingdom…) → on ne garde que le code canonique.
          let canonical = cc;
          try { canonical = Intl.getCanonicalLocales(`und-${cc}`)[0].split("-")[1]; } catch {}
          if (canonical === cc) countryCodesByName.set(normCountryName(label), cc);
        }
      }
    } catch { /* Intl indisponible : seuls les alias serviront */ }
    for (const [alias, cc] of Object.entries(COUNTRY_ALIASES)) {
      countryCodesByName.set(normCountryName(alias), cc);
    }
  }
  return countryCodesByName.get(normCountryName(name)) || null;
}

// Récupère la clé API ipapi.is configurée par l'utilisateur (ou null).
async function ipapiKey() {
  try {
    const { apiKeys } = await browser.storage.local.get("apiKeys");
    return (apiKeys && apiKeys.ipapi) || null;
  } catch {
    return null;
  }
}

// Pause globale des appels à ipapi.is après un refus (429 quota, 401/403 clé),
// persistée pour survivre aux réveils du background. `keyed` distingue l'usage
// anonyme de l'usage avec clé : changer de clé lève la pause (cf. init()).
let geoBackoff = null;        // { until, reason, keyed } | null
let geoBackoffLoaded = false;

// Lit la pause en cours (storage au premier appel, mémoire ensuite).
async function getGeoBackoff() {
  if (!geoBackoffLoaded) {
    try {
      const { geoBackoff: stored } = await browser.storage.local.get("geoBackoff");
      if (!geoBackoffLoaded) geoBackoff = stored || null; // une pause posée entre-temps prime
    } catch {}
    geoBackoffLoaded = true;
  }
  return geoBackoff;
}

// Pose (ou lève, avec null) la pause globale.
async function setGeoBackoff(b) {
  geoBackoff = b;
  geoBackoffLoaded = true;
  try {
    if (b) await browser.storage.local.set({ geoBackoff: b });
    else await browser.storage.local.remove("geoBackoff");
  } catch {}
}

// Prochain minuit UTC (remise à zéro quotidienne des quotas d'ipapi.is).
function nextUtcMidnight(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

// Requêtes de géoloc en cours (ip -> Promise) et échecs récents (ip -> fin de pause).
const geoInflight = new Map();
const geoFailUntil = new Map();

// Mémorise un échec de géoloc pour `ip` (cache négatif court, en mémoire).
function markGeoFailure(ip) {
  const now = Date.now();
  if (geoFailUntil.size >= GEO_CACHE_MAX) {
    for (const [k, until] of geoFailUntil) if (until <= now) geoFailUntil.delete(k);
  }
  geoFailUntil.set(ip, now + GEO_FAIL_TTL_MS);
}

// Géolocalise une IP : cache → ipapi.is → cache.
// Renvoie { info, error }, error ∈ null | "private" | "quota" | "quotaKey" | "auth" | "failed".
// `persist: false` (navigation privée) : le résultat n'est gardé qu'en mémoire.
async function geoLookup(ip, { persist = true } = {}) {
  if (!isPublicIp(ip)) return { info: null, error: "private" };
  const cached = await geoCacheGet(ip);
  if (cached) return { info: cached, error: null };
  // Même IP déjà en cours (événements d'une même navigation, onglets multiples)
  // → une seule requête réseau, partagée.
  let pending = geoInflight.get(ip);
  if (!pending) {
    pending = fetchGeo(ip, persist).finally(() => geoInflight.delete(ip));
    geoInflight.set(ip, pending);
  }
  return pending;
}

// Interroge ipapi.is (avec la clé éventuelle) en respectant pauses et quotas.
async function fetchGeo(ip, persist) {
  const failUntil = geoFailUntil.get(ip);
  if (failUntil && Date.now() < failUntil) return { info: null, error: "failed" };
  const key = await ipapiKey();
  const backoff = await getGeoBackoff();
  if (backoff && backoff.keyed === !!key && Date.now() < backoff.until) {
    return { info: null, error: backoff.reason };
  }
  try {
    const url = `https://api.ipapi.is/?q=${encodeURIComponent(ip)}`
      + (key ? `&key=${encodeURIComponent(key)}` : "");
    const res = await fetch(url, { signal: AbortSignal.timeout(GEO_TIMEOUT_MS) });
    if (res.status === 429) {
      // Quota du jour épuisé : plus aucun appel avant sa remise à zéro (minuit UTC).
      const reason = key ? "quotaKey" : "quota";
      console.warn("[flagscout] geo quota reached, paused until UTC midnight");
      await setGeoBackoff({ until: nextUtcMidnight(), reason, keyed: !!key });
      return { info: null, error: reason };
    }
    if (key && (res.status === 401 || res.status === 403)) {
      console.warn("[flagscout] geo key rejected", res.status);
      await setGeoBackoff({ until: Date.now() + GEO_AUTH_BACKOFF_MS, reason: "auth", keyed: true });
      return { info: null, error: "auth" };
    }
    if (!res.ok) {
      console.warn("[flagscout] geo fetch http", res.status);
      markGeoFailure(ip);
      return { info: null, error: "failed" };
    }
    const info = normalizeGeoResponse(await res.json());
    if (!info) {
      console.warn("[flagscout] geo response unusable for", ip);
      markGeoFailure(ip);
      return { info: null, error: "failed" };
    }
    await geoCacheSet(ip, info, persist);
    return { info, error: null };
  } catch (e) {
    console.warn("[flagscout] geo fetch error", e);
    markGeoFailure(ip);
    return { info: null, error: "failed" };
  }
}

// ---------- Résolution de l'IP du site ----------

// Renvoie { primary, v4, v6 } : l'IP « primaire » (réellement contactée si
// connue, sinon IPv4 préférée) plus les adresses IPv4/IPv6 quand elles existent.
// La résolution DNS proprement dite est déléguée à l'adaptateur de plateforme.
async function resolveIps(tabId, hostname) {
  // Hôte = IP littérale (http://1.2.3.4/, http://[::1]/) : rien à résoudre.
  const literal = hostname.replace(/^\[|\]$/g, "");
  if (isIp(literal)) {
    return { primary: literal, v4: isIPv4(literal) ? literal : null, v6: isIPv6(literal) ? literal : null };
  }

  // Résolution DNS avec garde-fou contre un hôte injoignable ; [] en cas d'échec
  // (y compris une erreur levée de façon synchrone par l'adaptateur).
  const tryResolve = (flags) => withTimeout(
    Promise.resolve().then(() => platform.dnsResolve(hostname, flags)), DNS_TIMEOUT_MS,
  ).then((r) => (r && r.addresses) || [], () => []);

  // IP réellement contactée (webRequest) → renseigne déjà une famille
  const wr = wrIps.get(tabId);
  const contacted = (wr && wr.hostname === hostname && wr.ip) ? wr.ip : null;
  let v4 = contacted && isIPv4(contacted) ? contacted : null;
  let v6 = contacted && isIPv6(contacted) ? contacted : null;

  // Une requête ciblée par famille manquante (A seul / AAAA seul), en parallèle.
  const [a4, a6] = await Promise.all([
    v4 ? null : tryResolve(["disable_ipv6"]),
    v6 ? null : tryResolve(["disable_ipv4"]),
  ]);
  if (a4) v4 = a4.find(isIPv4) || null;
  if (a6) v6 = a6.find(isIPv6) || null;

  // Filet de sécurité : rien trouvé → requête mixte (résolveurs ignorant les drapeaux).
  if (!v4 && !v6) {
    const any = await tryResolve([]);
    v4 = any.find(isIPv4) || null;
    v6 = any.find(isIPv6) || null;
  }

  return { primary: contacted || v4 || v6, v4, v6 };
}

// ---------- IP publique de l'utilisateur ----------

let publicIpInflight = null; // fetch en cours (partagé entre popups)

// Interroge un service externe pour obtenir l'IP publique.
function fetchPublicIp() {
  if (!publicIpInflight) {
    publicIpInflight = fetchPublicIpNow().finally(() => { publicIpInflight = null; });
  }
  return publicIpInflight;
}

async function fetchPublicIpNow() {
  try {
    const res = await fetch("https://checkip.amazonaws.com", {
      signal: AbortSignal.timeout(PUBLIC_IP_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error("http-" + res.status);
    const ip = (await res.text()).trim();
    if (!isIp(ip)) throw new Error("invalid-ip");
    userPublicIp = ip;
    userPublicIpAt = Date.now();
    userPublicIpError = null;
    try { await browser.storage.local.set({ userPublicIp: { ip, fetchedAt: userPublicIpAt } }); } catch {}
    return { ip, error: null };
  } catch (e) {
    userPublicIpError = String((e && e.message) || e);
    return { ip: userPublicIp, error: userPublicIpError };
  }
}

// Renvoie l'IP publique en cache si fraîche, sinon la rafraîchit.
async function refreshPublicIpIfStale() {
  if (userPublicIp && Date.now() - userPublicIpAt < PUBLIC_IP_TTL_MS) {
    return { ip: userPublicIp, error: null };
  }
  return await fetchPublicIp();
}

// ---------- Rendu de l'icône ----------

// Palette de secours (fond + texte) si le drapeau PNG est indisponible.
function colorsForCC(cc) {
  const palette = [
    ["#0052B4", "#FFFFFF"], ["#D80027", "#FFFFFF"], ["#009A49", "#FFFFFF"],
    ["#FFCD00", "#000000"], ["#000000", "#FFCD00"], ["#FF6600", "#FFFFFF"],
    ["#7B3F00", "#FFFFFF"], ["#003580", "#FFFFFF"], ["#006847", "#FFFFFF"],
    ["#BF0A30", "#FFFFFF"], ["#1E3A8A", "#FFFFFF"], ["#16A34A", "#FFFFFF"],
  ];
  let h = 0;
  for (const c of cc) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

const iconCache = new Map();     // key -> { 16, 32 } : ImageData mémorisés par drapeau
const flagInflight = new Map();  // cc -> Promise : téléchargement en cours
const flagFailUntil = new Map(); // cc -> fin de pause après un échec
const iconSeq = new Map();       // tabId -> n° de la dernière demande de rendu

// Dessine une icône texte (1-2 caractères) sur fond arrondi, en 16 et 32 px.
function renderTextIcon(label, bg, fg) {
  const out = {};
  for (const sz of [16, 32]) {
    const canvas = new OffscreenCanvas(sz, sz);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = bg;
    ctx.beginPath();
    const r = Math.max(2, sz * 0.15);
    ctx.moveTo(r, 0);
    ctx.lineTo(sz - r, 0);
    ctx.quadraticCurveTo(sz, 0, sz, r);
    ctx.lineTo(sz, sz - r);
    ctx.quadraticCurveTo(sz, sz, sz - r, sz);
    ctx.lineTo(r, sz);
    ctx.quadraticCurveTo(0, sz, 0, sz - r);
    ctx.lineTo(0, r);
    ctx.quadraticCurveTo(0, 0, r, 0);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.font = `bold ${Math.floor(sz * 0.55)}px -apple-system, "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, sz / 2, sz / 2 + sz * 0.04);
    out[sz] = ctx.getImageData(0, 0, sz, sz);
  }
  return out;
}

// Télécharge le drapeau du pays `cc` (flagcdn.com) → ImageData, avec cache.
// Un même drapeau n'est téléchargé qu'une fois à la fois ; un échec est
// mémorisé quelques minutes (repli immédiat sur l'icône texte).
function fetchFlagImageData(cc) {
  const key = `flag:${cc}`;
  if (iconCache.has(key)) return Promise.resolve(iconCache.get(key));
  const failUntil = flagFailUntil.get(cc);
  if (failUntil && Date.now() < failUntil) return Promise.resolve(null);
  let pending = flagInflight.get(cc);
  if (!pending) {
    pending = downloadFlag(cc, key).finally(() => flagInflight.delete(cc));
    flagInflight.set(cc, pending);
  }
  return pending;
}

async function downloadFlag(cc, key) {
  try {
    const sizes = await Promise.all([16, 32].map(async (sz) => {
      const url = `https://flagcdn.com/${sz === 16 ? "16x12" : "32x24"}/${cc.toLowerCase()}.png`;
      const res = await fetch(url, { signal: AbortSignal.timeout(FLAG_TIMEOUT_MS) });
      if (!res.ok) throw new Error("flag-http-" + res.status);
      const bitmap = await createImageBitmap(await res.blob());
      const canvas = new OffscreenCanvas(sz, sz);
      const ctx = canvas.getContext("2d");
      const dy = Math.max(0, Math.floor((sz - bitmap.height) / 2)); // centrage vertical
      ctx.drawImage(bitmap, 0, dy);
      bitmap.close();
      return [sz, ctx.getImageData(0, 0, sz, sz)];
    }));
    const out = Object.fromEntries(sizes);
    iconCache.set(key, out);
    return out;
  } catch (e) {
    console.warn("[flagscout] flag fetch failed for", cc, e);
    flagFailUntil.set(cc, Date.now() + FLAG_FAIL_TTL_MS);
    return null;
  }
}

// Peint l'icône de l'onglet selon `kind` et met à jour l'infobulle.
// `seq` : n° de la demande ; une demande plus récente pour l'onglet l'emporte
// (évite qu'un drapeau lent à télécharger écrase celui du site suivant).
async function setIcon(tabId, kind, cc, seq) {
  let imageData;
  if (kind === "flag" && cc) {
    imageData = await fetchFlagImageData(cc);
    if (!imageData) {
      const [bg, fg] = colorsForCC(cc);
      imageData = renderTextIcon(cc, bg, fg);
    }
  } else if (kind === "default-flag") {
    imageData = renderTextIcon("?", "#888", "#FFF");
  } else if (kind === "loading") {
    imageData = renderTextIcon("…", "#666", "#FFF");
  } else {
    imageData = renderTextIcon("?", "#444", "#FFF");
  }
  if (seq !== undefined && iconSeq.get(tabId) !== seq) return; // demande dépassée
  try {
    await browser.action.setIcon({ tabId, imageData });
  } catch (e) {
    console.warn("[flagscout] setIcon error", e);
  }
  try {
    const st = tabs.get(tabId);
    let title;
    if (st && st.siteIp) title = st.siteIp;
    else if (kind === "loading") title = browser.i18n.getMessage("iconResolving") || "…";
    else title = browser.i18n.getMessage("statusIpUnavailable") || "?";
    await browser.action.setTitle({ tabId, title });
  } catch {}
}

// ---------- Statistiques locales (privées, sur l'appareil) ----------
//
// Agrégats de navigation calculés et stockés UNIQUEMENT en local (storage.local),
// jamais transmis. Un bucket par jour calendaire (fuseau local), une clé par
// jour (statsDay:<YYYY-MM-DD>) pour des écritures bon marché et une purge simple.
// Déduplication : un domaine déjà vu dans la journée est ignoré → les compteurs
// portent sur des domaines uniques, pas sur le volume de navigation.
// La navigation privée n'est jamais enregistrée.

const STATS_DAY_PREFIX = "statsDay:";
const STATS_MAX_DOMAINS_PER_DAY = 5000; // plafond de domaines uniques par jour
const STATS_RETENTION_DEFAULT = 1;      // jours conservés par défaut (jour courant)

// Cache mémoire du bucket du jour (évite de relire storage à chaque navigation).
let statsToday = null;     // { date, bucket }
let statsPurgedFor = null; // date pour laquelle la purge a déjà tourné

// File des opérations sur les stats : les mises à jour du bucket du jour sont
// des lecture-modification-écriture, elles doivent s'exécuter une à une.
let statsQueue = Promise.resolve();
function enqueueStats(task) {
  const run = statsQueue.then(task);
  statsQueue = run.catch(() => {});
  return run;
}

// Date locale au format YYYY-MM-DD (fuseau local, surtout pas UTC/toISOString).
function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Lit les réglages stats avec valeurs par défaut (collecte activée, jour courant).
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

// Format v2 d'un bucket : un enregistrement compact par domaine, pour que la
// page puisse dédupliquer sur toute une période et croiser pays × FAI.
//   { v: 2, isps: [nom…], domains: { host: [cc, ispIdx, flags] }, legacy? }
// cc = code ISO ou "" ; ispIdx = index dans `isps` ou -1 (FAI internés pour
// limiter la taille) ; flags = bits STATS_F_*. `legacy` conserve tel quel un
// bucket v1 (compteurs agrégés + liste de domaines) du jour de la mise à jour.
const STATS_F_DC = 1, STATS_F_VPN = 2, STATS_F_MOBILE = 4, STATS_F_V4 = 8, STATS_F_V6 = 16;
const STATS_F_ALL = 31;

// Bucket vide d'un jour.
function emptyStatsBucket() {
  return { v: 2, isps: [], domains: {} };
}

const isPlainObject = (o) => !!o && typeof o === "object" && !Array.isArray(o);
const STATS_HOST_RE = /^[a-z0-9._\-:[\]]{1,253}$/i;

// Répare un bucket v1 (ancien format) : compteurs numériques + liste de domaines.
function normalizeLegacyBucket(raw) {
  const num = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  const counts = (o) => {
    const out = {};
    if (isPlainObject(o)) for (const [k, n] of Object.entries(o)) if (num(n)) out[k] = num(n);
    return out;
  };
  return {
    total: num(raw.total), datacenter: num(raw.datacenter), vpn: num(raw.vpn), mobile: num(raw.mobile),
    byCountry: counts(raw.byCountry), byIsp: counts(raw.byIsp),
    domains: Array.isArray(raw.domains) ? raw.domains.filter((h) => typeof h === "string") : [],
  };
}

// Ramène n'importe quel bucket lu (storage, import) à un v2 valide.
// Les enregistrements mal formés sont ignorés plutôt que de tout rejeter.
function normalizeStatsBucket(raw) {
  const out = emptyStatsBucket();
  if (!isPlainObject(raw)) return out;
  if (raw.v !== 2) {
    out.legacy = normalizeLegacyBucket(raw);
    return out;
  }
  const srcIsps = Array.isArray(raw.isps) ? raw.isps : [];
  const ispIndex = new Map();
  for (const [host, rec] of Object.entries(isPlainObject(raw.domains) ? raw.domains : {})) {
    if (!STATS_HOST_RE.test(host) || !Array.isArray(rec)) continue;
    const cc = /^[A-Z]{2}$/.test(rec[0]) ? rec[0] : "";
    const flags = Number.isInteger(rec[2]) ? rec[2] & STATS_F_ALL : 0;
    const isp = typeof srcIsps[rec[1]] === "string" ? srcIsps[rec[1]] : null;
    let idx = -1;
    if (isp) {
      if (!ispIndex.has(isp)) { ispIndex.set(isp, out.isps.length); out.isps.push(isp); }
      idx = ispIndex.get(isp);
    }
    out.domains[host] = [cc, idx, flags];
  }
  if (isPlainObject(raw.legacy)) out.legacy = normalizeLegacyBucket(raw.legacy);
  return out;
}

// Nombre de domaines distincts enregistrés dans un bucket v2.
function statsBucketSize(bucket) {
  return Object.keys(bucket.domains).length + (bucket.legacy ? bucket.legacy.domains.length : 0);
}

// Un domaine est-il déjà compté ce jour-là (enregistrement v2 ou liste v1) ?
function statsBucketHas(bucket, host) {
  return Object.hasOwn(bucket.domains, host) || (!!bucket.legacy && bucket.legacy.domains.includes(host));
}

// Index d'un FAI dans la table du bucket (ajouté au besoin).
function statsIspIndex(bucket, isp) {
  if (!isp) return -1;
  let idx = bucket.isps.indexOf(isp);
  if (idx < 0) { idx = bucket.isps.length; bucket.isps.push(isp); }
  return idx;
}

// Charge le bucket du jour `date` en mémoire (depuis storage si nécessaire).
async function loadTodayBucket(date) {
  if (statsToday && statsToday.date === date) return statsToday.bucket;
  let bucket = emptyStatsBucket();
  try {
    const key = STATS_DAY_PREFIX + date;
    const got = await browser.storage.local.get(key);
    // Bucket abîmé (édition manuelle) ou ancien format : on répare la forme.
    if (got[key]) bucket = normalizeStatsBucket(got[key]);
  } catch {}
  statsToday = { date, bucket };
  return bucket;
}

// Enregistre une résolution dans les stats locales (dédup par jour calendaire).
// `ips` = { v4, v6 } : adresses résolues, pour la répartition IPv4 / IPv6.
function recordStat(hostname, info, ips) {
  if (!hostname || !info) return Promise.resolve();
  return enqueueStats(() => recordStatNow(hostname, info, ips || {})).catch(() => {});
}

async function recordStatNow(hostname, info, ips) {
  const settings = await getStatsSettings();
  if (!settings.enabled) return;

  const date = localDate();
  const bucket = await loadTodayBucket(date);

  // Dédup + plafond : un domaine déjà vu (ou set plein) n'est pas recompté.
  if (statsBucketHas(bucket, hostname)) return;
  if (statsBucketSize(bucket) >= STATS_MAX_DOMAINS_PER_DAY) return;

  const cc = /^[A-Z]{2}$/.test(info.countryCode || "") ? info.countryCode : "";
  // Même règle anti-faux-positif CDN que le popup (Cloudflare/Fastly = datacenter).
  const cdnFalsePositive = info.isDatacenter && (info.isVpn || info.isProxy) && !info.isTor;
  let flags = 0;
  if (info.isDatacenter) flags |= STATS_F_DC;
  if (info.isVpn && !cdnFalsePositive) flags |= STATS_F_VPN;
  if (info.isMobile) flags |= STATS_F_MOBILE;
  if (ips.v4) flags |= STATS_F_V4;
  if (ips.v6) flags |= STATS_F_V6;
  bucket.domains[hostname] = [cc, statsIspIndex(bucket, info.isp), flags];

  try { await browser.storage.local.set({ [STATS_DAY_PREFIX + date]: bucket }); } catch {}

  // Purge de rétention, au plus une fois par jour (et au démarrage via init()).
  if (statsPurgedFor !== date) {
    statsPurgedFor = date;
    purgeOldStatsIfNeeded(settings.retentionDays);
  }
}

// Supprime les buckets plus vieux que la fenêtre de rétention.
// Les clés statsDay:<YYYY-MM-DD> se comparent lexicographiquement comme des dates.
async function purgeOldStats(retentionDays) {
  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (Math.max(1, retentionDays) - 1));
    const cutoffKey = STATS_DAY_PREFIX + localDate(cutoff); // plus ancien jour à GARDER
    const all = await browser.storage.local.get(null);
    const toRemove = Object.keys(all).filter(
      (k) => k.startsWith(STATS_DAY_PREFIX) && k < cutoffKey
    );
    if (toRemove.length) await browser.storage.local.remove(toRemove);
    await browser.storage.local.set({ statsPurgeMark: `${localDate()}|${retentionDays}` });
  } catch {}
}

// Purge seulement si elle n'a pas déjà tourné aujourd'hui pour cette rétention :
// évite de relire tout le storage à chaque réveil du background.
async function purgeOldStatsIfNeeded(retentionDays) {
  try {
    const { statsPurgeMark } = await browser.storage.local.get("statsPurgeMark");
    if (statsPurgeMark === `${localDate()}|${retentionDays}`) return;
  } catch {}
  await purgeOldStats(retentionDays);
}

// Efface tous les buckets journaliers et le cache mémoire du jour.
async function clearAllStats() {
  statsToday = null;
  statsPurgedFor = null;
  try {
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith(STATS_DAY_PREFIX));
    if (keys.length) await browser.storage.local.remove(keys);
  } catch {}
}

// Fusionne `src` dans `dst` (deux buckets v2) : les domaines déjà présents
// dans `dst` gardent leur enregistrement, le plafond journalier est respecté.
function mergeStatsBuckets(dst, src) {
  for (const [host, [cc, ispIdx, flags]] of Object.entries(src.domains)) {
    if (statsBucketHas(dst, host)) continue;
    if (statsBucketSize(dst) >= STATS_MAX_DOMAINS_PER_DAY) break;
    dst.domains[host] = [cc, statsIspIndex(dst, src.isps[ispIdx]), flags];
  }
  if (!dst.legacy && src.legacy) dst.legacy = src.legacy;
  return dst;
}

// Importe des buckets exportés ({ "YYYY-MM-DD": bucket }) en les fusionnant
// avec l'existant. Les jours hors rétention (ou futurs) sont ignorés.
// Renvoie le nombre de jours écrits.
async function importStats(days) {
  if (!isPlainObject(days)) return 0;
  const settings = await getStatsSettings();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - (Math.max(1, settings.retentionDays) - 1));
  const minDate = localDate(cutoff);
  const today = localDate();

  statsToday = null; // le bucket du jour sera relu après fusion
  let written = 0;
  for (const [date, raw] of Object.entries(days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < minDate || date > today) continue;
    const incoming = normalizeStatsBucket(raw);
    if (!statsBucketSize(incoming)) continue;
    const key = STATS_DAY_PREFIX + date;
    try {
      const got = await browser.storage.local.get(key);
      const merged = mergeStatsBuckets(normalizeStatsBucket(got[key]), incoming);
      await browser.storage.local.set({ [key]: merged });
      written++;
    } catch {}
  }
  return written;
}

// ---------- Orchestration par onglet ----------

// Détermine quel type d'icône afficher selon l'état de l'onglet.
function selectIconKind(state) {
  if (!state) return { kind: "unknown" };
  if (state.status === "Resolving") return { kind: "loading" };
  if (state.status === "Resolved" && state.info) {
    const cc = state.info.countryCode;
    if (/^[A-Z]{2}$/.test(cc)) return { kind: "flag", cc };
    return { kind: "default-flag" };
  }
  return { kind: "unknown" };
}

// Applique sur l'onglet l'icône correspondant à son état courant.
async function applyIcon(tabId) {
  const seq = (iconSeq.get(tabId) || 0) + 1;
  iconSeq.set(tabId, seq);
  const sel = selectIconKind(tabs.get(tabId));
  await setIcon(tabId, sel.kind, sel.cc, seq);
}

// Notifier le popup qu'un état d'onglet a changé (no-op si aucun listener).
function notifyTabState(tabId) {
  const state = tabs.get(tabId) || null;
  browser.runtime.sendMessage({ type: "TAB_STATE_UPDATED", tabId, state }).catch(() => {});
}

// Point d'entrée pour un onglet : valide l'URL, puis résout l'IP, géolocalise,
// stocke l'état et peint l'icône (cf. resolveTab). `incognito` : onglet de
// navigation privée (ni statistiques, ni cache géo persistant).
async function processTab(tabId, url, incognito = false) {
  if (!isResolvable(url)) {
    tabs.set(tabId, { url, hostname: null, status: "NonHttp", siteIp: null, info: null });
    await applyIcon(tabId);
    notifyTabState(tabId);
    return;
  }
  const host = hostnameOf(url);
  const prev = tabs.get(tabId);
  if (prev && prev.hostname === host && prev.status === "Resolved") {
    await applyIcon(tabId);
    return;
  }
  // Ce même hôte est déjà en cours de traitement → on réutilise ce traitement
  // plutôt que de doubler les requêtes DNS et de géolocalisation.
  const running = pipelines.get(tabId);
  if (running && running.host === host) return running.promise;

  const promise = resolveTab(tabId, url, host, !!incognito);
  pipelines.set(tabId, { host, promise });
  try {
    await promise;
  } finally {
    if (pipelines.get(tabId) && pipelines.get(tabId).promise === promise) pipelines.delete(tabId);
  }
}

// Pipeline complet pour un hôte, en notifiant le popup à chaque étape.
// L'état « Resolving » est posé de façon synchrone (avant le premier await).
async function resolveTab(tabId, url, host, incognito) {
  tabs.set(tabId, { url, hostname: host, status: "Resolving", siteIp: null, info: null, incognito });
  await applyIcon(tabId);
  notifyTabState(tabId);

  const { primary, v4, v6 } = await resolveIps(tabId, host);
  const cur = tabs.get(tabId);
  if (!cur || cur.hostname !== host) return; // l'onglet a changé entre-temps
  if (!primary) {
    tabs.set(tabId, { ...cur, status: "NoIp", siteIp: null, siteIpv4: null, siteIpv6: null, info: null });
    await applyIcon(tabId);
    notifyTabState(tabId);
    return;
  }
  const { info, error } = await geoLookup(primary, { persist: !incognito });
  const cur2 = tabs.get(tabId);
  if (!cur2 || cur2.hostname !== host) return;
  tabs.set(tabId, {
    ...cur2,
    status: info ? "Resolved" : "IpOnly",
    siteIp: primary, siteIpv4: v4, siteIpv6: v6,
    info: info || null,
    privateIp: error === "private",
    geoError: info ? null : error,
  });
  await applyIcon(tabId);
  notifyTabState(tabId);
  if (info && !incognito) recordStat(host, info, { v4, v6 }); // stats locales (best-effort, jamais bloquant)
}

// ---------- Démarrage ----------

// Léger : restaure l'IP publique en cache (storage seul, aucun réseau).
async function restorePublicIp() {
  try {
    const { userPublicIp: stored } = await browser.storage.local.get("userPublicIp");
    if (stored && isIp(stored.ip)) {
      userPublicIp = stored.ip;
      userPublicIpAt = stored.fetchedAt || 0;
    }
  } catch {}
}

// Coûteux : (re)peint tous les onglets (démarrage / install / màj uniquement).
async function scanAllTabs() {
  const CONCURRENCY = 3;
  let all;
  try { all = await browser.tabs.query({}); } catch { return; }
  const queue = all.filter((t) => t.url);
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const t = queue.shift();
      try { await processTab(t.id, t.url, t.incognito); } catch {}
    }
  });
  await Promise.all(workers);
}

// ---------- Messagerie ----------

// Traite un message du popup et renvoie la réponse (ou undefined).
async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return undefined;
  if (msg.type === "GET_TAB_STATE") {
    let state = tabs.get(msg.tabId) || null;
    if (!state) {
      // État inconnu (background réveillé entre-temps) : on relance le
      // traitement et on renvoie aussitôt son état initial (« Résolution… »)
      // plutôt que null, que le popup afficherait comme une page non web.
      try {
        const tab = await browser.tabs.get(msg.tabId);
        if (tab && tab.url) {
          processTab(msg.tabId, tab.url, tab.incognito).catch(() => {});
          state = tabs.get(msg.tabId) || null;
        }
      } catch {}
    }
    return { type: "TAB_STATE", state };
  }
  if (msg.type === "GET_PUBLIC_IP") {
    return { type: "PUBLIC_IP", ip: userPublicIp, error: userPublicIpError };
  }
  if (msg.type === "REFRESH_PUBLIC_IP") {
    const r = await refreshPublicIpIfStale();
    return { type: "PUBLIC_IP", ip: r.ip, error: r.error };
  }
  if (msg.type === "PURGE_STATS") {
    const s = await getStatsSettings();
    await purgeOldStats(s.retentionDays);
    return { type: "STATS_PURGED" };
  }
  if (msg.type === "STATS_CLEARED") {
    // La page a effacé les buckets : on refait l'effacement dans la file des
    // stats (après une éventuelle écriture en cours) et on vide le cache
    // mémoire, pour ne pas réécrire l'ancien bucket du jour.
    await enqueueStats(clearAllStats);
    return { type: "STATS_CLEARED_OK" };
  }
  if (msg.type === "STATS_IMPORT") {
    // Import d'un export JSON de la page de stats : fusion dans la file des
    // stats, pour ne pas croiser une écriture du bucket du jour.
    const imported = await enqueueStats(() => importStats(msg.days));
    return { type: "STATS_IMPORTED", imported };
  }
  if (msg.type === "RESOLVE_DOMAIN") {
    // Résolution + géoloc d'un domaine arbitraire (recherche manuelle du popup).
    // Popup d'une fenêtre privée (`incognito`) : aucun cache géo sur disque.
    const host = typeof msg.domain === "string" ? hostnameOf(`http://${msg.domain}/`) : null;
    if (!host) return { type: "DOMAIN_INFO", siteIp: null, info: null };
    const { primary, v4, v6 } = await resolveIps(-1, host);
    if (!primary) return { type: "DOMAIN_INFO", siteIp: null, info: null };
    const { info, error } = await geoLookup(primary, { persist: !msg.incognito });
    return {
      type: "DOMAIN_INFO",
      siteIp: primary, siteIpv4: v4, siteIpv6: v6,
      info: info || null,
      privateIp: error === "private",
      geoError: info ? null : error,
    };
  }
  return undefined;
}

// ---------- Initialisation ----------

// Point d'entrée appelé par le script de fond spécifique à chaque navigateur.
// `p` est l'adaptateur de plateforme { dnsResolve, installTileReferer }.
export function init(p) {
  platform = p;

  // Navigation terminée ou changement d'URL → (re)traiter l'onglet.
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const incognito = !!(tab && tab.incognito);
    if (changeInfo.status === "complete" && tab && tab.url) {
      processTab(tabId, tab.url, incognito);
    } else if (changeInfo.url) {
      processTab(tabId, changeInfo.url, incognito);
    }
  });

  // Onglet activé : repeindre depuis l'état connu, ou le résoudre si inconnu.
  browser.tabs.onActivated.addListener(async ({ tabId }) => {
    if (tabs.has(tabId)) {
      await applyIcon(tabId);
      return;
    }
    try {
      const tab = await browser.tabs.get(tabId);
      if (tab && tab.url) processTab(tabId, tab.url, tab.incognito);
    } catch {}
  });

  // Onglet fermé : nettoyer les états associés.
  browser.tabs.onRemoved.addListener((tabId) => {
    tabs.delete(tabId);
    wrIps.delete(tabId);
    pipelines.delete(tabId);
    iconSeq.delete(tabId);
  });

  browser.runtime.onInstalled.addListener((details) => {
    if (details.reason === "install") {
      browser.runtime.openOptionsPage().catch(() => {});
    }
    scanAllTabs();
  });

  // Démarrage du navigateur : (re)peindre tous les onglets ouverts.
  browser.runtime.onStartup.addListener(scanAllTabs);

  // Clé ipapi.is réellement modifiée : lever la pause liée à la clé et les
  // échecs mémorisés. Réenregistrer la même clé (ou ne changer que celle de
  // VirusTotal) ne doit pas lever une pause « quota atteint » encore valable ;
  // la pause anonyme reste en place (elle ne bloque que les appels sans clé).
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.apiKeys) return;
    const before = (changes.apiKeys.oldValue || {}).ipapi || null;
    const after = (changes.apiKeys.newValue || {}).ipapi || null;
    if (before === after) return;
    geoFailUntil.clear();
    getGeoBackoff().then((b) => { if (b && b.keyed) setGeoBackoff(null); }).catch(() => {});
  });

  // Capte l'IP réellement contactée pour la page principale de chaque onglet.
  // Source la plus fiable ; on teste la présence de webRequest et, à défaut,
  // on retombe sur la résolution DNS.
  if (browser.webRequest && browser.webRequest.onResponseStarted) {
    try {
      browser.webRequest.onResponseStarted.addListener(
        (details) => {
          if (details.type !== "main_frame" || details.tabId < 0 || !details.ip) return;
          // Via un proxy (Firefox : proxyInfo), `ip` est celle du proxy et non
          // du site → on laisse la résolution DNS trouver la vraie adresse.
          if (details.proxyInfo && details.proxyInfo.type !== "direct") return;
          const host = hostnameOf(details.url);
          if (host) wrIps.set(details.tabId, { hostname: host, ip: details.ip });
        },
        { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] }
      );
    } catch (e) {
      console.warn("[flagscout] webRequest indisponible, repli DNS", e);
    }
  }

  // Injection de l'en-tête Referer pour les tuiles OSM (spécifique navigateur).
  platform.installTileReferer();

  // Messagerie popup ↔ background. Le motif sendResponse + `return true`
  // fonctionne à l'identique sous Firefox et Chromium.
  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    handleMessage(msg).then(sendResponse, () => sendResponse(undefined));
    return true;
  });

  // Restaure l'IP publique en cache (aucun réseau).
  restorePublicIp();

  // Purge des stats locales au-delà de la rétention (au plus une fois par jour).
  getStatsSettings().then((s) => purgeOldStatsIfNeeded(s.retentionDays)).catch(() => {});
}

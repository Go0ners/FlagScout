// FlagScout — résolution DNS via DNS-over-HTTPS (Cloudflare)
//
// Utilisé par les navigateurs dépourvus d'API DNS native (Chromium).
// Imite la forme de browser.dns.resolve de Firefox : renvoie { addresses: [...] }.

const DOH_URL = "https://cloudflare-dns.com/dns-query";
const DOH_TIMEOUT_MS = 5000;
const CACHE_MAX = 200;                 // entrées « nom|type » gardées en mémoire
const TTL_MIN_S = 30, TTL_MAX_S = 300; // bornes appliquées au TTL des réponses

// Cache mémoire "nom|type" -> { addresses, expires } : évite de redemander à
// Cloudflare ce qu'il vient de répondre (navigations successives sur un hôte).
// Les réponses vides (NXDOMAIN, pas d'AAAA…) sont gardées TTL_MIN_S secondes.
const cache = new Map();

// Interroge un type d'enregistrement (A = 1, AAAA = 28) ; [] si rien / échec.
async function queryType(hostname, type, num) {
  const key = `${hostname}|${type}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.addresses;
  try {
    const res = await fetch(
      `${DOH_URL}?name=${encodeURIComponent(hostname)}&type=${type}`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(DOH_TIMEOUT_MS) },
    );
    if (!res.ok) return [];
    const data = await res.json();
    const answers = (data.Answer || []).filter((a) => a.type === num && a.data);
    const ttls = answers.map((a) => (typeof a.TTL === "number" ? a.TTL : TTL_MIN_S));
    const ttl = Math.min(TTL_MAX_S, Math.max(TTL_MIN_S, ttls.length ? Math.min(...ttls) : TTL_MIN_S));
    const addresses = answers.map((a) => a.data);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); // la plus ancienne
    cache.set(key, { addresses, expires: Date.now() + ttl * 1000 });
    return addresses;
  } catch {
    return []; // réseau / timeout → non mis en cache, on retentera
  }
}

// Résout `hostname` en adresses. `flags` (comme browser.dns.resolve) peut
// contenir "disable_ipv6" (A seul) ou "disable_ipv4" (AAAA seul) ; sinon les
// deux types sont demandés, en parallèle.
export async function dnsResolveDoH(hostname, flags) {
  const f = Array.isArray(flags) ? flags : [];
  const types = [];
  if (!f.includes("disable_ipv4")) types.push(["A", 1]);
  if (!f.includes("disable_ipv6")) types.push(["AAAA", 28]); // [type texte, code DNS]
  const results = await Promise.all(types.map(([type, num]) => queryType(hostname, type, num)));
  return { addresses: results.flat() };
}

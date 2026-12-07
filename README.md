<div align="center">

<img src="shared/icons/icon-128.png" alt="FlagScout" width="112" height="112" />

# FlagScout

**The hosting country, IP, geolocation, ISP, WHOIS, DNS and VirusTotal reputation of any site — right in your toolbar.**

<br/>

[![Install for Firefox](https://img.shields.io/badge/Firefox-Install%20the%20extension-FF7139?style=for-the-badge&logo=firefoxbrowser&logoColor=white)](https://addons.mozilla.org/firefox/addon/flagscout/)

<br/>

![Firefox Add-on](https://img.shields.io/amo/v/flagscout?logo=firefoxbrowser&logoColor=white&label=Firefox%20Add-on&color=FF7139)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-2563EB)
![No tracking](https://img.shields.io/badge/tracking-none-16A34A)
![i18n](https://img.shields.io/badge/i18n-FR%20%2F%20EN-6B7280)

</div>

Shows, in the **toolbar**, the hosting country flag of the visited site. On click: a panel with the site's IP, its geolocation, the ISP, your public IP, a **domain search** field, and quick access to a **map**, **VirusTotal**, **WHOIS** and the **DNS records** of the domain.

![alt text](docs/screen_black.png)
![alt text](docs/screen_white.png)

---

> ### 🦊 Install from the official Firefox portal
> **→ [addons.mozilla.org/firefox/addon/flagscout](https://addons.mozilla.org/firefox/addon/flagscout/)**
> Automatic install and updates, package signed by Mozilla.

> ### 🚫 No Chrome Web Store release
> I **refuse to pay the $5** developer fee Google requires to publish on the Chrome Web Store.
> The code is nonetheless **100% Chromium-compatible**: you can build it yourself (`./build.sh`, see [`BUILD.md`](BUILD.md)) and load it in developer mode (`chrome://extensions`). No Chrome release will be distributed.

---

## Installation (dev)

First assemble the packages: `./build.sh` (see `BUILD.md`).

- **Firefox** (140+): `about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" → `dist/firefox/manifest.json`
- **Chrome** (110+): `chrome://extensions` → Developer mode → "Load unpacked" → `dist/chrome/` folder

## Architecture (cross-browser)

Shared core + per-browser layer, assembled by `build.sh` into `dist/<browser>/`:

- `shared/` — code **common to both browsers**:
  - `background/core.js` — all the logic (geolocation, flags, public IP, caches, messaging). Receives a platform adapter.
  - `popup/` — details panel and its sub-views (map, VirusTotal, WHOIS, DNS)
  - `options/` — API keys and local statistics settings
  - `stats/` — local statistics page
  - `_locales/{fr,en}/` — i18n strings
  - `icons/icon-{16,32,48,96,128}.png` — add-on icon
  - `vendor/browser-polyfill.js` — `browser.* → chrome.*` alias (no-op on Firefox)
- `platform/firefox/` — `manifest.json` (MV3 event page, `dns`, `webRequestBlocking`) + `background.js` (DNS via `browser.dns`, OSM tile Referer via `webRequest`)
- `platform/chrome/` — `manifest.json` (MV3 service worker, `declarativeNetRequestWithHostAccess`) + `background.js` (DNS via DoH, OSM tile Referer via a session rule)
- `preview/preview.html` — rendering preview page (local dev tool, outside the extension, not versioned)

> The browser differences (DNS resolution and OSM Referer injection) are isolated in a small adapter passed to `core.js`. Everything else is strictly identical.

## The popup

### Main view
- **Header**: flag + country + city/region, and icons to copy a text report, open the **local statistics** and open the options (**⚙️**).
- **Details**: site IP, reverse DNS, ISP, and **tags** when they apply (VPN, Proxy, Tor, Datacenter, Mobile — they require an ipapi.is key). Clicking a row (IP, ISP, public IP) **copies** it to the clipboard.
- When there is no geolocation, the panel says why: **local/private address**, **ipapi.is quota reached** (with a link to the options), or unavailable.
- **Actions**: `Map`, `VirusTotal` (only visible if a key is configured), `Whois`, `DNS`. A **search field** (green magnifier) lets you analyze an arbitrary domain; a red **✕** button returns to the tab's domain.
- The user's **public IP**.

### Sub-views (header: ← back · ↗ open in a tab)
- **Map**: static `tile.openstreetmap.org` tiles rendered directly (no Leaflet), centered marker + zoom ±, with the OpenStreetMap attribution. The ↗ icon opens the interactive OSM map.
- **VirusTotal**: reputation score ("X / Y engines"), malicious/suspicious/harmless/undetected breakdown and reputation, via the **API v3** (key required). Without a key the button is hidden. The ↗ icon opens the VirusTotal page.
- **WHOIS**: registrar, dates, nameservers, statuses and registrant, via **RDAP** (IANA bootstrap + `rdap.org` fallback). The ↗ icon opens `whois.com`. TLDs without an RDAP server show a dedicated message.
- **DNS**: the CNAME chain followed to reach the addresses (one per address family when IPv4 and IPv6 take different paths, as with some CDNs), then A, AAAA, MX (sorted by priority, null MX spelled out), NS and TXT (one block per record; multi-string records such as DKIM keys are reassembled), via DNS-over-HTTPS. The ↗ icon opens `nslookup.io`.

## Settings page

Opens **automatically on install**. It has three sections (Services & API keys · Local statistics · About):

- **VirusTotal** — *optional*: enables the VirusTotal button in the popup (free tier: 4 req/min, 500/day).
- **ipapi.is** — *optional but recommended*: since September 2026, anonymous use is capped at **30 lookups per day** (country, city, ISP only); a free key gives **1,000 lookups per day** and the full response (VPN/Proxy/Tor/Datacenter flags).
- **Local statistics** — on/off, retention (current day to 1 year), view, clear (export/import is on the statistics page).

Each key field has a **Test** button (validates the key live → green/red) and an **eye** to show/hide the value. Keys are stored in `storage.local`. The page also checks the latest published version on addons.mozilla.org.

## Local statistics

One record per visited domain and per day (hosting country, ISP, hosting type, IPv4/IPv6), computed and stored **only on the device**; **private browsing is never recorded**. Can be disabled or cleared at any time. The statistics page (window: current day to 1 year, bounded by the retention) counts each domain once over the window and shows:

- key indicators: unique domains and countries (with the change vs the previous period when the retention covers it), top country, top host and IPv6-ready share;
- a world map of hosting countries next to the country ranking;
- a daily activity chart;
- a Hosting block (recognized hosts & CDNs, or raw networks/ISPs) next to the searchable list of domains;
- click a country, host, network or indicator to filter the whole page;
- an Actions menu: JSON export/import (backup, merged on import) and CSV export of the current view.

The world map is derived from [@svg-maps/world](https://github.com/VictorCazanave/svg-maps/tree/master/packages/world) (based on [MapSVG](https://mapsvg.com/maps/world)), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), simplified for size.

## External services

| Service | Usage | Key |
|---|---|---|
| `api.ipapi.is` | IP geolocation (public addresses only) | optional (recommended) |
| `checkip.amazonaws.com` | User's public IP | no |
| `flagcdn.com` | Flag images | no |
| `rdap.org` (+ IANA, registries) | Domain WHOIS | no |
| `cloudflare-dns.com` | DNS-over-HTTPS: reverse DNS, DNS view, and domain resolution (Chrome) | no |
| `nslookup.io` | Opening the DNS view in a tab | no |
| `tile.openstreetmap.org` | Map tiles | no |
| `virustotal.com` | Domain reputation | **required** (for this feature only) |
| `addons.mozilla.org` | Latest version check (options page) | no |

## How it works (background)

- **Site IP**: the actually-contacted IP is preferred (captured via `webRequest.onResponseStarted`, ignored when the request went through a proxy); otherwise DNS resolution (A and AAAA queried in parallel, IPv4 preferred, IPv6 fallback), capped at 5 s. Resolution goes through the platform adapter: `browser.dns.resolve` on Firefox, **DNS-over-HTTPS** (Cloudflare, with a short TTL-based cache) on Chrome. An IP-literal host is used as is.
- **Manual search**: a domain typed in the popup is resolved and geolocated on demand (`RESOLVE_DOMAIN` message), without switching tabs.
- **Geolocation**: `api.ipapi.is` (keyed full format or anonymous reduced format), normalized then cached (memory + `storage.local`, 24 h TTL; memory only for private browsing). Local/private addresses are never sent. Simultaneous lookups of the same IP share one request, failures are remembered for 2 min, and an HTTP 429 pauses all lookups until the quota resets (UTC midnight) — changing the key lifts the pause.
- **Flags**: PNG from `flagcdn.com`, with a fallback to a text chip rasterized via `OffscreenCanvas` (country code on a colored background) when the PNG is unavailable.
- **Public IP**: restored from cache on wake-up, and refreshed (network) on the popup's request if older than 5 min; the last successful value is kept on failure.
- **Non-persistent background**: event page on Firefox, service worker on Chrome. The full tab scan only runs at **browser startup** (`onStartup`) and on **install/update** (`onInstalled`); on wake-up, only the lightweight state is restored. A tab's state is rebuilt on demand when the popup opens (it shows "Resolving…" meanwhile).
- **Local statistics**: updates are serialized (no lost writes when several tabs resolve at once); the retention purge runs at most once a day. Day buckets store compact per-domain records (`[country, ispIndex, flags]`, ISP names interned); buckets from older versions are still read.

## Notes

- No system notifications — everything goes through the icon and the popup.
- Native JavaScript, no bundler or transpilation; a simple assembly (`build.sh`) combines `shared/` + `platform/<browser>/`.
- UI localized in FR / EN (`browser.i18n`).

### Contact
Questions: **flagscout@gnrs.ca**
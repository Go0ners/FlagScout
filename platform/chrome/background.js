// FlagScout — entrée du background (Chromium, MV3 service worker / module)
//
// Adaptateur de plateforme pour le cœur partagé :
//  - DNS via DNS-over-HTTPS (Chromium n'a pas d'API browser.dns)
//  - en-tête Referer des tuiles OSM : règle declarativeNetRequest de session,
//    limitée aux requêtes émises par l'extension elle-même.

import "./vendor/browser-polyfill.js"; // alias browser.* → chrome.*
import { init } from "./background/core.js";
import { dnsResolveDoH } from "./background/doh.js";

// La politique de tuiles OSM exige un Referer (sinon 403) ; une page
// d'extension n'en envoie aucun → on le pose pour ces requêtes uniquement.
const TILE_REFERER = "https://gnrs.ca/";
const TILE_RULE_ID = 1;

// Règle de session (ré)installée à chaque démarrage du service worker :
// `initiatorDomains` = identifiant de l'extension, pour ne jamais toucher aux
// tuiles chargées par les sites web visités.
async function installTileReferer() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [TILE_RULE_ID],
      addRules: [{
        id: TILE_RULE_ID,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "referer", operation: "set", value: TILE_REFERER }],
        },
        condition: {
          urlFilter: "||tile.openstreetmap.org/",
          initiatorDomains: [chrome.runtime.id],
          resourceTypes: ["image", "xmlhttprequest", "other"],
        },
      }],
    });
  } catch (e) {
    console.warn("[flagscout] règle Referer OSM non installée", e);
  }
}

init({
  dnsResolve: dnsResolveDoH,
  installTileReferer,
});

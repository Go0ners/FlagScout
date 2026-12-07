#!/usr/bin/env bash
#
# Construit FlagScout pour chaque navigateur :
#   dist/firefox/   + dist/flagscout-firefox.zip (+ copie .xpi)
#   dist/chrome/    + dist/flagscout-chrome.zip
#
# Usage :
#   ./build.sh             # construit firefox ET chrome
#   ./build.sh firefox     # un seul navigateur
#   ./build.sh chrome
#
# Principe : on assemble le cœur commun (shared/) puis on superpose la couche
# spécifique au navigateur (platform/<nav>/) dans dist/<nav>/. Le dossier
# obtenu est chargeable tel quel (non empaqueté) et aussi zippé pour publication.
#
set -euo pipefail
cd "$(dirname "$0")"

assemble() {
  local nav="$1"
  local out="dist/$nav"
  rm -rf "$out"
  mkdir -p "$out"
  cp -R shared/. "$out"/
  cp -R "platform/$nav/." "$out"/
  # Fichiers parasites (macOS, Synology) à ne jamais embarquer dans le paquet
  find "$out" \( -name '.DS_Store' -o -name '*.tmp' \) -type f -delete
  find "$out" -type d -name '@eaDir' -prune -exec rm -rf {} +
}

# Version déclarée par un manifeste (champ "version").
manifest_version() {
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

# Les deux manifestes doivent annoncer la même version (cf. BUILD.md).
check_versions() {
  local vf vc
  vf=$(manifest_version platform/firefox/manifest.json)
  vc=$(manifest_version platform/chrome/manifest.json)
  if [ -z "$vf" ] || [ "$vf" != "$vc" ]; then
    echo "❌ Versions des manifestes différentes : firefox=$vf chrome=$vc" >&2
    exit 1
  fi
}

build_one() {
  local nav="$1"
  if [ ! -d "platform/$nav" ]; then
    echo "❌ Navigateur inconnu : $nav (attendu : firefox | chrome)" >&2
    exit 1
  fi

  echo "▶ Construction $nav → dist/$nav/"
  assemble "$nav"

  rm -f "dist/flagscout-$nav.zip" "dist/flagscout-$nav.xpi"
  ( cd "dist/$nav" && zip -qr -X "../flagscout-$nav.zip" . )
  echo "  ✅ dist/$nav/  +  dist/flagscout-$nav.zip"
  # Firefox : même archive en .xpi (installation « depuis un fichier » / about:debugging)
  if [ "$nav" = "firefox" ]; then
    cp "dist/flagscout-$nav.zip" "dist/flagscout-$nav.xpi"
    echo "  ✅ dist/flagscout-$nav.xpi"
  fi
}

targets=("$@")
if [ ${#targets[@]} -eq 0 ]; then
  targets=(firefox chrome)
fi

check_versions
mkdir -p dist
for nav in "${targets[@]}"; do
  build_one "$nav"
done

echo
echo "Terminé. Charger en développement :"
echo "  • Firefox : about:debugging → Charger un module temporaire → dist/flagscout-firefox.xpi"
echo "              (installation permanente « depuis un fichier » : .xpi signé par Mozilla requis)"
echo "  • Chrome  : chrome://extensions → Mode développeur → Charger non empaquetée → dist/chrome/"

#!/usr/bin/env bash
# Démarre Mybots s'il ne tourne pas, puis ouvre l'UI dans le navigateur (mode app si Chromium dispo).
set -e
URL="http://127.0.0.1:${MYBOTS_PORT:-8787}"
if ! curl -sf "$URL/health" >/dev/null 2>&1; then
  cd "$(dirname "$0")/.."
  nohup ./mybots >/tmp/mybots.log 2>&1 &
  for i in $(seq 1 25); do curl -sf "$URL/health" >/dev/null 2>&1 && break; sleep 0.4; done
fi
echo "🤖 Mybots: $URL  (token: ~/.local/share/mybots/token)"
for b in chromium chromium-browser google-chrome firefox xdg-open; do
  if command -v "$b" >/dev/null 2>&1; then
    case "$b" in chromium*|google-chrome) exec "$b" --app="$URL" >/dev/null 2>&1 & ;; *) exec "$b" "$URL" >/dev/null 2>&1 & ;; esac
    exit 0
  fi
done
echo "Aucun navigateur trouvé — ouvrez manuellement $URL"

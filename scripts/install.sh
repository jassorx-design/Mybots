#!/usr/bin/env bash
# Installation locale Mybots: aucun npm install (zéro dépendance), Node >= 20 suffit.
set -e
cd "$(dirname "$0")/.."
command -v node >/dev/null || { echo "❌ Node.js >= 20 requis : https://nodejs.org"; exit 1; }
node -e 'const[v]=[process.versions.node.split(".")[0]]; if(+v<20){console.error("❌ Node >=20 requis, trouvé",process.versions.node);process.exit(1)}'
chmod +x mybots cli/mybots-cli.mjs server/server.mjs 2>/dev/null || true
mkdir -p data
echo "✅ Mybots prêt. Démarrage local (127.0.0.1:8787):"
echo "   ./mybots"
echo "   puis ouvrez http://127.0.0.1:8787 — le token est dans ~/.local/share/mybots/token"
echo "   CLI: node cli/mybots-cli.mjs list"
echo "Exposition Internet privée: voir docs/TELECOMMANDES.md (Tailscale/Caddy/systemd)."

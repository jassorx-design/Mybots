# Mybots en local et via Internet

## 1) Local (défaut, le plus sûr)
```bash
./mybots                       # 127.0.0.1:8787
# http://127.0.0.1:8787  (token: ~/.local/share/mybots/token)
node cli/mybots-cli.mjs list
```
Rien n'est exposé sur le réseau.

## 2) Réseau local (LAN)
```bash
./mybots --host 0.0.0.0 --port 8787
# depuis un autre appareil du LAN: http://IP-DE-LA-MACHINE:8787 (token requis)
```
Pensez à pare-feu : `sudo ufw allow 8787/tcp` (limité à votre LAN si possible).

## 3) Internet — option recommandée: Tailscale (privé, aucun port ouvert)
1. Installez Tailscale sur le serveur et sur vos appareils, même compte.
2. Mybots reste en local : `./mybots` (127.0.0.1).
3. Publiez en HTTPS privé : `tailscale serve --bg 8787`
4. Accès depuis vos appareils : `https://<machine>.<tailnet>.ts.net`
Avantage : invisible depuis Internet public, authentification Tailscale + token Mybots.

## 4) Internet — VPS + domaine + TLS (Caddy)
1. Servez Mybots en local derrière Caddy (TLS automatique, voir `deploy/Caddyfile.example`).
2. systemd : `deploy/mybots.service` (adapter chemins/utilisateur).
3. Ouvrez 80/443 sur le VPS ; 8787 reste **interne** (jamais exposé directement).
Alternative Nginx : `deploy/nginx-mybots.conf.example` (+ certbot).

## 5) Cloudflare Tunnel (sans domaine chez vous)
`cloudflared tunnel --url http://127.0.0.1:8787` donne une URL temporaire https://…trycloudflare.com
(à réserver aux tests : URL publique, seul le token protège).

## Sécurité (rappel)
- Token = clé du royaume : header `Authorization: Bearer <token>`, fichier `0600`.
- Les agents à « scripts locaux » (CLI) exécutent des commandes dans leur workspace :
  n'activez `localScripts` que pour des agents de confiance, surtout si exposé.
- Les étapes shell routines/workflows sont désactivées par défaut (`allowShell=false`).
- Les clés API ne sont **jamais** stockées par Mybots : variables d'environnement du serveur
  (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`).
- Webhooks de routines : secret propre à chaque routine (`X-Mybots-Secret`).

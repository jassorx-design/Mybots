# 🤖 Mybots

**Version privée et optimisée, inspirée d'OpenBot 0.87.0 — pour piloter vos bots en local et via Internet.**

OpenBot (256 Mo d'AppImage, Electron + ASAR de 175 Mo, voix et bureau distant embarqués) est un
workspace multi-agents puissant mais lourd. Mybots reprend l'expérience utile — agents
Codex/Claude/Grok/Hermes/OpenCode, routines, workflows, skills, MCP, CLI d'automatisation,
accès distant — dans **un seul processus Node sans aucune dépendance** (quelques Mo, démarrage < 1 s),
sans compte cloud, sans télémétrie, et avec vos clés API dans l'environnement du serveur uniquement.

> Clean-room : Mybots a été construit à partir de l'analyse comportementale de l'artefact OpenBot
> (voir `docs/OPENBOT-ANALYSIS.md`), sans copier son code (licence PolyForm Noncommercial).

![Page principale de Mybots — agents, canaux et chat](docs/screenshot.png)

## 🪟 Éditions Windows

- **[Mybots-Win10-Plus](https://github.com/jassorx-design/Mybots-Win10-Plus)** — Windows 10/11, version complète (Node.js)
- **[Mybots-Win7-Lite](https://github.com/jassorx-design/Mybots-Win7-Lite)** — édition spéciale Windows 7 (Python 3.8 embarqué)

## Démarrage rapide (local)

```bash
cd Mybots
./mybots                          # ou: node server/server.mjs
# → http://127.0.0.1:8787
# Token d'accès: ~/.local/share/mybots/token
node cli/mybots-cli.mjs list
node cli/mybots-cli.mjs run Demo "Résume ce dossier" --wait
```

Créez un agent **echo** (démo sans clé) depuis l'UI (« ＋ ») pour tester en 30 secondes,
puis branchez vos vrais agents.

## Vos bots

| Provider | Type | Prérequis |
|---|---|---|
| `codex` `claude` `grok` `hermes` `opencode` `ollama` (CLI) | CLI installée localement, authentifiée par vous | binaire dans le PATH |
| `openai` `anthropic` `openrouter` `xai` | API HTTP (streaming) | clé en variable d'env. du serveur |
| `ollama` `lmstudio` (HTTP) | LLM 100 % local | serveur Ollama/LM Studio joignable |
| `echo` | démo/test hors-ligne | rien |

Commande CLI surchargeable par agent (`command: ["codex","exec","{prompt}"]`, jetons `{prompt} {model} {effort}`). Les presets sont dans `server/providers.mjs`. Détection automatique dans l'onglet *Réglages* (ou `GET /api/providers/detect`).

## Fonctionnalités

- **Agents & canaux** : fils par agent, canaux de groupe (plusieurs bots répondent), historique borné, réponses en streaming (SSE), 1 tour à la fois par agent, parallélisme global réglable, annulation, nouveau chat.
- **Routines** : cron (5 champs), une fois, intervalle, **webhook** (secret dédié), et **script de contrôle** : s'il ne produit rien, l'appel au modèle est sauté (économie de tokens, comme OpenBot 0.86).
- **Workflows** : étapes enchaînées agent/shell/http avec `{prev}`, exécution asynchrone suivie dans l'UI.
- **Skills** : dossiers `SKILL.md` globaux (`skills/`) ou par workspace (`.mybots/skills/`), injectés dans le prompt.
- **MCP** : registre de serveurs MCP (stdio) — `tools/list` et `tools/call` via l'API ; les CLI agents utilisent leur propre config MCP.
- **CLI d'automatisation** compatible dans l'esprit d'`openbot-cli` : `list`, `run … --wait/--timeout/--id`, `status`, `agent set-model/set-account/new-chat`, `routines`, `doctor` — mêmes codes de sortie (0 ok, 1 échec, 2 usage, 4 timeout, 5 injoignable). API `/v1/agents/…` exposée pour vos scripts existants.
- **Internet privé** : token obligatoire partout (sauf `/health`), bind localhost par défaut ; exposition recommandée par **Tailscale** (zéro port ouvert) ou VPS + Caddy TLS — voir `docs/TELECOMMANDES.md`, `deploy/`, `Dockerfile`.

## Messagerie 📧 (résumé quotidien par e-mail)

Réglages › Messagerie : hôtes IMAP/SMTP et comptes. **Mots de passe jamais stockés par Mybots** :
mettez `IMAP_PASSWORD=…` / `SMTP_PASSWORD=…` dans `~/.config/mybots/server.env` (600), redémarrez.
Gmail/Outlook exigent un mot de passe d’application. La routine pré-établie
« 📧 Résumé quotidien de ma messagerie » lit les e-mails selon vos critères
(dossier, non lus, expéditeur/objet, ancienneté), l’agent les résume
(`{mail}` dans le prompt ; si aucun e-mail, la routine est sautée), et le résumé
peut être envoyé par SMTP au destinataire défini dans la routine.
API aussi disponible : `POST /api/mail/test`, `POST /api/mail/fetch`, `POST /api/mail/send`
(implémentation Python stdlib dans `scripts/mail_helper.py`).

## API (essentiel)

```
GET/POST        /api/agents                     POST   /api/agents/:id/messages
GET             /api/agents/:id/deliveries/:id  POST   /api/agents/:id/context/clear
POST            /api/agents/:id/cancel          GET    /api/channels (+/:id/messages)
GET/POST/PATCH  /api/routines                   POST   /hooks/:id        (secret X-Mybots-Secret)
GET/POST        /api/workflows                  POST   /api/workflows/:id/run
GET             /api/providers/detect           GET    /api/events (SSE)
```
Auth : `Authorization: Bearer <token>` (les alias `/v1/agents…` fonctionnent aussi).

## Configuration

Aucun fichier à éditer pour démarrer. Variables d'environnement :
`MYBOTS_HOST` (défaut 127.0.0.1), `MYBOTS_PORT` (8787), `MYBOTS_DATA_DIR`
(défaut `~/.local/share/mybots`), `MYBOTS_TOKEN` (sinon généré, dans `<data>/token`, mode 0600),
clés providers (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`).
Réglages serveur (parallélisme, historique, shell) dans l'UI onglet *Réglages*.

## Optimisations vs OpenBot

- **~100× plus léger** : pas d'Electron (234 Mo), pas d'ASAR de 175 Mo, pas de modèles voix (35 Mo) ni de runtime bureau distant (124 Mo) embarqués ; tout le code Mybots tient en quelques centaines de Ko.
- **Zéro dépendance npm** : rien à installer, interface vanilla sans framework/CDN, fonctionne hors-ligne.
- **1 processus**, stockage JSON atomique coalescé, SSE incrémental, détection providers mise en cache par la requête.
- Le shell des workflows/routines est **désactivé par défaut** (surface d'attaque minimale pour un accès Internet).

## Tests

```bash
npm test    # node tests/smoke.mjs — serveur éphémère, provider echo, API + CLI + webhooks
```

## Limites assumées (volontaires)

Pas de navigateur Computer Use intégré, pas de synthèse voix, pas de marketplace cloud, pas d'app mobile :
Mybots orchestre les bots **que vous avez déjà** (CLI installées ou API). Pour un usage privé, c'est le bon rapport poids/fonctions.

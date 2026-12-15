# Analyse OpenBot 0.87.0 (reverse-engineering, preuves)

Artefact: `/home/jassor/Téléchargements/OpenBot-0.87.0-x86_64.AppImage` (256 Mo, ELF x86-64).
Extraction: payload SquashFS (offset `hsqs` à 944632) → `unsquashfs` → `resources/app.asar` (175 Mo) extrait avec `@electron/asar`.

## Observé (faits)

| Élément | Preuve |
|---|---|
| App Electron `openbot` (binaire 234 Mo), `package.json` name=`openbot`, v0.87.0, main=`./out/main/start.js`, licence **PolyForm-Noncommercial-1.0.0**, repo `nightly-labs/openbot` | `resources/app.asar:package.json`, `NOTICE` |
| Description: « A local-first multi-agent desktop workspace for Codex, Claude, and Grok » | idem |
| UI SolidJS (renderer 55 Mo, main 42 Mo), preload 660 Ko | `out/main|renderer|preload` |
| Providers présents dans le code: Codex, Claude, Grok, Hermes, Muse, OpenCode/ACP, Ollama (occurrences: claude 1429, codex 1257, grok 452, hermes 563, mcp 5282) | strings `out/main/index.js` (23 Mo) |
| API HTTP `/v1/...`: agents, deliveries, pending, settings, context/clear, routines, workflows, connectors (WhatsApp/Discord/GitHub/Bitwarden/1Password), browser-profiles, provider-detection | strings `/v1/…` dans `out/main/index.js` |
| CLI d'automatisation `resources/cli/openbot-cli.mjs`: `list/run/status/agent set-account|set-model|new-chat`, lecture `url`+`token` dans `…/OpenBot/automation`, codes de sortie 0..5, reprise si OpenBot redémarre | fichier lu en intégralité |
| Routines planifiées + **check script** qui saute l'appel modèle si rien à faire (0.86.0), routines retardées rattrapées après redémarrage | `whats-new-releases-rdC_nbbX.json` |
| Workflows visuels (canvas), webhook-secrets, runs/steps/retry | endpoints `/v1/workflows/*`, assets `WorkflowsCanvas-*.js` |
| Skills: dossiers `SKILL.md` (agent-import grok-bot/hermes-agent, managed-skills) | `resources/agent-import/*/SKILL.md`, `resources/managed-skills/` |
| Plugin catalog: 268 plugins (aave, canva, linear…), catalogue distant | `resources/plugin-catalog/catalog.json` |
| Lourd côté ressources: `remote-desktop-runtime` 124 Mo, `voice` 35 Mo (Parakeet/Whisper/Bark), `cua-driver` 37 Mo, `app.asar.unpacked` 19 Mo | `du -sh resources/*` |
| Hébergement distant: scripts `resources/hosting/*` (provision Leaseweb, boat templates, systemd, Xvfb, AppArmor) — OpenBot peut tourner sur **serveur joint** et être piloté à distance | `resources/hosting/packages.txt`, `provision.sh` |
| Runtimes Codex/Claude/Grok **téléchargés** depuis les vendeurs, non inclus (NOTICE) | `NOTICE` |

## Inférences
- Le modèle mental: un **serveur local/ distant** orchestre des agents (1 tour à la fois par agent), avec fils de discussion, canaux de groupe, mémoire, approvals humaines (questions/cartes), navigateur intégré + Computer Use, terminal PTY.
- L'API `/v1/agents/:id/messages|deliveries|pending|settings|context/clear` est la surface d'automatisation utilisée par sa CLI — Mybots la reproduit en compatible.

## Inconnues / limites
- Le code livré est minifié/bundlé: pas de source lisible; le comportement runtime ( Computer Use, voix) n'a pas été exécuté ici.
- Les formats exacts de certains payloads `/v1/admin/*` n'ont pas été vérifiés par exécution.

## Décision Mybots (clean-room)
Recréer l'**expérience** utile pour un usage privé — agents locaux/distants, routines, workflows, skills, MCP, CLI, webhooks — **sans copier le code** (licence PolyForm Noncommercial) et sans le poids (Electron 234 Mo + ASAR 175 Mo + voix/bureau distant embarqués):
- zéro dépendance Node (devrait démarrer en <1 s, quelques Mo),
- mêmes providers via CLI installés/authentifiés par l'utilisateur, ou API HTTP (OpenAI/Anthropic/OpenRouter/Ollama/LM Studio/xAI),
- accès Internet privé par token + TLS (Caddy/Tailscale), aucun compte cloud ni télémétrie.

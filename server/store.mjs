// Stockage JSON atomique mono-utilisateur, écritures coalescées. Suffisant pour un usage privé.
import { mkdir, readFile, writeFile, rename, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export const uid = (p = "") => p + randomUUID().slice(0, 8) + Date.now().toString(36).slice(-4);

const DEFAULTS = () => ({
  agents: {},        // id -> agent
  channels: {},      // id -> channel {id,name,topic,memberIds[]}
  threads: {},       // threadKey -> [{id,role,agentId,text,ts,deliveryId?}]
  deliveries: {},    // id -> delivery
  routines: {},      // id -> routine
  workflows: {},     // id -> workflow {id,name,steps[]}
  workflowRuns: {},  // id -> run
  channelRuns: {},   // id -> séquence de canal exécutée
  settings: {
    maxParallel: 3,
    historyLimit: 20,
    defaultTimeoutMs: 10 * 60 * 1000,
    allowShell: false,
    httpProviders: {
      openai:     { baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", format: "openai" },
      anthropic:  { baseUrl: "https://api.anthropic.com/v1", apiKeyEnv: "ANTHROPIC_API_KEY", format: "anthropic" },
      openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", format: "openai" },
      ollama:     { baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnv: "", format: "openai" },
      lmstudio:   { baseUrl: "http://127.0.0.1:1234/v1", apiKeyEnv: "", format: "openai" },
      xai:        { baseUrl: "https://api.x.ai/v1", apiKeyEnv: "XAI_API_KEY", format: "openai" },
    },
    mcpServers: {}, // name -> {command, args[], env{}}
    telegram: { enabled: false, botTokenEnv: "TELEGRAM_BOT_TOKEN", allowedUserIds: [], defaultChannelId: null, chats: {}, offset: 0 },
    mail: { // mots de passe JAMAIS stockés ici: uniquement le nom de la variable d'environnement
      imap: { host: "", port: 993, secure: true, user: "", passwordEnv: "IMAP_PASSWORD" },
      smtp: { host: "", port: 587, secure: false, user: "", passwordEnv: "SMTP_PASSWORD", from: "", to: "" },
    },
  },
});

export class Store {
  constructor(file) { this.file = file; this.data = DEFAULTS(); this._timer = null; this.dirty = false; }
  async load() {
    await mkdir(dirname(this.file), { recursive: true });
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8"));
      this.data = { ...DEFAULTS(), ...raw, settings: { ...DEFAULTS().settings, ...(raw.settings || {}) } };
    } catch { /* premier démarrage: défauts */ }
    return this.data;
  }
  save() { // coalescence 75 ms: rafale d'événements = 1 écriture
    this.dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.flush().catch((e) => console.error("[mybots] save:", e.message)); }, 75);
  }
  async flush() {
    this._timer && clearTimeout(this._timer); this._timer = null;
    if (!this.dirty) return;
    const tmp = this.file + ".tmp";
    await writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
    await rename(tmp, this.file);
    try { await chmod(this.file, 0o600); } catch {}
    this.dirty = false;
  }
}
export const threadKeyFor = (agentId, channelId) => channelId ? `ch:${channelId}` : `dm:${agentId}`;
export { join as pathJoin };

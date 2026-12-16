#!/usr/bin/env node
// Mybots — serveur privé multi-bots (local + Internet), zéro dépendance.
// Bind par défaut 127.0.0.1:8787. Tout est authentifié par token (Bearer), sauf /health.
import { createServer } from "node:http";
import { readFile, writeFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { homedir, totalmem, freemem, cpus } from "node:os";
import { dirname, join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, uid, threadKeyFor } from "./store.mjs";
import { runProvider, CLI_PRESETS } from "./providers.mjs";
import { nextCronRun, validateCron } from "./cron.mjs";
import { mcpListTools, mcpCallTool } from "./mcp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
const HOST = opt("--host", process.env.MYBOTS_HOST || "127.0.0.1");
const PORT = Number(opt("--port", process.env.MYBOTS_PORT || 8787));
const DATA_DIR = resolve(opt("--data-dir", process.env.MYBOTS_DATA_DIR || join(homedir(), ".local", "share", "mybots")));
const PUBLIC_DIR = join(ROOT, "public");
const VERSION = "1.0.0";
const startedAt = Date.now();

await mkdir(DATA_DIR, { recursive: true });
const TOKEN_FILE = join(DATA_DIR, "token");
let TOKEN = process.env.MYBOTS_TOKEN || "";
try { TOKEN = (await readFile(TOKEN_FILE, "utf8")).trim(); } catch {}
if (!TOKEN) { TOKEN = randomBytes(32).toString("base64url"); await writeFile(TOKEN_FILE, TOKEN + "\n", { mode: 0o600 }); }
const store = new Store(join(DATA_DIR, "store.json"));
await store.load();
const S = store.data;
const connection = { url: `http://${HOST}:8787`.replace(/:\d+$/, `:${PORT}`), token: TOKEN, version: VERSION };
await writeFile(join(DATA_DIR, "connection.json"), JSON.stringify(connection, null, 2), { mode: 0o600 }).catch(() => {});
try { // pointeur XDG pour la CLI — uniquement pour l'instance par défaut (pas les instances de test)
  const defaultData = join(homedir(), ".local", "share", "mybots");
  if (resolve(DATA_DIR) === resolve(defaultData)) {
    const cfgDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mybots");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(join(cfgDir, "connection.json"), JSON.stringify(connection, null, 2), { mode: 0o600 });
  }
} catch {}

const sseClients = new Set();
function broadcast(ev) { const line = `data: ${JSON.stringify(ev)}\n\n`; for (const res of sseClients) { try { res.write(line); } catch { sseClients.delete(res); } } }

const controllers = new Map(); // deliveryId -> AbortController
const waiters = new Map();     // deliveryId -> [resolve]
let runningGlobal = 0;
const runningPerAgent = new Map();
const queue = [];

function authOk(req) {
  const h = req.headers.authorization || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : (req.url.includes("token=") ? new URL(req.url, "http://x").searchParams.get("token") : "");
  if (!tok || tok.length !== TOKEN.length) return false;
  try { return timingSafeEqual(Buffer.from(tok), Buffer.from(TOKEN)); } catch { return false; }
}
const rate = new Map();
function rateLimited(ip) {
  const now = Date.now(), w = rate.get(ip) || { n: 0, t: now };
  if (now - w.t > 60_000) { w.n = 0; w.t = now; }
  if (++w.n > 300) return true; rate.set(ip, w); return false;
}

async function loadSkills(agent) {
  const names = agent.skills || []; if (!names.length) return "";
  const roots = [join(ROOT, "skills"), join(agent.workspace || ROOT, ".mybots", "skills")];
  let out = "";
  for (const name of names) {
    for (const r of roots) {
      try {
        const md = await readFile(join(r, name, "SKILL.md"), "utf8");
        out += `\n\n--- Skill « ${name} » ---\n${md.replace(/^---[\s\S]*?---/, "").slice(0, 8000)}`;
        break;
      } catch {}
    }
  }
  return out;
}
async function listSkills() {
  const out = [];
  for (const r of [join(ROOT, "skills"), join(DATA_DIR, "skills")]) {
    try { for (const e of await readdir(r, { withFileTypes: true })) if (e.isDirectory()) out.push(e.name); } catch {}
  }
  return [...new Set(out)];
}

// ---------- Messagerie (IMAP/SMTP via scripts/mail_helper.py, stdlib Python) ----------
function resolveMailCfg(section) {
  const cfg = S.settings.mail?.[section] || {};
  return { ...cfg, password: cfg.passwordEnv ? (process.env[cfg.passwordEnv] || "") : "" };
}
function callMail(payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const ch = spawn("python3", [join(ROOT, "scripts/mail_helper.py")], { cwd: ROOT });
    let out = "", err = "";
    const timer = setTimeout(() => { try { ch.kill("SIGKILL"); } catch {} reject(httpErr(502, "Messagerie : délai dépassé")); }, timeoutMs);
    ch.stdout.setEncoding("utf8"); ch.stderr.setEncoding("utf8");
    ch.stdout.on("data", (c) => out += c); ch.stderr.on("data", (c) => err += c);
    ch.on("error", (e) => { clearTimeout(timer); reject(httpErr(502, `Helper messagerie indisponible: ${e.message}`)); });
    ch.on("close", () => {
      clearTimeout(timer);
      const line = out.trim().split("\n").filter(Boolean).pop();
      let j = null; try { j = JSON.parse(line); } catch {}
      if (j?.ok) return resolve(j);
      reject(httpErr(502, `Messagerie: ${j?.error || err.trim().slice(0, 300) || "échec inconnu"}`));
    });
    ch.stdin.end(JSON.stringify(payload));
  });
}
const mailFetch = (criteria) => callMail({ action: "fetch", imap: resolveMailCfg("imap"), criteria });
function formatMail(emails) {
  return emails.map((e, i) => `#${i + 1} De: ${e.from} | Date: ${e.date} | Objet: ${e.subject}\n${e.excerpt || "(corps vide)"}`).join("\n\n").slice(0, 14000);
}

// ---------- Telegram (Bot API, polling getUpdates) ----------
let tgBotInfo = null;
function telegramCfg() { return S.settings.telegram || {}; }
function telegramToken() { return process.env[telegramCfg().botTokenEnv || "TELEGRAM_BOT_TOKEN"] || ""; }
function telegramApiBase() { return (process.env.TELEGRAM_API_BASE || telegramCfg().apiBase || "https://api.telegram.org").replace(/\/$/, ""); }
async function tgApi(method, payload = {}, timeoutMs = 35000) {
  const token = telegramToken();
  if (!token) throw httpErr(502, "Token Telegram absent : définissez la variable d'environnement " + (telegramCfg().botTokenEnv || "TELEGRAM_BOT_TOKEN") + " dans server.env puis redémarrez Mybots");
  const res = await fetch(`${telegramApiBase()}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.ok === false) throw httpErr(502, `Telegram ${method}: ${j.description || ("HTTP " + res.status)}`);
  return j.result;
}
async function sendTelegram(chatId, text) {
  if (!chatId || !text) return;
  for (let i = 0; i < text.length; i += 4000) {
    try { await tgApi("sendMessage", { chat_id: chatId, text: text.slice(i, i + 4000), disable_web_page_preview: true }, 15000); }
    catch (e) { console.error("[telegram] envoi:", e.message); }
  }
}
function telegramChannelFor(chat) {
  const cfg = telegramCfg();
  cfg.chats ??= {};
  const key = String(chat.id);
  let map = cfg.chats[key];
  if (!map || !S.channels[map.channelId]) {
    const wanted = cfg.defaultChannelId && S.channels[cfg.defaultChannelId] ? cfg.defaultChannelId : null;
    if (!wanted) {
      const name = `Telegram ${(chat.title || chat.username || chat.first_name || key)}`.slice(0, 80);
      const c = { id: "ch_" + uid(), name, topic: `Canal Telegram ${key}`, memberIds: Object.keys(S.agents), documents: [], tasks: [], sequenceSteps: [], createdAt: new Date().toISOString() };
      S.channels[c.id] = c;
      map = { channelId: c.id, agentId: null };
    } else {
      map = { channelId: wanted, agentId: null };
    }
    cfg.chats[key] = map; store.save();
  }
  return map;
}
async function processTelegramUpdate(update) {
  const msg = update.message;
  if (!msg || !msg.text) return;
  const cfg = telegramCfg();
  const userId = msg.from?.id;
  const chat = msg.chat;
  const text = String(msg.text).trim();
  const allowed = (cfg.allowedUserIds || []).map(Number);
  const isAllowed = allowed.includes(Number(userId));
  const send = (t) => sendTelegram(chat.id, t);
  if (text.startsWith("/start") || text.startsWith("/id")) {
    return send(`🤖 Mybots Telegram\nVotre ID utilisateur : ${userId}\nID de ce chat : ${chat.id}\n${isAllowed ? "✅ Autorisé : envoyez un message, il sera traité par les agents du canal lié." : "⛔ Non autorisé : ajoutez votre ID dans Réglages › Telegram (champ Utilisateurs autorisés), puis réessayez."}\nCommandes : /canal (lier un canal), /agent <id> (agent ciblé), /tous (diffusion), /aide`);
  }
  if (!isAllowed) return send(`⛔ Non autorisé. Votre ID : ${userId} — ajoutez-le dans Mybots (Réglages › Telegram) si c'est bien vous.`);
  if (text.startsWith("/aide") || text.startsWith("/help")) {
    return send("Commandes :\n/canaux — lister les canaux Mybots\n/canal <id|nom> — lier ce chat à un canal\n/agent <id|nom> — cibler un agent\n/tous — revenir à la diffusion à tous les membres\n/id — afficher mon ID\nTout autre message est envoyé aux agents du canal lié.");
  }
  if (text.startsWith("/canaux")) {
    const list = Object.values(S.channels).map((c) => `• ${c.name} (id ${c.id})`).join("\n") || "(aucun canal)";
    return send(`Canaux Mybots :\n${list}\nPour lier ce chat : /canal <id>`);
  }
  if (text.startsWith("/canal ")) {
    const arg = text.slice(7).trim();
    const target = Object.values(S.channels).find((c) => c.id === arg || c.name.toLowerCase() === arg.toLowerCase());
    if (!target) return send("Canal introuvable. /canaux pour la liste.");
    cfg.chats ??= {}; cfg.chats[String(chat.id)] = { ...(cfg.chats[String(chat.id)] || {}), channelId: target.id };
    store.save(); return send(`✅ Ce chat est lié au canal « ${target.name} ».`);
  }
  if (text.startsWith("/agent ")) {
    const arg = text.slice(7).trim();
    const target = Object.values(S.agents).find((a) => a.id === arg || a.name.toLowerCase() === arg.toLowerCase());
    if (!target) return send("Agent introuvable. IDs : " + Object.values(S.agents).map((a) => a.id).join(", "));
    const map = telegramChannelFor(chat); map.agentId = target.id; store.save();
    return send(`✅ Messages ciblés vers ${target.name} dans ce chat. (/tous pour annuler)`);
  }
  if (text.startsWith("/tous")) {
    const map = telegramChannelFor(chat); map.agentId = null; store.save();
    return send("✅ Diffusion à tous les agents du canal rétablie.");
  }
  const map = telegramChannelFor(chat);
  const channel = S.channels[map.channelId];
  if (!channel) return send("⛔ Canal lié introuvable, reconnectez avec /canaux puis /canal <id>.");
  const targets = (map.agentId && S.agents[map.agentId] ? [map.agentId] : channel.memberIds).filter((id) => S.agents[id]);
  if (!targets.length) return send("⛔ Aucun agent dans ce canal — ajoutez-en un dans Mybots (Modifier le canal).");
  targets.forEach((aid, i) => enqueueDelivery({ agentId: aid, channelId: channel.id, prompt: text, source: "telegram", telegramChatId: chat.id, recordUserMessage: i === 0 }));
}
async function telegramPollLoop() {
  for (;;) {
    try {
      const cfg = telegramCfg();
      if (!cfg.enabled || !telegramToken()) { await new Promise((r) => setTimeout(r, 3000)); continue; }
      const updates = await tgApi("getUpdates", { offset: Number(cfg.offset || 0), timeout: 25, allowed_updates: ["message"] }, 40000);
      if (!updates?.length) { await new Promise((r) => setTimeout(r, 1000)); continue; }
      for (const u of updates) {
        cfg.offset = Math.max(Number(cfg.offset || 0), Number(u.update_id) + 1);
        try { await processTelegramUpdate(u); } catch (e) { console.error("[telegram] update:", e.message); }
        store.save();
      }
    } catch (e) {
      console.error("[telegram] boucle:", e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

function enqueueDelivery({ agentId, channelId = null, prompt, clientMessageId = null, source = "ui", routineId = null, taskId = null, routineTrigger = null, recordUserMessage = true, telegramChatId = null }) {
  const agent = S.agents[agentId]; if (!agent) throw httpErr(404, `Agent introuvable: ${agentId}`);
  if (clientMessageId) { // idempotence (comme la CLI OpenBot: un POST rejoué ne duplique pas)
    const ex = Object.values(S.deliveries).find((d) => d.clientMessageId === clientMessageId && d.agentId === agentId);
    if (ex) return ex;
  }
  const key = threadKeyFor(agentId, channelId);
  const d = { id: "del_" + uid(), agentId, channelId, threadKey: key, prompt, clientMessageId, source, routineId, taskId, routineTrigger, telegramChatId,
    status: "queued", answer: null, error: null, createdAt: new Date().toISOString(), startedAt: null, endedAt: null };
  S.deliveries[d.id] = d;
  if (recordUserMessage) (S.threads[key] ??= []).push({ id: "msg_" + uid(), role: "user", agentId, text: prompt, ts: d.createdAt, deliveryId: d.id });
  store.save(); broadcast({ type: "delivery", delivery: d });
  queue.push(d.id); pump();
  return d;
}

function pump() {
  while (runningGlobal < (S.settings.maxParallel || 3) && queue.length) {
    const id = queue.shift(); const d = S.deliveries[id];
    if (!d || d.status !== "queued") continue;
    if ((runningPerAgent.get(d.agentId) || 0) >= 1) { queue.push(id); break; } // 1 tour à la fois par agent
    runningGlobal++; runningPerAgent.set(d.agentId, (runningPerAgent.get(d.agentId) || 0) + 1);
    runDelivery(d).finally(() => { runningGlobal--; runningPerAgent.set(d.agentId, runningPerAgent.get(d.agentId) - 1); pump(); });
  }
}

async function runDelivery(d) {
  const agent = S.agents[d.agentId];
  if (!agent) { d.status = "failed"; d.error = "Agent supprimé"; return settle(d); }
  const ac = new AbortController(); controllers.set(d.id, ac);
  d.status = "running"; d.startedAt = new Date().toISOString(); store.save(); broadcast({ type: "delivery", delivery: d });
  try {
    const workspace = resolve(agent.workspace || DATA_DIR);
    await mkdir(workspace, { recursive: true });
    const hLimit = agent.historyLimit ?? S.settings.historyLimit ?? 20; // par agent (ex. 350M : 4), 0 = aucun historique
    const history = hLimit > 0 ? (S.threads[d.threadKey] || []).slice(-hLimit * 2) : [];
    const histText = history.filter((m) => m.deliveryId !== d.id).map((m) => `${m.role === "user" ? "Utilisateur" : (S.agents[m.agentId]?.name || agent.name)}: ${m.text}`).join("\n").slice(-12000);
    const skills = await loadSkills(agent);
    let chanCtx = "";
    if (d.channelId) { // documents du canal injectés dans le contexte (texte, plafonnés)
      const ch = S.channels[d.channelId];
      if (ch?.documents?.length) {
        const parts = []; let total = 0;
        for (const doc of ch.documents) {
          if (total > 12000) break;
          try {
            const txt = await readFile(join(DATA_DIR, doc.rel), "utf8");
            const clean = txt.includes("\0") ? "(contenu binaire — métadonnées seulement)" : txt;
            parts.push(`--- Document « ${doc.name} » ---\n${clean.slice(0, 3500)}`); total += clean.length;
          } catch {}
        }
        if (parts.length) chanCtx = `Documents partagés dans ce canal :\n${parts.join("\n\n").slice(0, 14000)}`;
      }
    }
    const system = [agent.instructions || "", skills, chanCtx, histText ? `Historique récent:\n${histText}` : ""].filter(Boolean).join("\n\n");
    const fullPrompt = system ? `${system}\n\n---\nTâche:\n${d.prompt}` : d.prompt;
    const messages = [
      ...(system ? [{ role: "system", content: system }] : []),
      ...history.filter((m) => m.deliveryId !== d.id).map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.text })),
      { role: "user", content: d.prompt },
    ];
    let streamed = "";
    const answer = await runProvider({ agent, settings: S.settings, fullPrompt, taskPrompt: d.prompt, messages, workspace,
      timeoutMs: agent.timeoutMs || S.settings.defaultTimeoutMs, signal: ac.signal,
      onChunk: (c) => { streamed += c; broadcast({ type: "chunk", deliveryId: d.id, agentId: d.agentId, text: c }); } });
    d.answer = answer || streamed; d.status = "completed";
    if (d.taskId && d.channelId) { const t = (S.channels[d.channelId]?.tasks || []).find((x) => x.id === d.taskId); if (t) { t.status = "done"; t.updatedAt = new Date().toISOString(); } }
    (S.threads[d.threadKey] ??= []).push({ id: "msg_" + uid(), role: "assistant", agentId: d.agentId, text: d.answer, ts: new Date().toISOString(), deliveryId: d.id });
    if (d.routineId) { const rr = S.routines[d.routineId]; if (rr) { rr.retryCount = 0; rr.retryPending = false; } }
    // Routine messagerie: envoyer le résumé par e-mail au destinataire configuré.
    const rt = d.routineId ? S.routines[d.routineId] : null;
    if (rt?.mailSendTo) {
      const subject = `${rt.mailSendSubject || "Résumé Mybots"} — ${rt.name} (${new Date().toLocaleDateString("fr-FR")})`;
      callMail({ action: "send", smtp: resolveMailCfg("smtp"), to: rt.mailSendTo, subject, body: `${d.answer}\n\n— Généré par Mybots (routine « ${rt.name} »)` })
        .then(() => broadcast({ type: "mailSent", routineId: rt.id, to: rt.mailSendTo }))
        .catch((e) => {
          console.error("[mail] envoi résumé:", e.message);
          if ((d.routineTrigger === "schedule" || d.routineTrigger === "retry") && rt.retryUntilSuccess) {
            rt.retryCount = (rt.retryCount || 0) + 1;
            if (rt.retryCount <= 12) { rt.retryPending = true; rt.nextRunAt = new Date(Date.now() + 3600000).toISOString(); }
            else { rt.retryPending = false; rt.retryCount = 0; rt.nextRunAt = computeNext(rt); }
            rt.lastRuns = [{ ts: new Date().toISOString(), trigger: "retry-scheduled", status: "failed:mail-send", error: e.message, attempt: rt.retryCount, nextRunAt: rt.nextRunAt }, ...(rt.lastRuns || [])].slice(0, 20);
            store.save(); broadcast({ type: "routine", routine: publicRoutine(rt) });
          }
        });
    }
    // Réponse Telegram directe (message venu de Telegram) ou notification de routine.
    if (d.telegramChatId) sendTelegram(d.telegramChatId, d.answer).catch(() => {});
    else if (rt?.telegramChatId) sendTelegram(rt.telegramChatId, `${d.answer}\n\n— Généré par Mybots (routine « ${rt.name} »)`).catch(() => {});
  } catch (e) {
    d.status = ac.signal.aborted ? "cancelled" : "failed"; d.error = String(e.message || e).slice(0, 2000);
    if (d.taskId && d.channelId) { const t = (S.channels[d.channelId]?.tasks || []).find((x) => x.id === d.taskId); if (t) { t.status = "failed"; t.updatedAt = new Date().toISOString(); } }
    if (d.telegramChatId) sendTelegram(d.telegramChatId, `⚠️ Échec : ${d.error}`).catch(() => {});
    if (d.routineId && (d.routineTrigger === "schedule" || d.routineTrigger === "retry")) {
      const rr = S.routines[d.routineId];
      if (rr?.retryUntilSuccess) {
        rr.retryCount = (rr.retryCount || 0) + 1;
        if (rr.retryCount <= 12) { rr.retryPending = true; rr.nextRunAt = new Date(Date.now() + 3600000).toISOString(); }
        else { rr.retryPending = false; rr.retryCount = 0; rr.nextRunAt = computeNext(rr); }
        rr.lastRuns = [{ ts: new Date().toISOString(), trigger: "retry-scheduled", status: "failed:delivery", error: d.error, attempt: rr.retryCount, nextRunAt: rr.nextRunAt }, ...(rr.lastRuns || [])].slice(0, 20);
        broadcast({ type: "routine", routine: publicRoutine(rr) });
      }
    }
    if (d.status === "failed") (S.threads[d.threadKey] ??= []).push({ id: "msg_" + uid(), role: "assistant", agentId: d.agentId, text: `⚠️ Échec: ${d.error}`, ts: new Date().toISOString(), deliveryId: d.id });
  } finally {
    d.endedAt = new Date().toISOString(); controllers.delete(d.id); settle(d);
  }
}
function settle(d) {
  store.save(); broadcast({ type: "delivery", delivery: d });
  const ws = waiters.get(d.id) || []; waiters.delete(d.id); ws.forEach((r) => r(d));
  return d;
}
const waitDelivery = (id) => ["completed", "failed", "cancelled"].includes(S.deliveries[id]?.status)
  ? Promise.resolve(S.deliveries[id]) : new Promise((r) => (waiters.get(id) ?? waiters.set(id, []).get(id)).push(r));

// ---------- Routines (cron / once / interval / webhook) ----------
function computeNext(r) {
  try {
    if (r.schedule === "cron" && r.cron) return nextCronRun(r.cron)?.toISOString() || null;
    if (r.schedule === "once" && r.runAt) return new Date(r.runAt).toISOString();
    if (r.schedule === "interval" && r.intervalMs) return new Date(Date.now() + Number(r.intervalMs)).toISOString();
  } catch { return null; }
  return null;
}
async function runCheckScript(r, agent) {
  if (!r.checkScript) return { skip: false, output: "" };
  if (!S.settings.allowShell && !r.allowShell) return { skip: false, output: "" };
  return new Promise((res) => {
    const ws = resolve(agent?.workspace || DATA_DIR);
    const ch = spawn("sh", ["-lc", r.checkScript], { cwd: ws });
    let out = ""; const t = setTimeout(() => { ch.kill("SIGKILL"); res({ skip: false, output: out }); }, 30000);
    ch.stdout.on("data", (c) => out += c); ch.stderr.on("data", (c) => out += c);
    ch.on("close", () => { clearTimeout(t); res({ skip: !out.trim(), output: out.slice(0, 2000) }); });
    ch.on("error", () => { clearTimeout(t); res({ skip: false, output: "" }); });
  });
}
async function fireRoutine(r, trigger = "schedule", promptOverride = null) {
  const agent = S.agents[r.agentId];
  const prompt = promptOverride || r.prompt;
  const rec = { ts: new Date().toISOString(), trigger, status: "started" };
  if (!agent) { rec.status = "failed:agent-missing"; }
  else if (r.channelId) { const d = enqueueDelivery({ agentId: r.agentId, channelId: r.channelId, prompt, source: "routine:" + r.id, routineId: r.id, routineTrigger: (trigger === "schedule" || trigger === "retry") ? trigger : null }); rec.deliveryId = d.id; rec.status = "queued"; }
  else {
    const chk = await runCheckScript(r, agent);
    rec.checkOutput = chk.output || undefined;
    let mailText = "", mailFailed = false;
    if (r.mailSearch?.folder || r.mailSearch?.fromContains || r.mailSearch?.subjectContains) {
      try {
        let res;
        try { res = await mailFetch(r.mailSearch); }
        catch (e1) { // Retry unique après 20 s : DNS/réseau transitoire au réveil de la machine
          rec.mailRetry = e1.message;
          await new Promise((r2) => setTimeout(r2, 20000));
          res = await mailFetch(r.mailSearch);
        }
        rec.mailCount = res.count;
        if (!res.count && !chk.output) { rec.status = "skipped:no-mail"; }
        mailText = formatMail(res.emails || []);
      } catch (e) { mailFailed = true; rec.status = "failed:mail"; rec.error = e.message; }
    }
    if (rec.status === "skipped:no-mail" || mailFailed) { /* rien à lancer */ }
    else if (chk.skip) rec.status = "skipped:no-change"; // check script silencieux = rien à faire (économise le modèle)
    else { const p = prompt.replaceAll("{mail}", mailText).replaceAll("{check}", chk.output || ""); const d = enqueueDelivery({ agentId: r.agentId, prompt: p, source: "routine:" + r.id, routineId: r.id, routineTrigger: (trigger === "schedule" || trigger === "retry") ? trigger : null }); rec.deliveryId = d.id; rec.status = "queued"; }
  }
  r.lastRuns = [rec, ...(r.lastRuns || [])].slice(0, 20);
  r.lastRunAt = rec.ts;
  if (trigger === "schedule") r.retryCount = 0;
  if ((trigger === "schedule" || trigger === "retry") && r.retryUntilSuccess && rec.status.startsWith("failed")) {
    // Échec (messagerie, agent indisponible…) : nouvelle tentative dans 1 h, jusqu'à 12 fois.
    r.retryCount = (r.retryCount || 0) + 1;
    if (r.retryCount <= 12) { r.retryPending = true; r.nextRunAt = new Date(Date.now() + 3600000).toISOString(); }
    else { r.retryPending = false; r.retryCount = 0; r.nextRunAt = computeNext(r); }
  } else {
    if (rec.status.startsWith("skipped")) { r.retryPending = false; r.retryCount = 0; }
    r.nextRunAt = computeNext(r);
  }
  store.save(); broadcast({ type: "routine", routine: publicRoutine(r) });
  return rec;
}
setInterval(async () => {
  const now = Date.now();
  for (const r of Object.values(S.routines)) {
    if (!r.enabled) continue;
    if (!r.nextRunAt) { r.nextRunAt = computeNext(r); continue; }
    if (new Date(r.nextRunAt).getTime() <= now) await fireRoutine(r, r.retryPending ? "retry" : "schedule").catch((e) => console.error("[routine]", e.message));
  }
}, 20000).unref();

function publicRoutine(r) { return { ...r, webhookUrl: `/hooks/${r.id}` }; }

// ---------- Modèles locaux de cette machine (Ollama/LM Studio) + adéquation mémoire ----------
// Seuls les modèles réellement installés sont proposés. RAM estimée ≈ poids du modèle ×1.15 + 0,4 Go
// (cache KV). « comfortable » si elle tient dans 45 % de la RAM totale, « fits » jusqu'à 70 %.
let modelsCache = { at: 0, data: null };
function parseParamsB(s) {
  const m = String(s || "").match(/([\d.]+)\s*([BM])/i); if (!m) return 0;
  const v = Number(m[1]); return m[2].toUpperCase() === "B" ? v : v / 1000;
}
async function fetchJsonT(url, ms = 2500) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
async function getLocalModels() {
  if (modelsCache.data && Date.now() - modelsCache.at < 30000) return modelsCache.data;
  const totalGb = totalmem() / 1e9;
  const machine = { totalRamGB: +totalGb.toFixed(1), freeRamGB: +(freemem() / 1e9).toFixed(1), cpus: cpus().length, cpuModel: (cpus()[0]?.model || "").trim() };
  const annotate = (m, loaded) => {
    const sizeGB = m.size ? +(m.size / 1e9).toFixed(2) : 0;
    const estRamGB = sizeGB ? +(sizeGB * 1.15 + 0.4).toFixed(2) : 0;
    const fit = !estRamGB ? "unknown" : estRamGB <= totalGb * 0.45 ? "comfortable" : estRamGB <= totalGb * 0.7 ? "fits" : "too-heavy";
    return { name: m.name, sizeGB, paramsB: parseParamsB(m.details?.parameter_size), quantization: m.details?.quantization_level || "", family: m.details?.family || "", contextLength: m.details?.context_length || 0, loaded: !!loaded, estRamGB, fit };
  };
  let ollama = { available: false, models: [] }, lmstudio = { available: false, models: [] };
  try {
    const [tags, ps] = await Promise.all([fetchJsonT("http://127.0.0.1:11434/api/tags"), fetchJsonT("http://127.0.0.1:11434/api/ps").catch(() => ({ models: [] }))]);
    const loadedNames = new Set((ps.models || []).map((m) => m.name));
    ollama = { available: true, models: (tags.models || []).map((m) => annotate(m, loadedNames.has(m.name))) };
  } catch {}
  try {
    const ms = await fetchJsonT("http://127.0.0.1:1234/v1/models", 1500);
    lmstudio = { available: true, models: (ms.data || []).map((m) => ({ name: m.id, sizeGB: 0, paramsB: 0, quantization: "", family: "", contextLength: 0, loaded: false, estRamGB: 0, fit: "unknown" })) };
  } catch {}
  const usable = ollama.models.filter((m) => m.fit !== "too-heavy");
  const pick = (arr, fn) => arr.length ? [...arr].sort(fn)[0].name : null;
  const recommendations = {
    fastest: pick(usable, (a, b) => a.sizeGB - b.sizeGB),
    recommended: pick(usable.filter((m) => m.fit === "comfortable") || usable, (a, b) => b.paramsB - a.paramsB || a.sizeGB - b.sizeGB) || pick(usable, (a, b) => b.paramsB - a.paramsB),
    coding: pick(usable.filter((m) => /coder|code/i.test(m.name)), (a, b) => b.paramsB - a.paramsB),
  };
  const data = { machine, ollama, lmstudio, recommendations, generatedAt: new Date().toISOString() };
  modelsCache = { at: Date.now(), data }; return data;
}

// ---------- Détection providers ----------
async function detectProviders() {
  const bins = ["codex", "claude", "grok", "hermes", "opencode", "ollama"];
  const found = {};
  for (const b of bins) {
    found[b] = await new Promise((res) => {
      const ch = spawn(process.platform === "win32" ? "where" : "which", [b]);
      let o = ""; ch.stdout.on("data", (c) => o += c); ch.on("close", (c) => res(c === 0 ? o.trim().split("\n")[0] : null)); ch.on("error", () => res(null));
    });
  }
  let ollamaHttp = false;
  try { const r = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(800) }); ollamaHttp = r.ok; } catch {}
  const envKeys = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY"].map((k) => ({ name: k, present: !!process.env[k] }));
  return { binaries: found, ollamaHttp, envKeys, presets: Object.keys(CLI_PRESETS), httpProviders: Object.keys(S.settings.httpProviders) };
}

// ---------- Exemples pré-établis (routines & workflows) ----------
// {agent} dans les étapes de workflow est remplacé par l'agent choisi dans l'UI.
const ROUTINE_PRESETS = [
  { emoji: "☀️", name: "Brief du matin", description: "Chaque jour ouvrable à 8 h : l’agent prépare les priorités du jour.", prompt: "Prépare mon brief du jour : 1) passe en revue l’historique récent de ce chat, 2) liste les 3 priorités du jour avec une première action concrète pour chacune, 3) signale toute échéance ou sujet en attente.", schedule: "cron", cron: "0 8 * * 1-5", checkScript: null, allowShell: false },
  { emoji: "📥", name: "Boîte de réception (script de contrôle)", description: "Toutes les 30 min : ne lance le modèle que si .mybots/inbox.md contient quelque chose. Montre le check-script qui économise les appels.", prompt: "Traite chaque élément de la boîte de réception ci-dessous (fournie par le script de contrôle) : classe, résume en une ligne chacun, et propose l’action suivante. Contenu :\n{check}", schedule: "interval", intervalMs: 1800000, checkScript: "test -s .mybots/inbox.md && cat .mybots/inbox.md", allowShell: true },
  { emoji: "🚨", name: "Surveillance d’erreurs (horaire)", description: "Chaque heure : lit les erreurs récentes d’app.log ; si aucune, le script ne produit rien et l’appel au modèle est sauté.", prompt: "Voici les erreurs récentes détectées dans les journaux :\n{check}\nExplique la cause probable de chacune et la correction à appliquer, par ordre de gravité.", schedule: "cron", cron: "0 * * * *", checkScript: "tail -n 100 app.log 2>/dev/null | grep -iE 'error|exception|fatal' || true", allowShell: true },
  { emoji: "🧹", name: "Inventaire nettoyage (dimanche 3 h)", description: "Inventaire hebdomadaire des fichiers temporaires/encombrants du workspace — sans rien supprimer sans validation.", prompt: "Fais l’inventaire du workspace : fichiers temporaires, journaux anciens, doublons évidents et gros fichiers. Présente un tableau (chemin, taille, ancienneté, action proposée). Ne supprime rien : propose, j’arbitrerai.", schedule: "cron", cron: "0 3 * * 0", checkScript: null, allowShell: false },
  { emoji: "🌙", name: "Résumé de fin de journée", description: "Chaque jour ouvrable à 17 h 45 : résumé du travail accompli et des sujets en attente pour demain.", prompt: "Résume la journée à partir de notre historique : ce qui est terminé, ce qui est en cours, ce qui est bloqué (et pourquoi), et les 3 premières actions recommandées pour demain matin.", schedule: "cron", cron: "45 17 * * 1-5", checkScript: null, allowShell: false },
  { emoji: "🔗", name: "Alerte webhook externe", description: "Se déclenche via POST /hooks/<id> (secret dédié) : idéal pour un CRM, un formulaire ou un service tiers.", prompt: "Un événement externe vient d’arriver (voir le payload ajouté par Mybots à la fin de ce message). Qualifie-le en une phrase, dis s’il est urgent, et propose la réponse/action appropriée.", schedule: "webhook", checkScript: null, allowShell: false },
  { emoji: "📧", name: "Résumé quotidien de ma messagerie", description: "Chaque jour à 8 h : lit les e-mails non lus des dernières 24 h (critères réglables dans le formulaire), l’agent en fait le résumé de la tâche précise demandée dans le prompt, et l’envoie par e-mail si un destinataire est indiqué. Exige la messagerie configurée dans Réglages.", prompt: "Voici les e-mails reçus (critères : non lus, dernières 24 h) :\n{mail}\n\nProduis le résumé quotidien demandé : 1) l’essentiel en 3-5 puces, 2) les e-mails qui demandent une action (expéditeur + action concrète), 3) le reste en une ligne chacun. Sois précis, sans inventer.", schedule: "cron", cron: "0 8 * * *", checkScript: null, allowShell: false,
    mailSearch: { folder: "INBOX", unread: true, sinceDays: 1, maxMessages: 30, fromContains: "", subjectContains: "" }, mailSendTo: "", retryUntilSuccess: true },
];
const WORKFLOW_PRESETS = [
  { emoji: "🔎", name: "Recherche → Synthèse", description: "Un agent analyse le sujet (saisi au lancement), un second produit la synthèse actionnable.", steps: [
    { type: "agent", agentId: "{agent}", prompt: "Analyse de façon structurée le sujet suivant : {prev}\nDonne : faits établis, options possibles, risques et inconnues. Reste factuel." },
    { type: "agent", agentId: "{agent}", prompt: "À partir de cette analyse :\n{prev}\nProduis une synthèse actionnable : recommandation en une phrase, puis 5 puces d’actions concrètes." } ] },
  { emoji: "💻", name: "Code → Revue", description: "Un agent écrit/ajuste le code demandé, un second le relit (bugs, sécurité) et propose la version corrigée.", steps: [
    { type: "agent", agentId: "{agent}", prompt: "Écris le code demandé (juste le code, commenté sobrement) :\n{prev}" },
    { type: "agent", agentId: "{agent}", prompt: "Relis ce code :\n{prev}\nSignale les bugs, failles et cas limites, puis donne la version corrigée complète." } ] },
  { emoji: "🗂️", name: "Shell → Résumé", description: "Exécute une commande dans le workspace de l’agent (nécessite « Autoriser shell » dans Réglages), puis un agent résume sa sortie.", steps: [
    { type: "shell", agentId: "{agent}", command: "pwd; ls -la | head -25; echo ---; git status --short 2>/dev/null | head -20 || true" },
    { type: "agent", agentId: "{agent}", prompt: "Voici la sortie d’une commande shell dans le workspace :\n{prev}\nRésume en français : contenu du dossier, modifications récentes éventuelles, et points d’attention." } ] },
  { emoji: "🌐", name: "Page web → Résumé", description: "Télécharge une page (étape HTTP), puis un agent la résume. Change l’URL dans le formulaire.", steps: [
    { type: "http", url: "https://example.com/", method: "GET" },
    { type: "agent", agentId: "{agent}", prompt: "Résume cette page web en français (idée principale, informations clés, à quoi elle sert) :\n{prev}" } ] },
  { emoji: "✍️", name: "Rédaction en 3 temps", description: "Plan → rédaction → relecture/correction par l’agent (ou par 3 agents différents si vous modifiez les étapes).", steps: [
    { type: "agent", agentId: "{agent}", prompt: "Pour le sujet/texte suivant, propose uniquement un plan détaillé (titres et intentions par paragraphe) :\n{prev}" },
    { type: "agent", agentId: "{agent}", prompt: "À partir de ce plan :\n{prev}\nRédige le texte complet, ton clair, phrases courtes." },
    { type: "agent", agentId: "{agent}", prompt: "Relis et corrige ce texte (clarté, répétitions, orthographe) puis donne la version finale :\n{prev}" } ] },
];

// ---------- HTTP helpers ----------
function httpErr(code, msg) { const e = new Error(msg); e.code = code; return e; }
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(body);
}
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 2_000_000) throw httpErr(413, "Corps trop volumineux (2 Mo max)"); chunks.push(c); }
  const t = Buffer.concat(chunks).toString("utf8");
  return t ? JSON.parse(t) : {};
}
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json" };

async function handleApi(req, res, path, query, isV1) {
  const seg = path.split("/").filter(Boolean); // api|v1, ...
  const rest = seg.slice(1);
  const body = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" ? await readBody(req) : {};
  const pubAgent = (a) => ({ ...a });
  const listAgents = () => Object.values(S.agents).filter((a) => !isV1 || a.localScripts !== false).map(pubAgent);

  if (rest[0] === "agents" && rest.length === 1 && req.method === "GET") return sendJson(res, 200, listAgents());
  if (rest[0] === "agents" && rest.length === 1 && req.method === "POST") {
    if (!body.name) throw httpErr(400, "name requis");
    const a = { id: "agt_" + uid(), name: String(body.name), provider: body.provider || "echo", model: body.model || "",
      instructions: body.instructions || "", workspace: body.workspace || join(DATA_DIR, "workspaces", String(body.name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent"),
      reasoningEffort: body.reasoningEffort || "", providerAccountId: body.providerAccountId || "default",
      skills: body.skills || [], color: body.color || "#6d5df6", emoji: body.emoji || "🤖",
      command: body.command || null, promptViaStdin: body.promptViaStdin ?? undefined,
      timeoutMs: body.timeoutMs || undefined, localScripts: body.localScripts ?? true,
      temperature: body.temperature !== undefined ? Number(body.temperature) : undefined,
      historyLimit: body.historyLimit !== undefined ? Number(body.historyLimit) : undefined,
      createdAt: new Date().toISOString() };
    S.agents[a.id] = a; store.save(); return sendJson(res, 201, pubAgent(a));
  }
  if (rest[0] === "agents" && rest.length >= 2) {
    const agent = S.agents[rest[1]]; if (!agent) throw httpErr(404, "Agent introuvable");
    if (rest.length === 2 && (req.method === "PATCH" || req.method === "PUT")) { Object.assign(agent, pickAgent(body)); store.save(); return sendJson(res, 200, pubAgent(agent)); }
    if (rest.length === 2 && req.method === "DELETE") { delete S.agents[rest[1]]; store.save(); return sendJson(res, 200, { ok: true }); }
    if (rest[2] === "messages" && req.method === "POST") {
      const text = String(body.text || body.prompt || "").trim(); if (!text) throw httpErr(400, "text requis");
      const d = enqueueDelivery({ agentId: agent.id, channelId: body.channelId || null, prompt: text, clientMessageId: body.clientMessageId || null, source: "api" });
      return sendJson(res, 201, { messageId: d.threadKey, deliveries: [publicDelivery(d)] });
    }
    if (rest[2] === "deliveries" && rest[3] && req.method === "GET") {
      const d = S.deliveries[rest[3]]; if (!d || d.agentId !== agent.id) throw httpErr(404, "Delivery introuvable");
      return sendJson(res, 200, publicDelivery(d));
    }
    if (rest[2] === "deliveries" && req.method === "GET") return sendJson(res, 200, Object.values(S.deliveries).filter((d) => d.agentId === agent.id).slice(-50).map(publicDelivery));
    if (rest[2] === "pending" && req.method === "GET") return sendJson(res, 200, { prompts: [], approvals: [], browserTakeovers: [] });
    if (rest[2] === "context" && rest[3] === "clear" && req.method === "POST") {
      const key = threadKeyFor(agent.id, null); S.threads[key] = [{ id: "msg_" + uid(), role: "system", agentId: agent.id, text: "— nouveau chat —", ts: new Date().toISOString() }]; store.save();
      return sendJson(res, 200, { ok: true });
    }
    if (rest[2] === "settings" && req.method === "POST") { Object.assign(agent, pickAgent(body)); store.save(); return sendJson(res, 200, pubAgent(agent)); }
    if (rest[2] === "cancel" && req.method === "POST") {
      const ids = body.deliveryId ? [body.deliveryId] : Object.values(S.deliveries).filter((d) => d.agentId === agent.id && d.status === "running").map((d) => d.id);
      ids.forEach((id) => controllers.get(id)?.abort());
      if (!body.deliveryId) for (const d of Object.values(S.deliveries).filter((x) => x.agentId === agent.id && x.status === "queued")) { d.status = "cancelled"; d.endedAt = new Date().toISOString(); settle(d); ids.push(d.id); }
      return sendJson(res, 200, { ok: true, cancelled: ids });
    }
    if (rest[2] === "history" && req.method === "GET") {
      const key = threadKeyFor(agent.id, body.channelId || query.get("channelId") || null);
      return sendJson(res, 200, (S.threads[key] || []).slice(-200));
    }
  }
  if (rest[0] === "channels") {
    if (req.method === "GET" && rest.length === 1) return sendJson(res, 200, Object.values(S.channels));
    if (req.method === "POST" && rest.length === 1) {
      if (!body.name) throw httpErr(400, "name requis");
      const c = { id: "ch_" + uid(), name: body.name, topic: body.topic || "", memberIds: (body.memberIds || []).filter((id) => S.agents[id]), documents: [], tasks: [], createdAt: new Date().toISOString() };
      S.channels[c.id] = c; store.save(); return sendJson(res, 201, c);
    }
    if (rest[1] && req.method === "PATCH") {
      const c = S.channels[rest[1]]; if (!c) throw httpErr(404, "Channel introuvable");
      if (body.name !== undefined) c.name = String(body.name);
      if (body.topic !== undefined) c.topic = String(body.topic);
      if (Array.isArray(body.memberIds)) c.memberIds = body.memberIds.filter((id) => S.agents[id]);
      if (Array.isArray(body.sequenceSteps)) c.sequenceSteps = body.sequenceSteps.filter((s) => s && S.agents[s.agentId]).map((s) => ({ agentId: s.agentId, instruction: String(s.instruction || "").slice(0, 4000) })).slice(0, 12);
      store.save(); broadcast({ type: "channel", channel: c }); return sendJson(res, 200, c);
    }
    // Documents du canal (texte) : stockés sous DATA_DIR/channels/<id>/, injectés dans les prompts du canal.
    if (rest[1] && rest[2] === "documents") {
      const c = S.channels[rest[1]]; if (!c) throw httpErr(404, "Channel introuvable");
      c.documents ??= [];
      if (req.method === "POST") {
        const name = String(body.name || "document").replace(/[^\w.\-À-ÿ ]+/g, "_").slice(0, 120);
        const content = String(body.content ?? "");
        if (!content.trim()) throw httpErr(400, "content requis (texte du document)");
        if (content.length > 1_500_000) throw httpErr(413, "Document trop volumineux (1,5 Mo de texte max)");
        const doc = { id: "doc_" + uid(), name, size: Buffer.byteLength(content), addedAt: new Date().toISOString() };
        doc.rel = join("channels", c.id, doc.id + "-" + name);
        await mkdir(join(DATA_DIR, "channels", c.id), { recursive: true });
        await writeFile(join(DATA_DIR, doc.rel), content, { mode: 0o600 });
        c.documents.push(doc); store.save(); broadcast({ type: "channel", channel: c });
        return sendJson(res, 201, doc);
      }
      const doc = c.documents.find((x) => x.id === rest[3]);
      if (!doc) throw httpErr(404, "Document introuvable");
      if (req.method === "DELETE") {
        c.documents = c.documents.filter((x) => x.id !== doc.id);
        await unlink(join(DATA_DIR, doc.rel)).catch(() => {});
        store.save(); broadcast({ type: "channel", channel: c }); return sendJson(res, 200, { ok: true });
      }
    }
    // Tâches du canal : titre/prompt, agent ciblé ou tous, statut suivi, lancement = livraison(s) dans le canal.
    if (rest[1] && rest[2] === "tasks") {
      const c = S.channels[rest[1]]; if (!c) throw httpErr(404, "Channel introuvable");
      c.tasks ??= [];
      if (req.method === "POST" && !rest[3]) {
        if (!body.title && !body.prompt) throw httpErr(400, "title ou prompt requis");
        const t = { id: "tsk_" + uid(), title: String(body.title || body.prompt || "Tâche").slice(0, 200), prompt: String(body.prompt || body.title || ""), agentId: body.agentId && S.agents[body.agentId] ? body.agentId : null, status: "todo", deliveryId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        c.tasks.push(t); store.save(); broadcast({ type: "channel", channel: c }); return sendJson(res, 201, t);
      }
      const t = c.tasks.find((x) => x.id === rest[3]);
      if (!t) throw httpErr(404, "Tâche introuvable");
      if (req.method === "PATCH") {
        for (const k of ["title", "prompt"]) if (body[k] !== undefined) t[k] = String(body[k]);
        if (body.agentId !== undefined) t.agentId = body.agentId && S.agents[body.agentId] ? body.agentId : null;
        if (body.status !== undefined && ["todo", "doing", "done", "failed"].includes(body.status)) t.status = body.status;
        t.updatedAt = new Date().toISOString(); store.save(); broadcast({ type: "channel", channel: c }); return sendJson(res, 200, t);
      }
      if (req.method === "DELETE") { c.tasks = c.tasks.filter((x) => x.id !== t.id); store.save(); broadcast({ type: "channel", channel: c }); return sendJson(res, 200, { ok: true }); }
      if (rest[4] === "run" && req.method === "POST") {
        const prompt = [t.title, t.prompt].filter(Boolean).join("\n\n");
        const targets = (t.agentId ? [t.agentId] : c.memberIds).filter((aid) => S.agents[aid]);
        if (!targets.length) throw httpErr(400, "Aucun agent membre valide du canal (ajoutez-en via Modifier)");
        const deliveries = targets.map((aid, i) => enqueueDelivery({ agentId: aid, channelId: c.id, prompt, taskId: t.id, source: "channel-task", recordUserMessage: i === 0 }));
        t.status = "doing"; t.deliveryId = deliveries[0].id; t.updatedAt = new Date().toISOString();
        store.save(); broadcast({ type: "channel", channel: c });
        return sendJson(res, 201, { task: t, deliveries: deliveries.map(publicDelivery) });
      }
    }
    if (rest[1] && rest[2] === "cancel" && req.method === "POST") {
      const c = S.channels[rest[1]]; if (!c) throw httpErr(404, "Channel introuvable");
      const cancelled = [];
      for (const d of Object.values(S.deliveries).filter((x) => x.channelId === c.id && (x.status === "running" || x.status === "queued"))) {
        if (d.status === "running") controllers.get(d.id)?.abort();
        else { d.status = "cancelled"; d.endedAt = new Date().toISOString(); settle(d); }
        cancelled.push(d.id);
      }
      return sendJson(res, 200, { ok: true, cancelled });
    }
    // Séquence de canal : étapes enchaînées agent par agent. {input} = tâche initiale, {prev} = réponse de l'étape précédente.
    if (rest[1] && rest[2] === "sequence" && rest[3] === "run" && req.method === "POST") {
      const c = S.channels[rest[1]]; if (!c) throw httpErr(404, "Channel introuvable");
      const steps = (c.sequenceSteps || []).filter((s) => S.agents[s.agentId]);
      if (!steps.length) throw httpErr(400, "Aucune séquence configurée dans ce canal (bouton Séquence → configurer les étapes)");
      const input = String(body.input || body.text || "").trim();
      if (!input) throw httpErr(400, "input requis (la tâche initiale)");
      const run = { id: "csr_" + uid(), channelId: c.id, status: "running", steps: [], startedAt: new Date().toISOString(), input };
      S.channelRuns[run.id] = run;
      const key = `ch:${c.id}`;
      (S.threads[key] ??= []).push({ id: "msg_" + uid(), role: "user", agentId: steps[0].agentId, text: input, ts: run.startedAt });
      store.save(); broadcast({ type: "channelRun", run });
      (async () => {
        let prev = input;
        try {
          for (const step of steps) {
            const tpl = step.instruction.trim() || "{prev}";
            const prompt = tpl.replaceAll("{input}", input).replaceAll("{prev}", prev);
            const d = enqueueDelivery({ agentId: step.agentId, channelId: c.id, prompt, source: "channel-sequence", recordUserMessage: false });
            const rec = { agentId: step.agentId, deliveryId: d.id, status: "running" };
            run.steps.push(rec); broadcast({ type: "channelRun", run });
            const done = await waitDelivery(d.id);
            rec.status = done.status; rec.output = (done.answer || done.error || "").slice(0, 8000);
            if (done.status !== "completed") throw new Error(`Étape ${S.agents[step.agentId]?.name || step.agentId}: ${done.status}${done.error ? " — " + done.error : ""}`);
            prev = done.answer || "";
            store.save(); broadcast({ type: "channelRun", run });
          }
          run.status = "completed";
          (S.threads[key] ??= []).push({ id: "msg_" + uid(), role: "system", agentId: steps[steps.length - 1].agentId, text: `✅ Séquence terminée (${steps.length} étapes)`, ts: new Date().toISOString(), runId: run.id });
        } catch (e) {
          run.status = run.steps.some((s) => s.status === "cancelled") ? "cancelled" : "failed";
          run.error = String(e.message || e);
          (S.threads[key] ??= []).push({ id: "msg_" + uid(), role: "system", agentId: steps[0].agentId, text: `⛔ Séquence arrêtée : ${run.error}`, ts: new Date().toISOString(), runId: run.id });
        }
        run.endedAt = new Date().toISOString(); store.save();
        broadcast({ type: "channelRun", run }); broadcast({ type: "delivery", delivery: { id: run.id, agentId: steps[0].agentId, channelId: c.id, status: run.status } });
      })();
      return sendJson(res, 201, run);
    }
    if (rest[1] && rest[2] === "sequence" && rest[3] === "runs" && req.method === "GET")
      return sendJson(res, 200, Object.values(S.channelRuns).filter((r) => r.channelId === rest[1]).slice(-10).reverse());
    if (rest[1] && req.method === "POST" && rest[2] === "messages") {
      const c = S.channels[rest[1]]; if (!c) throw httpErr(404, "Channel introuvable");
      const text = String(body.text || "").trim(); if (!text) throw httpErr(400, "text requis");
      const targets = (body.agentId ? [body.agentId] : c.memberIds).filter((aid) => S.agents[aid]);
      if (!targets.length) throw httpErr(400, "Aucun agent membre valide dans ce canal (ajoutez-en via Modifier)");
      const deliveries = targets.map((aid, i) => enqueueDelivery({ agentId: aid, channelId: c.id, prompt: text, source: "channel", recordUserMessage: i === 0 }));
      return sendJson(res, 201, { deliveries: deliveries.map(publicDelivery) });
    }
    if (rest[1] && req.method === "GET" && rest[2] === "history")
      return sendJson(res, 200, (S.threads[`ch:${rest[1]}`] || []).slice(-200));
    if (rest[1] && req.method === "DELETE") {
      const c = S.channels[rest[1]];
      if (c) for (const doc of c.documents || []) await unlink(join(DATA_DIR, doc.rel)).catch(() => {});
      delete S.channels[rest[1]]; store.save(); broadcast({ type: "channelDeleted", channelId: rest[1] }); return sendJson(res, 200, { ok: true });
    }
  }
  if (rest[0] === "deliveries" && req.method === "GET") {
    const aid = query.get("agentId");
    return sendJson(res, 200, Object.values(S.deliveries).filter((d) => !aid || d.agentId === aid).slice(-100).map(publicDelivery).reverse());
  }
  if (rest[0] === "routines") {
    if (req.method === "GET" && rest.length === 1) return sendJson(res, 200, Object.values(S.routines).map(publicRoutine));
    if (req.method === "POST" && rest.length === 1) {
      if (!body.name || !body.agentId || !body.prompt) throw httpErr(400, "name, agentId, prompt requis");
      if (body.schedule === "cron") { if (!body.cron) throw httpErr(400, "cron requis"); validateCron(body.cron); }
      const r = { id: "rt_" + uid(), name: body.name, agentId: body.agentId, channelId: body.channelId || null, prompt: body.prompt,
        schedule: body.schedule || "cron", cron: body.cron || null, runAt: body.runAt || null, intervalMs: body.intervalMs || null,
        webhookSecret: body.schedule === "webhook" ? (body.webhookSecret || randomBytes(16).toString("base64url")) : null,
        checkScript: body.checkScript || null, allowShell: body.allowShell || false, enabled: body.enabled ?? true, lastRuns: [], lastRunAt: null,
        mailSearch: body.mailSearch || null, mailSendTo: body.mailSendTo || null, mailSendSubject: body.mailSendSubject || null, telegramChatId: body.telegramChatId || null,
        retryUntilSuccess: body.retryUntilSuccess || false, retryPending: false, retryCount: 0 };
      r.nextRunAt = computeNext(r); S.routines[r.id] = r; store.save(); return sendJson(res, 201, publicRoutine(r));
    }
    const r = S.routines[rest[1]]; if (!r) throw httpErr(404, "Routine introuvable");
    if (req.method === "PATCH") { Object.assign(r, body, { id: r.id }); if (r.schedule === "cron") validateCron(r.cron); r.nextRunAt = computeNext(r); store.save(); return sendJson(res, 200, publicRoutine(r)); }
    if (req.method === "DELETE") { delete S.routines[r.id]; store.save(); return sendJson(res, 200, { ok: true }); }
    if (rest[2] === "run" && req.method === "POST") { const rec = await fireRoutine(r, "manual"); return sendJson(res, 200, rec); }
    if (rest[2] === "test" && req.method === "POST") { const agent = S.agents[r.agentId]; const chk = await runCheckScript(r, agent); return sendJson(res, 200, chk); }
  }
  if (rest[0] === "workflows") {
    if (req.method === "GET" && rest.length === 1) return sendJson(res, 200, Object.values(S.workflows));
    if (req.method === "POST" && rest.length === 1) {
      if (!body.name || !Array.isArray(body.steps)) throw httpErr(400, "name et steps[] requis");
      const w = { id: "wf_" + uid(), name: body.name, steps: body.steps, createdAt: new Date().toISOString() };
      S.workflows[w.id] = w; store.save(); return sendJson(res, 201, w);
    }
    const w = S.workflows[rest[1]]; if (!w) throw httpErr(404, "Workflow introuvable");
    if (req.method === "PATCH") { Object.assign(w, { name: body.name ?? w.name, steps: body.steps ?? w.steps }); store.save(); return sendJson(res, 200, w); }
    if (req.method === "DELETE") { delete S.workflows[rest[1]]; store.save(); return sendJson(res, 200, { ok: true }); }
    if (rest[2] === "run" && req.method === "POST") {
      const run = { id: "wr_" + uid(), workflowId: w.id, status: "running", steps: [], startedAt: new Date().toISOString(), input: body.input || "" };
      S.workflowRuns[run.id] = run; store.save(); broadcast({ type: "workflowRun", run });
      (async () => {
        let prev = String(body.input || "");
        try {
          for (const step of w.steps) {
            const promptTpl = String(step.prompt || step.text || "{prev}").replaceAll("{prev}", prev);
            if (step.type === "shell") {
              if (!S.settings.allowShell) throw new Error("Étape shell désactivée (MYBOTS_ALLOW_SHELL / settings.allowShell)");
              const out = await new Promise((res2, rej2) => { const ch = spawn("sh", ["-lc", step.command], { cwd: agentWs(step.agentId) }); let o = ""; ch.stdout.on("data", (c) => o += c); ch.stderr.on("data", (c) => o += c); ch.on("close", (c) => c === 0 ? res2(o) : rej2(new Error(o.slice(-500)))); ch.on("error", rej2); });
              run.steps.push({ type: "shell", output: out.slice(0, 8000) }); prev = out; }
            else if (step.type === "http") {
              const rr = await fetch(step.url, { method: step.method || "GET", headers: step.headers || {}, body: step.body ? String(step.body).replaceAll("{prev}", prev) : undefined, signal: AbortSignal.timeout(30000) });
              prev = await rr.text(); run.steps.push({ type: "http", status: rr.status, output: prev.slice(0, 8000) }); }
            else { // agent
              const aid = step.agentId; if (!aid || !S.agents[aid]) throw new Error(`Étape agent: agentId invalide (${aid})`);
              const d = enqueueDelivery({ agentId: aid, prompt: promptTpl, source: "workflow:" + w.id });
              const done = await waitDelivery(d.id); run.steps.push({ type: "agent", agentId: aid, deliveryId: d.id, status: done.status, output: (done.answer || done.error || "").slice(0, 8000) });
              if (done.status !== "completed") throw new Error(`Étape agent ${aid}: ${done.status} ${done.error || ""}`);
              prev = done.answer || ""; }
            store.save(); broadcast({ type: "workflowRun", run });
          }
          run.status = "completed";
        } catch (e) { run.status = "failed"; run.error = String(e.message || e); }
        run.endedAt = new Date().toISOString(); store.save(); broadcast({ type: "workflowRun", run });
      })();
      return sendJson(res, 201, run);
    }
    if (rest[2] === "runs" && req.method === "GET") return sendJson(res, 200, Object.values(S.workflowRuns).filter((r) => r.workflowId === w.id).slice(-20).reverse());
  }
  if (rest[0] === "presets" && req.method === "GET") return sendJson(res, 200, { routines: ROUTINE_PRESETS, workflows: WORKFLOW_PRESETS });
  if (rest[0] === "models" && req.method === "GET") return sendJson(res, 200, await getLocalModels());
  if (rest[0] === "providers" && rest[1] === "detect" && req.method === "GET") return sendJson(res, 200, await detectProviders());
  if (rest[0] === "providers" && rest[2] === "models" && req.method === "GET") { // modèles réels du fournisseur (son API /models)
    const cfg = S.settings.httpProviders?.[rest[1]];
    if (!cfg) throw httpErr(404, `Fournisseur inconnu: ${rest[1]}`);
    const headers = cfg.format === "anthropic"
      ? { "x-api-key": process.env[cfg.apiKeyEnv] || "", "anthropic-version": "2023-06-01" }
      : (cfg.apiKeyEnv && process.env[cfg.apiKeyEnv] ? { authorization: `Bearer ${process.env[cfg.apiKeyEnv]}` } : {});
    let r;
    try { r = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/models", { headers, signal: AbortSignal.timeout(10000) }); }
    catch (e) { throw httpErr(502, `Fournisseur injoignable (${cfg.baseUrl}/models): ${e.message}`); }
    if (!r.ok) throw httpErr(502, `Le fournisseur a refusé la liste des modèles (HTTP ${r.status}) — vérifiez la clé (${cfg.apiKeyEnv || "aucune"}) et l'URL de base. Réponse: ${(await r.text()).slice(0, 300)}`);
    const j = await r.json().catch(() => ({}));
    const list = j.data || j.models || [];
    const models = [...new Set(list.map((m) => typeof m === "string" ? m : (m.id || m.name)).filter(Boolean))];
    return sendJson(res, 200, { provider: rest[1], models });
  }
  if (rest[0] === "skills" && req.method === "GET") return sendJson(res, 200, await listSkills());
  if (rest[0] === "telegram") {
    if (rest[1] === "status" && req.method === "GET")
      return sendJson(res, 200, { enabled: !!telegramCfg().enabled, tokenPresent: !!telegramToken(), bot: tgBotInfo, allowedUserIds: telegramCfg().allowedUserIds || [], chats: Object.keys(telegramCfg().chats || {}).length });
    if (rest[1] === "test" && req.method === "POST") {
      tgBotInfo = await tgApi("getMe", {}, 15000);
      return sendJson(res, 200, { ok: true, bot: tgBotInfo });
    }
  }
  if (rest[0] === "mail") {
    if (rest[1] === "test" && req.method === "POST") return sendJson(res, 200, await callMail({ action: "test", imap: resolveMailCfg("imap") }));
    if (rest[1] === "fetch" && req.method === "POST") return sendJson(res, 200, await mailFetch(body.criteria || {}));
    if (rest[1] === "send" && req.method === "POST") {
      if (!body.to || !body.subject) throw httpErr(400, "to et subject requis");
      return sendJson(res, 200, await callMail({ action: "send", smtp: resolveMailCfg("smtp"), to: body.to, subject: body.subject, body: body.body || "" }));
    }
  }
  if (rest[0] === "files" && req.method === "GET") {
    const agent = S.agents[query.get("agentId")]; if (!agent) throw httpErr(400, "agentId requis");
    const rel = (query.get("path") || "").replace(/^\//, "");
    const base = resolve(agent.workspace); const target = resolve(base, rel);
    if (target !== base && !target.startsWith(base + "/")) throw httpErr(403, "Hors workspace");
    const st = await stat(target).catch(() => null); if (!st) throw httpErr(404, "Introuvable");
    if (st.isDirectory()) return sendJson(res, 200, { dir: rel, entries: (await readdir(target, { withFileTypes: true })).map((e) => ({ name: e.name, isDir: e.isDirectory() })) });
    const content = await readFile(target, "utf8").catch(() => null);
    return sendJson(res, 200, { file: rel, content: content?.slice(0, 100000) ?? null, size: st.size });
  }
  if (rest[0] === "mcp") {
    if (req.method === "GET" && rest.length === 1) return sendJson(res, 200, Object.entries(S.settings.mcpServers).map(([name, cfg]) => ({ name, command: cfg.command, args: cfg.args || [] })));
    if (req.method === "POST" && rest.length === 1) { if (!body.name || !body.command) throw httpErr(400, "name et command requis"); S.settings.mcpServers[body.name] = { command: body.command, args: body.args || [], env: body.env || {} }; store.save(); return sendJson(res, 201, { ok: true }); }
    const cfg = S.settings.mcpServers[rest[1]]; if (!cfg) throw httpErr(404, "Serveur MCP introuvable");
    if (rest[2] === "tools" && req.method === "POST") return sendJson(res, 200, await mcpListTools(cfg));
    if (rest[2] === "call" && req.method === "POST") return sendJson(res, 200, await mcpCallTool(cfg, body.tool, body.arguments));
    if (req.method === "DELETE") { delete S.settings.mcpServers[rest[1]]; store.save(); return sendJson(res, 200, { ok: true }); }
  }
  if (rest[0] === "settings") {
    if (req.method === "GET") return sendJson(res, 200, { ...S.settings, httpProviders: Object.fromEntries(Object.entries(S.settings.httpProviders).map(([k, v]) => [k, { ...v, apiKeyPresent: !!(v.apiKeyEnv && process.env[v.apiKeyEnv]) }])) });
    if (req.method === "PATCH" || req.method === "POST") {
      for (const k of ["maxParallel", "historyLimit", "defaultTimeoutMs", "allowShell"]) if (body[k] !== undefined) S.settings[k] = body[k];
      if (body.mail) { S.settings.mail ??= { imap: {}, smtp: {} }; for (const sec of ["imap", "smtp"]) if (body.mail[sec]) S.settings.mail[sec] = { ...(S.settings.mail[sec] || {}), ...body.mail[sec] }; }
      if (body.telegram) S.settings.telegram = { ...(S.settings.telegram || {}), ...body.telegram, chats: body.telegram.chats ?? S.settings.telegram?.chats ?? {} };
      if (body.httpProviders) for (const [k, v] of Object.entries(body.httpProviders)) {
        if (v === null) delete S.settings.httpProviders[k]; // suppression d'un fournisseur personnalisé
        else S.settings.httpProviders[k] = { ...(S.settings.httpProviders[k] || {}), ...v };
      }
      store.save(); return sendJson(res, 200, S.settings);
    }
  }
  if (rest[0] === "events" && req.method === "GET") { // SSE (token via ?token= accepté ici)
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ type: "hello", version: VERSION })}\n\n`);
    sseClients.add(res); req.on("close", () => sseClients.delete(res)); return;
  }
  throw httpErr(404, `Route inconnue: ${req.method} ${path}`);
}
function agentWs(aid) { return resolve(S.agents[aid]?.workspace || DATA_DIR); }
function pickAgent(b) {
  const o = {};
  for (const k of ["name", "provider", "model", "instructions", "workspace", "reasoningEffort", "providerAccountId", "skills", "color", "emoji", "command", "promptViaStdin", "timeoutMs", "localScripts", "historyLimit", "temperature"]) if (b[k] !== undefined) o[k] = b[k];
  return o;
}
function publicDelivery(d) { return { ...d }; }

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"); const path = url.pathname;
  try {
    if (path === "/health") return sendJson(res, 200, { ok: true, app: "Mybots", version: VERSION, uptimeMs: Date.now() - startedAt, agents: Object.keys(S.agents).length });
    // Webhooks routines: secret propre à la routine, pas le token global.
    if (path.startsWith("/hooks/")) {
      const r = S.routines[path.slice(7)];
      if (!r || r.schedule !== "webhook") throw httpErr(404, "Webhook introuvable");
      const secret = req.headers["x-mybots-secret"] || url.searchParams.get("secret") || "";
      if (!r.webhookSecret || secret.length !== r.webhookSecret.length || !timingSafeEqual(Buffer.from(String(secret)), Buffer.from(r.webhookSecret)))
        throw httpErr(401, "Secret webhook invalide");
      const body = await readBody(req).catch(() => ({}));
      const prompt = [r.prompt, (body.payload || body.text) ? `\nPayload: ${JSON.stringify(body.payload ?? body).slice(0, 4000)}` : ""].join("");
      const fired = await fireRoutine(r, "webhook", prompt);
      return sendJson(res, 202, { accepted: true, ...fired });
    }
    // Connexion locale « un clic »: uniquement depuis cette machine (loopback + Host/Origin locaux).
    // Les sites web tiers ne peuvent pas lire la réponse (aucun en-tête CORS) et le DNS-rebinding
    // est rejeté par le contrôle du Host.
    if (path === "/api/local-session" && req.method === "POST") {
      const ip = req.socket.remoteAddress || "";
      const isLoop = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
      const host = String(req.headers.host || ""); const origin = String(req.headers.origin || "");
      const hostOk = /^127\.0\.0\.1(:\d+)?$/.test(host) || /^localhost(:\d+)?$/.test(host);
      const originOk = !origin || origin === `http://${host}`;
      if (isLoop && hostOk && originOk) return sendJson(res, 200, { token: TOKEN });
      return sendJson(res, 403, { error: "Connexion locale réservée à un navigateur sur cette machine (Host 127.0.0.1/localhost)." });
    }
    const isApi = path.startsWith("/api/") || path.startsWith("/v1/");
    if (isApi) {
      const ip = req.socket.remoteAddress || "";
      if (rateLimited(ip) && !ip.startsWith("127.")) { res.writeHead(429); return res.end("Too Many Requests"); }
      if (!authOk(req)) return sendJson(res, 401, { error: "Token Mybots invalide ou manquant. Header: Authorization: Bearer <token> (voir ~/.config/mybots/connection.json)" });
      return await handleApi(req, res, path, url.searchParams, path.startsWith("/v1/"));
    }
    // Statique SPA
    const rel = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
    const file = join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR) || !existsSync(file) || (await stat(file)).isDirectory()) {
      res.writeHead(200, { "content-type": MIME[".html"] }); return res.end(await readFile(join(PUBLIC_DIR, "index.html"), "utf8"));
    }
    const data = await readFile(file);
    const noCache = ["index.html", "app.js", "style.css"].includes(rel);
    res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream", "cache-control": noCache ? "no-store" : "public, max-age=3600" });
    return res.end(data);
  } catch (e) {
    if (res.headersSent) return;
    const code = e.code || (String(e.message || "").startsWith("cron:") ? 400 : 500);
    return sendJson(res, code, { error: String(e.message || e) });
  }
});
telegramPollLoop().catch((e) => console.error("[telegram] démarrage:", e.message));
server.listen(PORT, HOST, () => {
  console.log(`\n🤖 Mybots ${VERSION} — http://${HOST}:${PORT}`);
  console.log(`   Données : ${DATA_DIR}`);
  console.log(`   Token   : ${join(DATA_DIR, "token")} (CLI: ~/.config/mybots/connection.json)`);
  if (HOST === "0.0.0.0" || HOST === "::") console.log(`   ⚠️  Écoute sur toutes les interfaces: protégez par le token + reverse-proxy TLS (voir docs/TELECOMMANDES.md)`);
  console.log(`   Agents  : ${Object.keys(S.agents).length}`);
});
process.on("SIGINT", async () => { await store.flush(); process.exit(0); });
process.on("SIGTERM", async () => { await store.flush(); process.exit(0); });

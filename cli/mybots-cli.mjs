#!/usr/bin/env node
// Mybots CLI — même esprit que openbot-cli (list/run/status/agent), adapté à Mybots.
// Codes: 0 ok, 1 échec/refus, 2 usage, 3 attend une personne, 4 timeout (travail continue), 5 injoignable.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const USAGE = `Usage:
  mybots-cli list [--json]
  mybots-cli run <agent> <tâche|-> [--wait] [--timeout 30m] [--id <clé>] [--json]
  mybots-cli status <agent> <deliveryId> [--json]
  mybots-cli agent set-account <agent> <accountId|default> [--json]
  mybots-cli agent set-model <agent> <model> [--effort <effort>] [--provider <provider>] [--json]
  mybots-cli agent new-chat <agent> [--json]
  mybots-cli routines [--json]
  mybots-cli doctor [--json]

<agent> = ID ou nom (insensible à la casse). Seuls les agents avec « scripts locaux » sont trouvés.
Connexion: MYBOTS_URL/MYBOTS_TOKEN, sinon ~/.config/mybots/connection.json, sinon <data>/connection.json.`;
const EXIT = { done: 0, failed: 1, usage: 2, needsPerson: 3, timedOut: 4, unreachable: 5 };
const ENDED = new Set(["completed", "failed", "interrupted", "cancelled"]);
class CliError extends Error { constructor(m, c, stale = false) { super(m); this.exitCode = c; this.stale = stale; } }

async function connection() {
  if (process.env.MYBOTS_URL && process.env.MYBOTS_TOKEN) return { url: process.env.MYBOTS_URL.replace(/\/$/, ""), token: process.env.MYBOTS_TOKEN };
  const candidates = [
    process.env.MYBOTS_CONNECTION,
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mybots", "connection.json"),
    join(homedir(), ".local", "share", "mybots", "connection.json"),
    join(process.cwd(), "data", "connection.json"),
  ].filter(Boolean);
  for (const p of candidates) { try { const j = JSON.parse(await readFile(p, "utf8")); if (j.url && j.token) return j; } catch {} }
  throw new CliError("Mybots n'est pas démarré (aucun connection.json trouvé). Lancez: node server/server.mjs", EXIT.unreachable);
}
async function request(target, method, path, body) {
  try { return await requestOnce(target, method, path, body); }
  catch (e) {
    if (!(e instanceof CliError) || !e.stale) throw e;
    const fresh = await connection().catch(() => null);
    if (!fresh || (fresh.url === target.url && fresh.token === target.token)) throw e;
    Object.assign(target, fresh); return requestOnce(target, method, path, body);
  }
}
async function requestOnce(target, method, path, body) {
  let res;
  try {
    res = await fetch(target.url + path, { method, headers: { authorization: `Bearer ${target.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  } catch { throw new CliError(`Mybots ne répond pas à ${target.url}.`, EXIT.unreachable, true); }
  const text = await res.text(); let v = null; try { v = text ? JSON.parse(text) : null; } catch {}
  if (res.ok) return v;
  const reason = v?.error || `HTTP ${res.status}`;
  if (res.status === 401) throw new CliError(reason, EXIT.unreachable, true);
  throw new CliError(reason, res.status === 403 ? EXIT.unreachable : EXIT.failed);
}
async function findAgent(target, ref) {
  const agents = await request(target, "GET", "/v1/agents");
  const byId = agents.find((a) => a.id === ref); if (byId) return byId;
  const wanted = ref.trim().toLocaleLowerCase();
  const named = agents.filter((a) => a.name.trim().toLocaleLowerCase() === wanted);
  if (named.length === 1) return named[0];
  if (named.length > 1) throw new CliError(`${named.length} agents nommés « ${ref} ». Utilisez l'ID.`, EXIT.usage);
  throw new CliError(`Aucun agent « ${ref} » avec scripts locaux. Lancez « mybots-cli list ».`, EXIT.unreachable);
}
function duration(v) { const m = /^(\d+)(s|m|h)?$/.exec(v.trim()); if (!m) throw new CliError(`"${v}" n'est pas une durée (90s, 5m, 2h).`, EXIT.usage); return Number(m[1]) * (m[2] === "h" ? 3600000 : m[2] === "m" ? 60000 : 1000); }
function parse(argv) {
  const valued = new Set(["--timeout", "--id", "--effort", "--provider"]); const known = new Set([...valued, "--json", "--wait", "--help"]);
  const positional = [], flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith("--") || a === "-") { positional.push(a); continue; }
    if (!known.has(a)) throw new CliError(`Option inconnue ${a}.`, EXIT.usage);
    if (!valued.has(a)) { flags.set(a, true); continue; }
    const v = argv[++i]; if (v === undefined) throw new CliError(`${a} exige une valeur.`, EXIT.usage);
    flags.set(a, v);
  }
  return { positional, flags };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function readStdin() { const c = []; for await (const ch of process.stdin) c.push(Buffer.from(ch)); return Buffer.concat(c).toString("utf8"); }
async function waitForDelivery(target, agent, did, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const d = await request(target, "GET", `/v1/agents/${encodeURIComponent(agent.id)}/deliveries/${encodeURIComponent(did)}`);
      if (ENDED.has(d.status)) return { result: d, exitCode: d.status === "completed" ? EXIT.done : EXIT.failed };
    } catch (e) { if (!(e instanceof CliError) || !e.stale || Date.now() >= deadline) throw e; }
    if (Date.now() >= deadline) return { result: { status: "timed-out" }, exitCode: EXIT.timedOut };
    await sleep(1500);
  }
}
function describe(agent, d) {
  if (d.state === "timed-out") return `Délai dépassé pendant que ${agent.name} travaille. La tâche continue.`;
  if (d.status === "completed") return d.answer ?? `${agent.name} a terminé sans réponse.`;
  if (ENDED.has(d.status)) return `${agent.name}: ${d.status}${d.error ? ": " + d.error : ""}${d.answer ? "\n" + d.answer : ""}`;
  return `${agent.name}: ${d.status}.`;
}
async function main(positional, flags) {
  const [cmd, ...rest] = positional;
  if (!cmd || flags.has("--help")) throw new CliError(USAGE, cmd ? EXIT.done : EXIT.usage);
  const timeoutMs = duration(typeof flags.get("--timeout") === "string" ? flags.get("--timeout") : "30m");
  if (cmd === "list") {
    const t = await connection(); const agents = await request(t, "GET", "/v1/agents");
    return { result: { agents }, exitCode: 0, text: agents.map((a) => `${a.id}\t${a.name}\t${a.provider}/${a.model || "-"}`).join("\n") || "(aucun agent)" };
  }
  if (cmd === "doctor") {
    const t = await connection(); const [h, det] = await Promise.all([request(t, "GET", "/health").catch((e) => ({ error: e.message })), request(t, "GET", "/api/providers/detect").catch(() => null)]);
    return { result: { health: h, providers: det }, exitCode: h.ok ? 0 : 5, text: `Mybots ${t.url} — ${h.ok ? "OK v" + h.version : "ERREUR " + h.error}\nBinaries: ${det ? Object.entries(det.binaries).filter(([, v]) => v).map(([k]) => k).join(", ") || "aucun" : "?"}${det?.ollamaHttp ? "\nOllama HTTP: OK" : ""}` };
  }
  if (cmd === "routines") { const t = await connection(); const rs = await request(t, "GET", "/api/routines"); return { result: { routines: rs }, exitCode: 0, text: rs.map((r) => `${r.id}\t${r.name}\t${r.schedule}\t${r.enabled ? "on" : "off"}\tnext=${r.nextRunAt || "-"}`).join("\n") || "(aucune routine)" }; }
  if (cmd === "run") {
    const [ref, task, ...extra] = rest; if (!ref || task === undefined || extra.length) throw new CliError(USAGE, EXIT.usage);
    const text = task === "-" ? await readStdin() : task; if (!text.trim()) throw new CliError("Tâche vide.", EXIT.usage);
    const t = await connection(); const agent = await findAgent(t, ref);
    const receipt = await request(t, "POST", `/v1/agents/${encodeURIComponent(agent.id)}/messages`, { text, clientMessageId: typeof flags.get("--id") === "string" ? flags.get("--id") : `cli-${randomUUID()}` });
    const delivery = receipt.deliveries?.[0]; if (!delivery) throw new CliError("Mybots n'a pas mis la tâche en file.", EXIT.failed);
    if (!flags.has("--wait")) return { result: { agent, messageId: receipt.messageId, deliveryId: delivery.id, status: delivery.status }, exitCode: 0, text: `En file pour ${agent.name}: ${delivery.id} (${delivery.status}).` };
    const w = await waitForDelivery(t, agent, delivery.id, timeoutMs);
    return { result: { agent, deliveryId: delivery.id, ...w.result }, exitCode: w.exitCode, text: describe(agent, w.result) };
  }
  if (cmd === "status") {
    const [ref, did] = rest; if (!ref || !did) throw new CliError(USAGE, EXIT.usage);
    const t = await connection(); const agent = await findAgent(t, ref);
    const d = await request(t, "GET", `/v1/agents/${encodeURIComponent(agent.id)}/deliveries/${encodeURIComponent(did)}`);
    return { result: { agent, ...d }, exitCode: !ENDED.has(d.status) || d.status === "completed" ? 0 : 1, text: describe(agent, d) };
  }
  if (cmd === "agent") {
    const [action, ref, value] = rest; const t = await connection(); const agent = await findAgent(t, ref);
    if (action === "new-chat") { await request(t, "POST", `/v1/agents/${encodeURIComponent(agent.id)}/context/clear`); return { result: { agent, cleared: true }, exitCode: 0, text: `${agent.name}: nouveau chat.` }; }
    if (!ref || !value) throw new CliError(USAGE, EXIT.usage);
    let body;
    if (action === "set-account") body = { providerAccountId: value };
    else if (action === "set-model") body = { model: value, ...(typeof flags.get("--effort") === "string" ? { reasoningEffort: flags.get("--effort") } : {}), ...(typeof flags.get("--provider") === "string" ? { provider: flags.get("--provider") } : {}) };
    else throw new CliError(USAGE, EXIT.usage);
    const updated = await request(t, "POST", `/v1/agents/${encodeURIComponent(agent.id)}/settings`, body);
    return { result: { agent: updated }, exitCode: 0, text: `${updated.name}: ${updated.provider} ${updated.model} (${updated.reasoningEffort || "-"}), compte ${updated.providerAccountId ?? "default"}.` };
  }
  throw new CliError(USAGE, EXIT.usage);
}
let json = false;
try {
  const { positional, flags } = parse(process.argv.slice(2)); json = flags.has("--json");
  const { result, exitCode, text } = await main(positional, flags);
  process.stdout.write(json ? `${JSON.stringify({ ok: exitCode === 0, exitCode, ...result })}\n` : `${text}\n`);
  process.exitCode = exitCode;
} catch (e) {
  const code = e instanceof CliError ? e.exitCode : 1;
  process.stdout.write(json || code === 0 ? `${JSON.stringify({ ok: code === 0, exitCode: code, error: e.message })}\n` : "");
  if (!json && code !== 0) process.stderr.write(`${e.message}\n`);
  process.exitCode = code;
}

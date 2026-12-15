// Test bout-en-bout: démarre Mybots (provider echo, données temporaires), exerce l'API + la CLI.
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
const dataDir = await mkdtemp(join(tmpdir(), "mybots-test-"));
const PORT = 18987;
const srv = spawn("node", [join(ROOT, "server/server.mjs"), "--port", String(PORT), "--data-dir", dataDir], { stdio: ["ignore", "pipe", "pipe"] });
let logs = ""; srv.stdout.on("data", (c) => logs += c); srv.stderr.on("data", (c) => logs += c);
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth() { for (let i = 0; i < 50; i++) { try { const r = await fetch(base + "/health"); if (r.ok) return; } catch {} await sleep(200); } throw new Error("serveur muet\n" + logs); }
let failures = 0;
const check = (name, cond, extra = "") => { console.log(`${cond ? "✅" : "❌"} ${name} ${extra}`); if (!cond) failures++; };
try {
  await waitHealth();
  const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
  check("health", true);
  const noAuth = await fetch(base + "/api/agents"); check("401 sans token", noAuth.status === 401);
  const H = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const api = async (p, o = {}) => { const r = await fetch(base + p, { ...o, headers: H }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${p} ${r.status} ${j.error}`); return j; };

  const agent = await api("/api/agents", { method: "POST", body: JSON.stringify({ name: "Demo", provider: "echo", model: "demo-1", instructions: "Sois concis." }) });
  check("création agent", !!agent.id, agent.id);
  check("agent via /v1 (compat CLI)", Array.isArray(await api("/v1/agents")));

  const receipt = await api(`/api/agents/${agent.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Bonjour Mybots", clientMessageId: "test-1" }) });
  const did = receipt.deliveries[0].id;
  const receipt2 = await api(`/api/agents/${agent.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Bonjour Mybots", clientMessageId: "test-1" }) });
  check("idempotence clientMessageId", receipt2.deliveries[0].id === did);
  let d = null;
  for (let i = 0; i < 40 && d?.status !== "completed"; i++) { d = await api(`/api/agents/${agent.id}/deliveries/${did}`); await sleep(150); }
  check("delivery completed (echo)", d?.status === "completed" && /Bonjour Mybots/.test(d.answer || ""), d?.status);

  const wf = await api("/api/workflows", { method: "POST", body: JSON.stringify({ name: "echo-wf", steps: [{ type: "agent", agentId: agent.id, prompt: "Étape workflow {prev}" }] }) });
  const run = await api(`/api/workflows/${wf.id}/run`, { method: "POST", body: "{}" });
  let wr = null; for (let i = 0; i < 40 && wr?.status !== "completed" && wr?.status !== "failed"; i++) { wr = (await api(`/api/workflows/${wf.id}/runs`))[0]; await sleep(150); }
  check("workflow agent completed", wr?.status === "completed", wr?.status || run.status);

  const rt = await api("/api/routines", { method: "POST", body: JSON.stringify({ name: "hook-test", agentId: agent.id, prompt: "Via webhook", schedule: "webhook" }) });
  check("routine webhook créée + secret", !!rt.webhookSecret && !!rt.webhookUrl);
  const bad = await fetch(base + rt.webhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  check("webhook sans secret = 401", bad.status === 401);
  const good = await fetch(base + rt.webhookUrl, { method: "POST", headers: { "content-type": "application/json", "x-mybots-secret": rt.webhookSecret }, body: JSON.stringify({ text: "ping" }) });
  check("webhook avec secret = 202", good.status === 202);

  const cli = spawn("node", [join(ROOT, "cli/mybots-cli.mjs"), "list"], { env: { ...process.env, MYBOTS_URL: base, MYBOTS_TOKEN: token }, encoding: "utf8" });
  const cliOut = await new Promise((res) => { let o = ""; cli.stdout.on("data", (c) => o += c); cli.stderr.on("data", (c) => o += c); cli.on("close", () => res(o)); });
  check("CLI list", cliOut.includes("Demo"), cliOut.trim().slice(0, 80));

  const det = await api("/api/providers/detect");
  check("détection providers", det && det.binaries && typeof det.binaries === "object");
  const chan = await api("/api/channels", { method: "POST", body: JSON.stringify({ name: "TestChan", topic: "sujet test", memberIds: [agent.id] }) });
  const doc = await api(`/api/channels/${chan.id}/documents`, { method: "POST", body: JSON.stringify({ name: "notes.txt", content: "Le ciel est bleu. Retenir ce fait." }) });
  check("canal + document ajoutés", !!doc.id && chan.memberIds.includes(agent.id));
  const chanUpd = await api(`/api/channels/${chan.id}`, { method: "PATCH", body: JSON.stringify({ topic: "sujet modifié" }) });
  check("canal modifié (PATCH)", chanUpd.topic === "sujet modifié");
  const task = await api(`/api/channels/${chan.id}/tasks`, { method: "POST", body: JSON.stringify({ title: "Saluer", prompt: "Dis bonjour", agentId: agent.id }) });
  const runRes = await api(`/api/channels/${chan.id}/tasks/${task.id}/run`, { method: "POST", body: "{}" });
  const taskDid = runRes.deliveries[0].id;
  let chanDone = null;
  for (let i = 0; i < 40; i++) { chanDone = (await api("/api/channels")).find((c) => c.id === chan.id)?.tasks?.find((t) => t.id === task.id); if (chanDone?.status === "done") break; await sleep(200); }
  check("tâche de canal exécutée -> done", chanDone?.status === "done", chanDone?.status);
  const agent2 = await api("/api/agents", { method: "POST", body: JSON.stringify({ name: "Demo2", provider: "echo", model: "demo-1" }) });
  await api(`/api/channels/${chan.id}`, { method: "PATCH", body: JSON.stringify({ memberIds: [agent.id, agent2.id] }) });
  const bcast = await api(`/api/channels/${chan.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Bonjour canal unique" }) });
  for (const bd of bcast.deliveries) { let st = null; for (let i = 0; i < 40 && st !== "completed"; i++) { st = (await api(`/api/agents/${bd.agentId}/deliveries/${bd.id}`)).status; if (st !== "completed") await sleep(150); } }
  const chanHist = await api(`/api/channels/${chan.id}/history`);
  check("diffusion canal: message utilisateur non dupliqué", chanHist.filter((m) => m.role === "user" && m.text === "Bonjour canal unique").length === 1);
  const slow = await api("/api/agents", { method: "POST", body: JSON.stringify({ name: "Slow", provider: "shell", command: ["sh", "-lc", "sleep 30; echo lent"], promptViaStdin: true }) });
  const chan2 = await api("/api/channels", { method: "POST", body: JSON.stringify({ name: "ChanCancel", memberIds: [slow.id, agent.id] }) });
  const slowRun = await api(`/api/channels/${chan2.id}/messages`, { method: "POST", body: JSON.stringify({ text: "tâche lente" }) });
  await sleep(600);
  const cancelRes = await api(`/api/channels/${chan2.id}/cancel`, { method: "POST", body: "{}" });
  let slowStatus = null;
  for (let i = 0; i < 40 && slowStatus !== "cancelled"; i++) { slowStatus = (await api(`/api/agents/${slow.id}/deliveries/${slowRun.deliveries[0].id}`)).status; if (slowStatus !== "cancelled") await sleep(200); }
  check("bouton Arrêter canal: livraison annulée", cancelRes.cancelled.includes(slowRun.deliveries[0].id) && slowStatus === "cancelled", slowStatus);
  await api(`/api/channels/${chan2.id}`, { method: "DELETE" });
  await api(`/api/agents/${slow.id}`, { method: "DELETE" });
  await api(`/api/agents/${agent2.id}`, { method: "DELETE" });
  const agent3 = await api("/api/agents", { method: "POST", body: JSON.stringify({ name: "Demo3", provider: "echo", model: "demo-1" }) });
  const agent2b = await api("/api/agents", { method: "POST", body: JSON.stringify({ name: "Demo2b", provider: "echo", model: "demo-1" }) });
  await api(`/api/channels/${chan.id}`, { method: "PATCH", body: JSON.stringify({ memberIds: [agent.id, agent2b.id, agent3.id], sequenceSteps: [
    { agentId: agent.id, instruction: "Exécute la tâche : {input}" },
    { agentId: agent2b.id, instruction: "Vérifie et valide : {prev}" },
    { agentId: agent3.id, instruction: "Contrôle et notifie la fin : {prev}" },
  ] }) });
  await api(`/api/channels/${chan.id}/sequence/run`, { method: "POST", body: JSON.stringify({ input: "préparer un café" }) });
  let seqRun = null;
  for (let i = 0; i < 60; i++) { seqRun = (await api(`/api/channels/${chan.id}/sequence/runs`))[0]; if (seqRun && seqRun.status !== "running") break; await sleep(300); }
  const seqHist = await api(`/api/channels/${chan.id}/history`);
  check("séquence canal 3 agents: completed + notification fin", seqRun?.status === "completed" && seqRun.steps.length === 3 && seqRun.steps.every((s) => s.status === "completed") && seqHist.some((m) => m.role === "system" && String(m.text).includes("Séquence terminée")), JSON.stringify({ status: seqRun?.status, steps: seqRun?.steps?.map((s) => s.status), sys: seqHist.filter((m) => m.role === "system").map((m) => m.text) }));
  await api(`/api/agents/${agent3.id}`, { method: "DELETE" });
  await api(`/api/agents/${agent2b.id}`, { method: "DELETE" });
  await api(`/api/channels/${chan.id}/documents/${doc.id}`, { method: "DELETE" });
  await api(`/api/channels/${chan.id}/tasks/${task.id}`, { method: "DELETE" });
  await api(`/api/channels/${chan.id}`, { method: "DELETE" });
  const presets = await api("/api/presets");
  check("exemples pré-établis (routines+workflows)", presets.routines.length >= 4 && presets.workflows.length >= 4, `${presets.routines.length} routines, ${presets.workflows.length} workflows`);
  const models = await api("/api/models");
  check("modèles machine (structure + recommandations)", !!models.machine && "recommendations" in models && !!models.ollama && Array.isArray(models.ollama.models));
  await api("/api/settings", { method: "PATCH", body: JSON.stringify({ httpProviders: { testprov: { label: "TestProv", baseUrl: "https://api.example.test/v1", apiKeyEnv: "TESTPROV_API_KEY", format: "openai" } } }) });
  const st1 = await api("/api/settings");
  check("ajout fournisseur HTTP personnalisé", !!st1.httpProviders.testprov && st1.httpProviders.testprov.baseUrl.includes("example.test"));
  await api("/api/settings", { method: "PATCH", body: JSON.stringify({ httpProviders: { testprov: null } }) });
  const st2 = await api("/api/settings");
  check("suppression fournisseur personnalisé", !st2.httpProviders.testprov);
  await api("/api/settings", { method: "PATCH", body: JSON.stringify({ mail: { imap: { host: "127.0.0.1", port: 29993, secure: true, user: "test@example.invalid", passwordEnv: "IMAP_PASSWORD" } } }) });
  const stMail = await api("/api/settings");
  check("config messagerie enregistrée (sans mot de passe)", stMail.mail.imap.host === "127.0.0.1" && !("password" in stMail.mail.imap));
  const mailTest = await fetch(base + "/api/mail/test", { method: "POST", headers: H, body: "{}" });
  check("test IMAP injoignable = erreur propre (502)", mailTest.status === 502, String(mailTest.status));
  const rtMail = await api("/api/routines", { method: "POST", body: JSON.stringify({ name: "mail-test", agentId: agent.id, prompt: "Résume {mail}", schedule: "cron", cron: "0 8 * * *", mailSearch: { folder: "INBOX", unread: true, sinceDays: 1, maxMessages: 5 }, mailSendTo: "vous@example.com" }) });
  check("routine messagerie stockée", rtMail.mailSearch?.folder === "INBOX" && rtMail.mailSendTo === "vous@example.com");
  const cronBad = await fetch(base + "/api/routines", { method: "POST", headers: H, body: JSON.stringify({ name: "x", agentId: agent.id, prompt: "x", schedule: "cron", cron: "nimporte quoi" }) });
  check("cron invalide = 400", cronBad.status === 400);
} catch (e) { console.error("💥", e.message); failures++; }
finally { srv.kill("SIGTERM"); await sleep(300); srv.kill("SIGKILL"); }
console.log(failures ? `\n❌ ${failures} échec(s)` : "\n🎉 Tous les tests passent");
process.exit(failures ? 1 : 0);

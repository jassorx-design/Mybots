// Adaptateurs providers: echo (démo/test), CLI locales (codex/claude/grok/hermes/opencode/ollama),
// HTTP compatibles OpenAI/Anthropic (streaming SSE). Zéro dépendance.
import { spawn } from "node:child_process";

export const CLI_PRESETS = {
  // command: tableau; jetons {prompt} {model} {effort} {workspace} substitués. Si promptViaStdin,
  // le prompt complet (instructions + historique + tâche) est écrit sur stdin.
  codex:    { label: "Codex CLI",      command: ["codex", "exec", "--skip-git-repo-check", "{prompt}"], needsModel: false },
  claude:   { label: "Claude Code CLI", command: ["claude", "-p"], promptViaStdin: true },
  grok:     { label: "Grok CLI",        command: ["grok", "--prompt", "{prompt}"] },
  hermes:   { label: "Hermes Agent",    command: ["hermes", "chat", "-q", "{prompt}"] },
  opencode: { label: "OpenCode",        command: ["opencode", "run", "{prompt}"] },
  ollama:   { label: "Ollama CLI",      command: ["ollama", "run", "{model}", "{prompt}"], defaultModel: "llama3.1" },
  shell:    { label: "Shell (echo.command)", command: ["sh", "-lc", "cat"], promptViaStdin: true },
};

function substitute(argv, vars) {
  return argv.map((a) => String(a).replaceAll("{prompt}", vars.prompt ?? "")
    .replaceAll("{model}", vars.model ?? "").replaceAll("{effort}", vars.effort ?? "")
    .replaceAll("{workspace}", vars.workspace ?? ""));
}

export async function runCli({ agent, fullPrompt, taskPrompt, workspace, timeoutMs, signal, onChunk }) {
  const preset = CLI_PRESETS[agent.provider] || {};
  let argv = agent.command?.length ? agent.command : [...(preset.command || ["sh", "-lc", "cat"])];
  const viaStdin = agent.promptViaStdin ?? preset.promptViaStdin ?? false;
  argv = substitute(argv, { prompt: taskPrompt, model: agent.model || preset.defaultModel || "", effort: agent.reasoningEffort || "", workspace });
  if (agent.model && agent.provider === "claude" && !argv.includes("--model")) argv.push("--model", agent.model);
  if (agent.model && agent.provider === "codex" && !argv.includes("-m") && !argv.includes("--model")) argv.push("-m", agent.model);
  const [bin, ...args] = argv;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: workspace, env: process.env, signal });
    let out = "", errTail = "", done = false;
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    child.on("error", (e) => finish(reject, new Error(`Impossible de lancer « ${bin} » (${argv.join(" ")}) : ${e.message}. Le CLI est-il installé et authentifié ?`)));
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { out += c; onChunk?.(c); if (out.length > 2_000_000) out = out.slice(-2_000_000); });
    child.stderr.on("data", (c) => { errTail = (errTail + c).slice(-4000); });
    child.on("close", (code, sig) => {
      if (signal?.aborted) return finish(reject, new Error("Annulé par l'utilisateur."));
      if (sig === "SIGKILL") return finish(reject, new Error(`Délai dépassé (${Math.round(timeoutMs / 1000)}s).`));
      if (code !== 0) return finish(reject, new Error(`« ${bin} » a quitté avec le code ${code}.\n${errTail.trim()}`));
      finish(resolve, out.trim() || "(aucune sortie)");
    });
    if (viaStdin) { child.stdin.end(fullPrompt); }
    else child.stdin.end();
  });
}

async function runOpenAI({ cfg, agent, messages, timeoutMs, signal, onChunk }) {
  const res = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
    method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    headers: { "content-type": "application/json", ...(cfg.apiKeyEnv && process.env[cfg.apiKeyEnv] ? { authorization: `Bearer ${process.env[cfg.apiKeyEnv]}` } : {}) },
    body: JSON.stringify({ model: agent.model, messages, stream: true }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} de ${cfg.baseUrl}: ${(await res.text()).slice(0, 500)}`);
  let text = "";
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim(); if (data === "[DONE]") continue;
      try { const c = JSON.parse(data).choices?.[0]?.delta?.content; if (c) { text += c; onChunk?.(c); } } catch {}
    }
  }
  return text.trim() || "(réponse vide)";
}

async function runAnthropic({ cfg, agent, messages, timeoutMs, signal, onChunk }) {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const msgs = messages.filter((m) => m.role !== "system");
  const res = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/messages", {
    method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    headers: { "content-type": "application/json", "x-api-key": process.env[cfg.apiKeyEnv || "ANTHROPIC_API_KEY"] || "", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: agent.model, max_tokens: 8192, system, messages: msgs, stream: true }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.ok ? 200 : res.status} Anthropic: ${(await res.text()).slice(0, 400)}`);
  let text = "";
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      try { const ev = JSON.parse(line.slice(5)); const c = ev.delta?.text; if (c) { text += c; onChunk?.(c); } } catch {}
    }
  }
  return text.trim() || "(réponse vide)";
}

// Ollama natif (/api/chat) : think:false coupe proprement la réflexion des modèles
// reasoning (Qwen3, LFM3…) — via l'API OpenAI-compatible, elle fuit en <think> dans le contenu.
async function runOllamaNativeOnce({ cfg, agent, messages, timeoutMs, signal, onChunk }) {
  const base = cfg.baseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
  const res = await fetch(base + "/api/chat", {
    method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    headers: { "content-type": "application/json", ...(cfg.apiKeyEnv && process.env[cfg.apiKeyEnv] ? { authorization: `Bearer ${process.env[cfg.apiKeyEnv]}` } : {}) },
    // keep_alive: 0 => Ollama décharge le modèle dès la réponse finie: un seul modèle à la fois, rien en arrière-plan.
    body: JSON.stringify({ model: agent.model, messages, stream: true, think: false, keep_alive: 0, ...(agent.temperature !== undefined ? { options: { temperature: agent.temperature } } : {}) }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} d'Ollama (${base}/api/chat): ${(await res.text()).slice(0, 400)}`);
  let text = "";
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
      try { const c = JSON.parse(line).message?.content; if (c) { text += c; onChunk?.(c); } } catch {}
    }
  }
  return text.trim() || "(réponse vide)";
}

// Un seul modèle Ollama à la fois via Mybots : les générations locales sont sérialisées
// (même si maxParallel > 1), et keep_alive:0 décharge le modèle dès la fin de la réponse.
let ollamaChain = Promise.resolve();
function runOllamaNative(args) {
  const run = ollamaChain.then(() => runOllamaNativeOnce(args));
  ollamaChain = run.catch(() => {});
  return run;
}

export async function runProvider({ agent, settings, fullPrompt, taskPrompt, messages, workspace, timeoutMs, signal, onChunk }) {
  if (agent.provider === "echo") {
    const txt = `[Mybots · démo echo]\nAgent : ${agent.name} (${agent.provider}/${agent.model || "—"})\nWorkspace : ${workspace}\n\nTâche reçue :\n${taskPrompt}`;
    onChunk?.(txt); return txt;
  }
  // Commande personnalisée explicite = CLI prioritaire. Sinon "ollama" passe par l'HTTP natif
  // (le preset CLI ollama ne sert que si aucun provider HTTP ollama n'est configuré).
  if (agent.command?.length)
    return runCli({ agent, fullPrompt, taskPrompt, workspace, timeoutMs, signal, onChunk });
  const cfg = settings.httpProviders?.[agent.provider];
  if (!cfg && CLI_PRESETS[agent.provider])
    return runCli({ agent, fullPrompt, taskPrompt, workspace, timeoutMs, signal, onChunk });
  if (!cfg) throw new Error(`Provider inconnu : ${agent.provider}. Choisissez un preset CLI ou un provider HTTP configuré.`);
  if (!agent.model) throw new Error(`Aucun modèle défini pour l'agent ${agent.name}.`);
  if (cfg.apiKeyEnv && !process.env[cfg.apiKeyEnv]) throw new Error(`Clé absente : la variable d'environnement ${cfg.apiKeyEnv} n'est pas définie sur le serveur.`);
  if (cfg.format === "anthropic") return runAnthropic({ cfg, agent, messages, timeoutMs, signal, onChunk });
  if (agent.provider === "ollama" || /:11434(\/|$)/.test(cfg.baseUrl || "")) return runOllamaNative({ cfg, agent, messages, timeoutMs, signal, onChunk });
  return runOpenAI({ cfg, agent, messages, timeoutMs, signal, onChunk });
}

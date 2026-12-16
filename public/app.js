// Mybots — UI vanilla (zéro framework, zéro CDN: rapide et hors-ligne).
const $ = (s) => document.querySelector(s);
// --- Thème clair/sombre : préférence stockée (system|light|dark), appliquée avant rendu par le script inline de index.html ---
const THEME_KEY = "mybots_theme";
function themePref() { try { return localStorage.getItem(THEME_KEY) || "system"; } catch { return "system"; } }
function resolveTheme(pref) { return pref === "system" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : pref; }
function applyTheme(pref = themePref()) {
  const resolved = resolveTheme(pref), root = document.documentElement;
  root.dataset.theme = resolved; root.dataset.themePref = pref;
  const btn = $("#themeToggle"); if (btn) { btn.textContent = resolved === "light" ? "🌙" : "☀️"; btn.title = `Thème ${resolved === "light" ? "clair" : "sombre"} — cliquer pour basculer`; }
  const sel = $("#themeSelect"); if (sel) sel.value = pref;
  const meta = $("#metaThemeColor"); if (meta) meta.content = resolved === "light" ? "#f4f5fb" : "#0d1017";
}
function setTheme(pref) { try { localStorage.setItem(THEME_KEY, pref); } catch {} applyTheme(pref); }
$("#themeToggle")?.addEventListener("click", () => setTheme(resolveTheme() === "light" ? "dark" : "light"));
$("#themeSelect")?.addEventListener("change", (e) => setTheme(e.target.value));
matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", () => { if (themePref() === "system") applyTheme("system"); });
applyTheme();
function setResult(el, msg, ok = true) { if (!el) return; el.textContent = msg; el.className = "result " + (msg ? (ok ? "ok" : "err") : ""); }
function busy(btn, on, label) { if (!btn) return; if (on) { btn.dataset.label = btn.textContent; btn.disabled = true; if (label) btn.textContent = label; } else { btn.disabled = false; if (btn.dataset.label) btn.textContent = btn.dataset.label; } }
const fmtDT = (v) => v ? new Date(v).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";

let token = localStorage.getItem("mybots_token") || "";
let agents = [], channels = [], selected = null; // {kind:'agent'|'channel', id}
let currentStream = null;
let editingAgentId = null, localModelsData = null;

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
function showLogin(err = "") { $("#login").classList.remove("hidden"); $("#app").classList.add("hidden"); $("#loginErr").textContent = err; }
// Tolérant au collage: espaces, guillemets, préfixe « Bearer », ou ligne entière de connection.json.
function sanitizeToken(raw) {
  const m = String(raw || "").match(/[A-Za-z0-9_-]{32,}/);
  return m ? m[0] : String(raw || "").trim();
}
async function tryLocalSession(silent = false) {
  try {
    const r = await fetch("/api/local-session", { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.token) throw new Error(j.error || "refusé");
    token = sanitizeToken(j.token); await enter(); return true;
  } catch (e) {
    if (!silent) $("#loginErr").textContent = "Connexion locale refusée : " + e.message + " — collez le token (cat ~/.local/share/mybots/token).";
    return false;
  }
}
async function enter() {
  try {
    const h = await (await fetch("/health")).json(); if (!h.ok) throw new Error("serveur KO");
    await api("/api/agents"); // vérifie le token
  } catch (e) {
    localStorage.removeItem("mybots_token");
    showLogin("Token refusé par le serveur. Sur cette machine, cliquez « connexion locale » ; sinon copiez exactement la seule ligne de : cat ~/.local/share/mybots/token (" + e.message + ")");
    return;
  }
  localStorage.setItem("mybots_token", token);
  $("#login").classList.add("hidden"); $("#app").classList.remove("hidden");
  connectSSE(); await refreshAll(); await loadSettingsPanel();
}
function connectSSE() {
  currentStream?.close();
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  currentStream = es;
  es.onopen = () => ($("#connDot").style.color = "#37d67a");
  es.onerror = () => { $("#connDot").style.color = "#e0a100"; };
  es.onmessage = (ev) => {
    try {
      const m = JSON.parse(ev.data);
      if (m.type === "chunk" && selected?.kind === "agent" && m.agentId === selected.id) appendStream(m.text);
      if (m.type === "delivery") { refreshDeliveries(); if (m.delivery.status === "completed" || m.delivery.status === "failed") { reloadHistory(); renderChannelPanel(); } }
      if (m.type === "channel") { channels = channels.map((x) => x.id === m.channel.id ? m.channel : x); renderChannelPanel(); }
      if (m.type === "channelDeleted") { if (selected?.id === m.channelId) { selected = null; $("#channelPanel")?.classList.add("hidden"); } refreshAll().catch(() => {}); }
      if (m.type === "channelRun" && selected?.kind === "channel") {
        const el = $("#channelRunStatus");
        if (el) el.textContent = `🔗 Séquence ${m.run.status} — ${m.run.steps.length} étape(s)${m.run.error ? " : " + m.run.error : ""}`;
        if (["completed", "failed", "cancelled"].includes(m.run.status)) reloadHistory();
      }
      if (m.type === "workflowRun") showWorkflowRun(m.run);
    } catch {}
  };
}
let streamBuf = "", streamEl = null, streamTextEl = null, streamQueued = false;
function appendStream(text) {
  // NG : un seul rendu par frame (requestAnimationFrame) au lieu d'un recalcul
  // de layout à chaque chunk reçu — important sur les petites machines.
  streamBuf += text;
  if (streamQueued) return;
  streamQueued = true;
  requestAnimationFrame(() => {
    streamQueued = false;
    if (!streamEl) {
      streamEl = document.createElement("div"); streamEl.className = "msg assistant";
      const ag = agents.find((x) => x.id === selected?.id);
      if (ag) streamEl.appendChild(makeAvatar(ag));
      streamTextEl = document.createElement("span"); streamEl.appendChild(streamTextEl);
      $("#messages").appendChild(streamEl);
    }
    (streamTextEl || streamEl).textContent = streamBuf; $("#messages").scrollTop = 1e9;
  });
}
function resetStream() { streamBuf = ""; streamEl = null; streamTextEl = null; }

function showWorkflowRun(run) {
  const box = $("#workflowRunBox"), pre = $("#workflowRuns"); if (!box || !pre) return;
  box.classList.remove("hidden");
  const head = `${run.workflowId || ""} — ${run.status}${run.error ? "\n⚠️ " + run.error : ""}`;
  const lines = (run.steps || []).map((st, i) => `${i + 1}. ${st.type}${st.status ? " · " + st.status : ""}${st.output ? "\n" + String(st.output).slice(0, 500) : ""}`);
  pre.textContent = [head, ...lines].join("\n").slice(0, 4000);
}
function schedLabel(r) {
  return { cron: "Cron" + (r.cron ? " " + r.cron : ""), interval: r.intervalMs ? "Toutes les " + Math.round(r.intervalMs / 60000) + " min" : "Intervalle", once: "Une fois" + (r.runAt ? " le " + fmtDT(r.runAt) : ""), webhook: "Webhook" }[r.schedule] || r.schedule || "";
}
function emptyStateLi(text) { const li = document.createElement("li"); li.className = "emptyState"; li.textContent = text; return li; }
function iconBtn(label, title, fn) { const b = document.createElement("button"); b.type = "button"; b.className = "iconBtn"; b.textContent = label; b.title = title; b.setAttribute("aria-label", title); b.onclick = fn; return b; }

async function refreshAll() {
  agents = await api("/api/agents");
  channels = await api("/api/channels").catch(() => []);
  const ul = $("#agentList"); ul.innerHTML = "";
  if (!agents.length) ul.appendChild(emptyStateLi("Aucun agent — cliquez ＋ pour en créer un."));
  for (const a of agents) {
    const li = document.createElement("li");
    li.className = "clickable" + (selected?.id === a.id && selected.kind === "agent" ? " active" : "");
    li.dataset.id = a.id;
    const txt = document.createElement("span"); txt.className = "itemText";
    const nm = document.createElement("span"); nm.className = "itemName"; nm.textContent = a.name; nm.title = a.name;
    const meta = document.createElement("span"); meta.className = "itemMeta"; meta.textContent = `${a.provider}/${a.model || "—"}`; meta.title = meta.textContent;
    txt.append(nm, meta);
    const delA = iconBtn("🗑", `Supprimer l'agent « ${a.name} »`, async (e) => {
      e.stopPropagation();
      if (!confirm(`Supprimer définitivement l’agent « ${a.name} » ?\nSes routines liées ne pourront plus être exécutées.`)) return;
      await api(`/api/agents/${a.id}`, { method: "DELETE" });
      if (selected?.id === a.id) { selected = null; $("#chatTitle").textContent = "Choisissez un agent"; $("#chatSub").textContent = ""; $("#messages").innerHTML = ""; $("#editAgentBtn")?.classList.add("hidden"); }
      refreshAll();
    });
    li.append(makeAvatar(a), txt, delA);
    li.onclick = () => selectAgent(a); ul.appendChild(li);
  }
  const cl = $("#channelList"); cl.innerHTML = "";
  for (const c of channels) {
    const li = document.createElement("li");
    li.className = "clickable" + (selected?.id === c.id && selected.kind === "channel" ? " active" : "");
    li.dataset.id = c.id;
    const txt = document.createElement("span"); txt.className = "itemText";
    const nm = document.createElement("span"); nm.className = "itemName"; nm.textContent = `💬 ${c.name}`; nm.title = c.name;
    const meta = document.createElement("span"); meta.className = "itemMeta";
    meta.textContent = `${c.memberIds.length} agent(s)${c.documents?.length ? ` · 📎 ${c.documents.length}` : ""}${c.tasks?.length ? ` · ☑ ${c.tasks.length}` : ""}`; meta.title = meta.textContent;
    txt.append(nm, meta);
    const eb = iconBtn("✏️", `Modifier le canal « ${c.name} »`, (e) => { e.stopPropagation(); openChannelDialog(c); });
    const delC = iconBtn("🗑", `Supprimer ce canal (avec ses documents et tâches)`, async (e) => {
      e.stopPropagation();
      if (!confirm(`Supprimer définitivement le canal « ${c.name} » ?\nSes documents et tâches seront supprimés.`)) return;
      await api(`/api/channels/${c.id}`, { method: "DELETE" });
      if (selected?.id === c.id) { selected = null; $("#chatTitle").textContent = "Choisissez un agent"; $("#chatSub").textContent = ""; $("#messages").innerHTML = ""; $("#channelPanel")?.classList.add("hidden"); }
      refreshAll();
    });
    li.append(txt, eb, delC);
    li.onclick = () => selectChannel(c); cl.appendChild(li);
  }
  $("#routineList").innerHTML = "";
  let routines = [];
  try { routines = await api("/api/routines"); } catch (e) { $("#routineList").appendChild(emptyStateLi("⚠️ Routines illisibles : " + e.message)); }
  if (!routines.length && !$("#routineList").children.length) $("#routineList").appendChild(emptyStateLi("Aucune routine — cliquez ＋ ou partez d’un exemple ci-dessous."));
  for (const r of routines) {
    const li = document.createElement("li");
    const txt = document.createElement("span"); txt.className = "grow";
    const name = document.createElement("b"); name.textContent = r.name; txt.appendChild(name);
    const agentName = agents.find((a) => a.id === r.agentId)?.name || r.agentId;
    const last = r.lastRuns?.[0];
    const parts = [schedLabel(r), "→ " + agentName, r.nextRunAt && r.enabled !== false ? "prochain : " + fmtDT(r.nextRunAt) : null, r.mailSearch ? "📧 messagerie" : null, r.schedule === "webhook" ? "POST " + (r.webhookUrl || "") : null, last ? "dernier : " + last.status + " (" + fmtDT(last.ts) + ")" : null].filter(Boolean);
    const sub = document.createElement("span"); sub.className = "sub"; sub.textContent = parts.join(" · "); txt.appendChild(sub);
    if (last) li.title = `${last.status} — ${fmtDT(last.ts)}${last.error ? " — " + last.error : ""}`;
    const badge = document.createElement("span"); badge.className = "badge " + (r.enabled === false ? "off" : last?.status?.startsWith("failed") ? "failed" : "on"); badge.textContent = r.enabled === false ? "désactivée" : last?.status?.startsWith("failed") ? "échec" : "active"; txt.appendChild(document.createTextNode(" ")); txt.appendChild(badge);
    const runBtn = iconBtn("▶", `Lancer « ${r.name} » maintenant`, async (e) => { e.stopPropagation(); busy(runBtn, true, "…"); try { const rec = await api(`/api/routines/${r.id}/run`, { method: "POST", body: "{}" }); alert(`Routine « ${r.name} » : ${rec.status}`); refreshAll(); } catch (err) { alert(err.message); busy(runBtn, false); } });
    const togBtn = iconBtn(r.enabled === false ? "🔛" : "⏸", r.enabled === false ? "Réactiver" : "Désactiver (la routine ne se déclenchera plus)", async (e) => { e.stopPropagation(); busy(togBtn, true, "…"); try { await api(`/api/routines/${r.id}`, { method: "PATCH", body: JSON.stringify({ enabled: r.enabled === false }) }); refreshAll(); } catch (err) { alert(err.message); busy(togBtn, false); } });
    const editBtn = iconBtn("✏️", `Modifier « ${r.name} »`, (e) => { e.stopPropagation(); openRoutineEditor(r); });
    const delBtn = iconBtn("🗑", `Supprimer « ${r.name} »`, async (e) => { e.stopPropagation(); if (confirm(`Supprimer la routine « ${r.name} » ?`)) { busy(delBtn, true, "…"); try { await api(`/api/routines/${r.id}`, { method: "DELETE" }); refreshAll(); } catch (err) { alert(err.message); busy(delBtn, false); } } });
    li.append(txt, runBtn, togBtn, editBtn, delBtn); $("#routineList").appendChild(li);
  }
  $("#workflowList").innerHTML = "";
  let workflows = [];
  try { workflows = await api("/api/workflows"); } catch (e) { $("#workflowList").appendChild(emptyStateLi("⚠️ Workflows illisibles : " + e.message)); }
  if (!workflows.length && !$("#workflowList").children.length) $("#workflowList").appendChild(emptyStateLi("Aucun workflow — cliquez ＋ ou partez d’un exemple ci-dessous."));
  for (const w of workflows) {
    const steps = Array.isArray(w.steps) ? w.steps : [];
    const li = document.createElement("li");
    const txt = document.createElement("span"); txt.className = "grow";
    const name = document.createElement("b"); name.textContent = w.name; txt.appendChild(name);
    const chain = document.createElement("span"); chain.className = "sub stepsChain"; chain.textContent = steps.length ? `${steps.length} étapes : ${steps.map((st) => st.type || "?").join(" → ")}` : "aucune étape"; txt.appendChild(chain);
    const runBtn = iconBtn("▶", `Lancer « ${w.name} »`, async (e) => {
      e.stopPropagation();
      const input = prompt(`Entrée initiale pour « ${w.name} » ({input} / {prev} de la 1re étape) — vide accepté :`, "");
      if (input === null) return;
      busy(runBtn, true, "…");
      try { const run = await api(`/api/workflows/${w.id}/run`, { method: "POST", body: JSON.stringify({ input }) }); showWorkflowRun(run); }
      catch (err) { alert(err.message); } finally { busy(runBtn, false); }
    });
    const editBtn = iconBtn("✏️", `Modifier « ${w.name} »`, (e) => { e.stopPropagation(); openWorkflowEditor(w); });
    const delBtn = iconBtn("🗑", `Supprimer « ${w.name} »`, async (e) => { e.stopPropagation(); if (confirm(`Supprimer le workflow « ${w.name} » ?`)) { busy(delBtn, true, "…"); try { await api(`/api/workflows/${w.id}`, { method: "DELETE" }); refreshAll(); } catch (err) { alert(err.message); busy(delBtn, false); } } });
    li.append(txt, runBtn, editBtn, delBtn); $("#workflowList").appendChild(li);
  }
  await renderPresets().catch(() => {});
  await refreshDeliveries();
  if (!selected && agents[0]) selectAgent(agents[0]);
}
async function refreshDeliveries() {
  const ds = await api("/api/deliveries").catch(() => []);
  const ul = $("#deliveryList"); if (!ul) return; ul.innerHTML = "";
  for (const d of ds.slice(0, 12)) {
    const a = agents.find((x) => x.id === d.agentId);
    const li = document.createElement("li"); li.textContent = `${d.status} · ${a?.name || d.agentId}`;
    ul.appendChild(li);
  }
  const running = ds.find((d) => d.status === "running" && (!selected || (selected.kind === "agent" ? d.agentId === selected.id : d.channelId === selected.id)));
  $("#cancelBtn")?.classList.toggle("hidden", !running);
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
// NG : avatars bots 3D animés (SVG inline teintés par la couleur de l'agent via --c).
// SVG statiques + animations CSS sur le conteneur : coût quasi nul, aucun WebGL.
const BOT_AVATARS = {
  orbi: { label: "Orbi — sphère orbitale", anim: "anim-float", svg: `<svg viewBox="0 0 64 64"><ellipse cx="32" cy="57" rx="14" ry="3" fill="#000" opacity=".18"/><line x1="32" y1="12" x2="32" y2="17" stroke="var(--c)" stroke-width="3"/><circle cx="32" cy="9" r="3.5" fill="#2dd4bf"/><ellipse cx="32" cy="34" rx="27" ry="8" fill="none" stroke="var(--c)" stroke-width="3" opacity=".75" transform="rotate(-16 32 34)"/><circle cx="55" cy="26" r="3" fill="#2dd4bf"/><circle cx="32" cy="32" r="19" fill="var(--c)"/><ellipse cx="25" cy="24" rx="6" ry="4" fill="#fff" opacity=".4" transform="rotate(-20 25 24)"/><circle class="eye" cx="25" cy="31" r="3.2" fill="#fff"/><circle class="eye" cx="39" cy="31" r="3.2" fill="#fff"/><rect x="27" y="40" width="10" height="2.8" rx="1.4" fill="#fff" opacity=".9"/></svg>` },
  halo: { label: "Halo — anneau-satellite", anim: "anim-spin", svg: `<svg viewBox="0 0 64 64"><ellipse cx="32" cy="57" rx="13" ry="3" fill="#000" opacity=".18"/><circle cx="32" cy="32" r="21" fill="none" stroke="var(--c)" stroke-width="7"/><circle cx="32" cy="11" r="4" fill="#2dd4bf"/><circle cx="11" cy="32" r="3" fill="#ffd166"/><circle cx="32" cy="32" r="12" fill="var(--c)"/><ellipse cx="27" cy="27" rx="4" ry="3" fill="#fff" opacity=".4"/><circle class="eye" cx="28" cy="31" r="2.4" fill="#fff"/><circle class="eye" cx="36" cy="31" r="2.4" fill="#fff"/><rect x="28.5" y="37" width="7" height="2.4" rx="1.2" fill="#fff" opacity=".9"/></svg>` },
  volt: { label: "Volt — robot antenne", anim: "anim-wave", svg: `<svg viewBox="0 0 64 64"><ellipse cx="32" cy="57" rx="15" ry="3" fill="#000" opacity=".18"/><line x1="32" y1="17" x2="32" y2="9" stroke="var(--c)" stroke-width="3"/><circle cx="32" cy="7" r="3.5" fill="#ffd166"/><rect x="13" y="17" width="38" height="32" rx="9" fill="var(--c)"/><rect x="13" y="40" width="38" height="9" rx="4.5" fill="#000" opacity=".18"/><rect x="7" y="28" width="5" height="13" rx="2.5" fill="#ffd166"/><rect x="52" y="28" width="5" height="13" rx="2.5" fill="#ffd166"/><ellipse cx="22" cy="23" rx="6" ry="3.5" fill="#fff" opacity=".35"/><circle class="eye" cx="25" cy="31" r="3.2" fill="#fff"/><circle class="eye" cx="39" cy="31" r="3.2" fill="#fff"/><rect x="26" y="40" width="12" height="3" rx="1.5" fill="#fff" opacity=".9"/></svg>` },
  nova: { label: "Nova — fusée-bot", anim: "anim-bob", svg: `<svg viewBox="0 0 64 64"><polygon class="flame" points="26,50 38,50 32,62" fill="#ff9f43"/><polygon points="14,44 20,32 26,46" fill="#2dd4bf"/><polygon points="50,44 44,32 38,46" fill="#2dd4bf"/><polygon points="32,5 51,45 13,45" fill="var(--c)"/><polygon points="32,5 51,45 32,45" fill="#fff" opacity=".14"/><ellipse cx="32" cy="28" rx="9" ry="11" fill="#10141f"/><circle class="eye" cx="28" cy="27" r="2.2" fill="#fff"/><circle class="eye" cx="36" cy="27" r="2.2" fill="#fff"/><rect x="27" y="35" width="10" height="2.6" rx="1.3" fill="#2dd4bf"/></svg>` },
  pixel: { label: "Pixel — rétro 8-bit", anim: "anim-pulse", svg: `<svg viewBox="0 0 64 64" shape-rendering="crispEdges"><ellipse cx="32" cy="57" rx="14" ry="3" fill="#000" opacity=".18"/><rect x="29" y="7" width="6" height="8" fill="var(--c)"/><rect x="15" y="15" width="34" height="34" fill="var(--c)"/><rect x="15" y="15" width="34" height="8" fill="#fff" opacity=".18"/><rect x="15" y="41" width="34" height="8" fill="#000" opacity=".18"/><rect class="eye" x="23" y="27" width="5" height="6" fill="#fff"/><rect class="eye" x="36" y="27" width="5" height="6" fill="#fff"/><rect x="27" y="39" width="10" height="3" fill="#fff" opacity=".9"/><rect x="19" y="19" width="4" height="4" fill="#ffd166"/><rect x="41" y="19" width="4" height="4" fill="#2dd4bf"/></svg>` },
  mech: { label: "Méch — gros robot", anim: "anim-float", svg: `<svg viewBox="0 0 64 64"><ellipse cx="32" cy="58" rx="17" ry="3" fill="#000" opacity=".18"/><rect x="20" y="11" width="24" height="23" rx="6" fill="var(--c)"/><rect x="24" y="19" width="16" height="8" rx="4" fill="#10141f"/><circle class="eye" cx="29" cy="23" r="2" fill="#2dd4bf"/><circle class="eye" cx="35" cy="23" r="2" fill="#2dd4bf"/><rect x="5" y="33" width="54" height="15" rx="7" fill="var(--c)" opacity=".85"/><rect x="3" y="44" width="6" height="12" rx="3" fill="var(--c)"/><rect x="55" y="44" width="6" height="12" rx="3" fill="var(--c)"/><circle cx="32" cy="40.5" r="3.2" fill="#ffd166"/><ellipse cx="26" cy="16" rx="5" ry="2.6" fill="#fff" opacity=".35"/></svg>` },
  coco: { label: "Coco — casque audio", anim: "anim-wave", svg: `<svg viewBox="0 0 64 64"><ellipse cx="32" cy="57" rx="14" ry="3" fill="#000" opacity=".18"/><path d="M15 28a17 17 0 0 1 34 0" fill="none" stroke="#10141f" stroke-width="4.5"/><rect x="7" y="26" width="8" height="16" rx="4" fill="#10141f"/><rect x="49" y="26" width="8" height="16" rx="4" fill="#10141f"/><rect x="10" y="30" width="3" height="8" rx="1.5" fill="#2dd4bf"/><rect x="51" y="30" width="3" height="8" rx="1.5" fill="#2dd4bf"/><circle cx="32" cy="32" r="18" fill="var(--c)"/><ellipse cx="25" cy="25" rx="5.5" ry="3.6" fill="#fff" opacity=".4"/><circle class="eye" cx="25" cy="31" r="3" fill="#fff"/><circle class="eye" cx="39" cy="31" r="3" fill="#fff"/><path d="M26 40q6 4 12 0" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/></svg>` },
  prism: { label: "Prism — pyramide", anim: "anim-spin", svg: `<svg viewBox="0 0 64 64"><ellipse cx="32" cy="59" rx="13" ry="2.6" fill="#000" opacity=".18"/><polygon points="32,5 55,31 32,59 9,31" fill="var(--c)"/><polygon points="32,14 46,31 32,50 18,31" fill="#fff" opacity=".16"/><polygon points="32,5 55,31 32,31" fill="#000" opacity=".14"/><circle class="eye" cx="32" cy="31" r="5.5" fill="#fff"/><circle cx="32" cy="31" r="2.4" fill="#10141f"/><circle cx="32" cy="5" r="2.6" fill="#2dd4bf"/></svg>` },
};
function updateAvatarPreview() {
  const box = $("#avatarPreview"); if (!box) return;
  const f = $("#agentForm");
  const probe = { avatar: f.avatar?.value || "", emoji: f.emoji?.value || "", color: "#6d5df6", name: "Aperçu" };
  box.innerHTML = ""; box.appendChild(makeAvatar(probe, true));
}
// Avatar animé: chaque bot garde son animation (flotter/pulser/osciller/briller) selon son id.
function makeAvatar(agent, big = false) {
  const el = document.createElement("span");
  const bot = agent?.avatar && BOT_AVATARS[agent.avatar];
  el.style.setProperty("--c", agent?.color || "#6d5df6");
  el.title = agent?.name || "";
  if (bot) { // NG : avatar 3D animé choisi pour cet agent (prioritaire sur l'emoji)
    el.className = `avatar bot3d ${bot.anim}${big ? " big" : ""}`;
    el.innerHTML = bot.svg;
    return el;
  }
  const anims = ["a-float", "a-pulse", "a-wave", "a-glow"];
  let h = 0; const seed = String(agent?.id || agent?.name || "?");
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  el.className = `avatar ${anims[h % anims.length]}${big ? " big" : ""}`;
  el.textContent = agent?.emoji || "🤖";
  return el;
}

async function selectAgent(a) {
  selected = { kind: "agent", id: a.id, name: a.name };
  const head = $("#chatTitle"); head.innerHTML = ""; head.appendChild(makeAvatar(a, true));
  const titleSpan = document.createElement("span"); titleSpan.textContent = a.name; head.appendChild(titleSpan);
  $("#chatSub").textContent = `${a.provider}/${a.model || "—"} · ${a.workspace}`;
  $("#editAgentBtn")?.classList.remove("hidden");
  $("#channelPanel")?.classList.add("hidden");
  resetStream(); await reloadHistory(); refreshAllSelection();
}
async function selectChannel(c) {
  selected = { kind: "channel", id: c.id, name: c.name };
  $("#chatTitle").textContent = `💬 ${c.name}`; $("#chatSub").textContent = c.topic || "";
  $("#editAgentBtn")?.classList.add("hidden");
  resetStream(); await reloadHistory(); renderChannelPanel(); refreshAllSelection();
}
function refreshAllSelection() {
  // NG : plus de refreshAll() complet à chaque sélection — on recolore juste les listes déjà rendues.
  document.querySelectorAll("#agentList li,#channelList li").forEach((li) => li.classList.remove("active"));
  if (!selected) return;
  const list = selected.kind === "agent" ? document.querySelectorAll("#agentList li") : document.querySelectorAll("#channelList li");
  for (const li of list) if (li.dataset.id === selected.id) li.classList.add("active");
}

async function reloadHistory() {
  if (!selected) return; resetStream();
  const path = selected.kind === "agent" ? `/api/agents/${selected.id}/history` : `/api/channels/${selected.id}/history`;
  const msgs = await api(path).catch(() => []);
  const box = $("#messages"); box.innerHTML = "";
  if (!msgs.length) box.innerHTML = `<div class="msg system">Aucun message. Écrivez la première tâche ci-dessous.</div>`;
  for (const m of msgs) {
    const div = document.createElement("div");
    div.className = "msg " + (m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant");
    const ag = m.role === "assistant" ? agents.find((x) => x.id === m.agentId) : null;
    if (ag) div.appendChild(makeAvatar(ag));
    const span = document.createElement("span"); span.textContent = m.text; div.appendChild(span);
    box.appendChild(div);
  }
  box.scrollTop = 1e9;
}

// --- Panneau de canal : membres, documents, tâches ---
let editingChannelId = null;
function currentChannel() { return selected?.kind === "channel" ? channels.find((c) => c.id === selected.id) : null; }
function renderChannelPanel() {
  const panel = $("#channelPanel"), c = currentChannel();
  if (!panel) return;
  if (!c) { panel.classList.add("hidden"); return; }
  panel.classList.remove("hidden");
  const nameOf = (id) => agents.find((a) => a.id === id)?.name || id;
  $("#channelMembersLabel").textContent = `${c.memberIds.length} agent(s) : ${c.memberIds.map(nameOf).join(", ") || "aucun — cliquez Modifier"}`;
  const sel = $("#channelTarget"); const prev = sel.value;
  sel.innerHTML = `<option value="">Envoyer à : tous les agents</option>` + c.memberIds.map((id) => `<option value="${id}">${escapeHtml(nameOf(id))}</option>`).join("");
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : "";
  const docs = $("#channelDocs");
  docs.innerHTML = c.documents?.length
    ? "📎 " + c.documents.map((d) => `${escapeHtml(d.name)} (${Math.round(d.size / 102.4) / 10} Ko) <button data-act="delDoc" data-id="${d.id}" title="Supprimer">🗑</button>`).join(" · ")
    : "📎 Aucun document — ajoutez-en (texte/code) : leur contenu sera injecté dans le contexte des agents du canal.";
  const box = $("#channelTasks"); box.innerHTML = "";
  for (const t of c.tasks || []) {
    const row = document.createElement("div"); row.className = "chanTask";
    const st = document.createElement("button"); st.className = "st " + t.status; st.textContent = t.status; st.title = "Cliquer pour changer le statut";
    st.dataset.act = "cycleTask"; st.dataset.id = t.id;
    const label = document.createElement("span"); label.textContent = `☑ ${t.title}${t.agentId ? " → " + nameOf(t.agentId) : " → tous"}`;
    label.title = t.prompt || "";
    const run = document.createElement("button"); run.textContent = "▶ Lancer"; run.dataset.act = "runTask"; run.dataset.id = t.id;
    const del = document.createElement("button"); del.textContent = "🗑"; del.dataset.act = "delTask"; del.dataset.id = t.id;
    row.append(st, label, run, del); box.appendChild(row);
  }
  if (!(c.tasks || []).length) box.innerHTML = `<span class="hint">☑ Aucune tâche — « ➕ Tâche » pour en ajouter une (consigne + agent ciblé, lançable d’un clic).</span>`;
  updateChannelRunStatus(c);
}
async function updateChannelRunStatus(c) {
  const el = $("#channelRunStatus"); if (!el || selected?.id !== c.id) return;
  if (!(c.sequenceSteps || []).length) { el.textContent = "🔗 Aucune séquence configurée — bouton Séquence pour créer la chaîne (exécute → vérifie/valide → contrôle/notifie)."; return; }
  try {
    const runs = await api(`/api/channels/${c.id}/sequence/runs`);
    const r = runs[0];
    if (selected?.id !== c.id) return;
    el.textContent = r ? `🔗 Dernière séquence : ${r.status} (${r.steps.length}/${c.sequenceSteps.length} étapes)${r.error ? " — " + r.error : ""}` : "🔗 Séquence prête — « Lancer la séquence » pour démarrer.";
  } catch { el.textContent = "🔗 Séquence configurée."; }
}
$("#channelPanel")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act]"); if (!btn) return;
  const c = currentChannel(); if (!c) return;
  const { act, id } = btn.dataset;
  try {
    if (act === "delDoc") { if (confirm("Supprimer ce document du canal ?")) await api(`/api/channels/${c.id}/documents/${id}`, { method: "DELETE" }); }
    else if (act === "delTask") { if (confirm("Supprimer cette tâche ?")) await api(`/api/channels/${c.id}/tasks/${id}`, { method: "DELETE" }); }
    else if (act === "runTask") await api(`/api/channels/${c.id}/tasks/${id}/run`, { method: "POST", body: "{}" });
    else if (act === "cycleTask") {
      const t = (c.tasks || []).find((x) => x.id === id); if (!t) return;
      const next = { todo: "doing", doing: "done", done: "todo", failed: "todo" }[t.status] || "todo";
      await api(`/api/channels/${c.id}/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status: next }) });
    }
    await refreshAll(); renderChannelPanel();
  } catch (err) { alert(err.message); }
});
$("#editChannelBtn").onclick = () => { const c = currentChannel(); if (c) openChannelDialog(c); };
$("#addDocBtn").onclick = () => $("#docInput").click();
$("#docInput").addEventListener("change", async (e) => {
  const c = currentChannel(); if (!c) return;
  for (const file of e.target.files) {
    try {
      const content = await file.text();
      await api(`/api/channels/${c.id}/documents`, { method: "POST", body: JSON.stringify({ name: file.name, content }) });
    } catch (err) { alert(`${file.name} : ${err.message}`); }
  }
  e.target.value = ""; await refreshAll(); renderChannelPanel();
});
function openChannelDialog(c = null) {
  editingChannelId = c?.id || null;
  $("#channelDialogTitle").textContent = c ? "Modifier — " + c.name : "Nouveau canal";
  $("#channelSaveBtn").textContent = c ? "Enregistrer" : "Créer";
  const f = $("#channelForm"); f.reset();
  if (c) { f.name.value = c.name; f.topic.value = c.topic || ""; }
  const box = $("#channelMembers"); box.innerHTML = "";
  for (const a of agents) {
    const lab = document.createElement("label"); lab.className = "check";
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.value = a.id;
    cb.checked = c ? (c.memberIds || []).includes(a.id) : true;
    const span = document.createElement("span"); span.textContent = `${a.emoji || "🤖"} ${a.name}`;
    lab.append(cb, span); box.appendChild(lab);
  }
  $("#channelDialog").showModal();
}
$("#channelForm").addEventListener("submit", async (e) => {
  if (e.submitter?.value === "cancel") return;
  e.preventDefault();
  const payload = { name: e.target.name.value.trim(), topic: e.target.topic.value.trim(), memberIds: [...document.querySelectorAll("#channelMembers input:checked")].map((x) => x.value) };
  try {
    if (editingChannelId) await api(`/api/channels/${editingChannelId}`, { method: "PATCH", body: JSON.stringify(payload) });
    else await api("/api/channels", { method: "POST", body: JSON.stringify(payload) });
    editingChannelId = null; $("#channelDialog").close();
    await refreshAll(); renderChannelPanel();
  } catch (err) { alert(err.message); }
});

// --- Séquence de canal : chaîne d'agents (execute -> vérifie/valide -> contrôle/notifie) ---
function addSeqRow(agentId = "", instruction = "") {
  const row = document.createElement("div"); row.className = "row"; row.style.gap = "6px"; row.style.marginBottom = "6px";
  const sel = document.createElement("select"); sel.className = "seqAgent"; sel.style.width = "34%"; sel.style.margin = "0";
  sel.innerHTML = agents.map((a) => `<option value="${a.id}">${escapeHtml(a.emoji || "🤖")} ${escapeHtml(a.name)}</option>`).join("");
  if (agentId) sel.value = agentId;
  const inp = document.createElement("input"); inp.className = "seqInstr"; inp.value = instruction;
  inp.placeholder = "Instruction — {input} = tâche, {prev} = réponse de l’étape précédente"; inp.style.margin = "0"; inp.style.flex = "1";
  const del = document.createElement("button"); del.type = "button"; del.textContent = "🗑"; del.onclick = () => row.remove();
  row.append(sel, inp, del); $("#seqSteps").appendChild(row);
}
function openSequenceDialog() {
  const c = currentChannel(); if (!c) return;
  const box = $("#seqSteps"); box.innerHTML = "";
  const steps = (c.sequenceSteps || []).length ? c.sequenceSteps : [
    { agentId: c.memberIds[0] || "", instruction: "Exécute la tâche : {input}" },
    { agentId: c.memberIds[1] || c.memberIds[0] || "", instruction: "Vérifie et valide ce résultat : {prev}" },
    { agentId: c.memberIds[2] || c.memberIds[0] || "", instruction: "Contrôle le résultat validé, puis notifie la fin de la tâche : {prev}" },
  ];
  steps.forEach((s) => addSeqRow(s.agentId, s.instruction));
  $("#sequenceDialog").showModal();
}
$("#seqConfigBtn").onclick = openSequenceDialog;
$("#addSeqStepBtn").onclick = () => addSeqRow(currentChannel()?.memberIds[0] || "");
$("#sequenceForm").addEventListener("submit", async (e) => {
  if (e.submitter?.value === "cancel") return;
  e.preventDefault();
  const c = currentChannel(); if (!c) return;
  const steps = [...document.querySelectorAll("#seqSteps .row")].map((r) => ({ agentId: r.querySelector(".seqAgent").value, instruction: r.querySelector(".seqInstr").value.trim() })).filter((s) => s.agentId);
  try {
    await api(`/api/channels/${c.id}`, { method: "PATCH", body: JSON.stringify({ sequenceSteps: steps }) });
    $("#sequenceDialog").close(); await refreshAll(); renderChannelPanel();
  } catch (err) { alert(err.message); }
});
$("#runSeqBtn").onclick = () => {
  const c = currentChannel(); if (!c) return;
  if (!(c.sequenceSteps || []).length) { alert("Aucune séquence configurée : cliquez d’abord sur « 🔗 Séquence » pour définir les étapes."); return; }
  $("#sequenceRunForm").reset(); $("#sequenceRunDialog").showModal();
};
$("#sequenceRunForm").addEventListener("submit", async (e) => {
  if (e.submitter?.value === "cancel") return;
  e.preventDefault();
  const c = currentChannel(); if (!c) return;
  try {
    const run = await api(`/api/channels/${c.id}/sequence/run`, { method: "POST", body: JSON.stringify({ input: e.target.input.value.trim() }) });
    $("#sequenceRunDialog").close();
    const el = $("#channelRunStatus"); if (el) el.textContent = `🔗 Séquence ${run.id} lancée…`;
    reloadHistory();
  } catch (err) { alert(err.message); }
});

$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#composerText").value.trim(); if (!text || !selected) return;
  $("#composerText").value = ""; resetStream();
  const div = document.createElement("div"); div.className = "msg user"; div.textContent = text; $("#messages").appendChild(div);
  try {
    const path = selected.kind === "agent" ? `/api/agents/${selected.id}/messages` : `/api/channels/${selected.id}/messages`;
    const body = selected.kind === "channel" && $("#channelTarget")?.value ? { text, agentId: $("#channelTarget").value } : { text };
    await api(path, { method: "POST", body: JSON.stringify(body) });
  } catch (err) { const d2 = document.createElement("div"); d2.className = "msg assistant"; d2.textContent = "⚠️ " + err.message; $("#messages").appendChild(d2); }
});
$("#composerText").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") $("#composer").requestSubmit(); });
$("#cancelBtn").onclick = async () => {
  try {
    if (selected?.kind === "agent") await api(`/api/agents/${selected.id}/cancel`, { method: "POST", body: "{}" });
    else if (selected?.kind === "channel") await api(`/api/channels/${selected.id}/cancel`, { method: "POST", body: "{}" });
    refreshDeliveries(); reloadHistory();
  } catch (e) { alert(e.message); }
};
$("#clearBtn").onclick = async () => { if (selected?.kind === "agent") { await api(`/api/agents/${selected.id}/context/clear`, { method: "POST", body: "{}" }); reloadHistory(); } };

document.querySelectorAll(".tab").forEach((b) => b.onclick = () => {
  document.querySelectorAll(".tab").forEach((x) => { x.classList.remove("active"); x.setAttribute("aria-selected", "false"); }); b.classList.add("active"); b.setAttribute("aria-selected", "true");
  for (const t of ["bots", "routines", "workflows", "settings"]) $(`#tab-${t}`).classList.toggle("hidden", t !== b.dataset.tab);
});

// --- Menu déroulant des modèles de cette machine (seuls les modèles installés et compatibles) ---
async function populateModelOptions(provider) {
  const sel = $("#modelSelect"), input = $("#agentModelInput"), hint = $("#modelHint");
  if (!sel || !input) return;
  sel.innerHTML = `<option value="">— choisir dans le menu —</option>`;
  $("#pickFastestBtn").disabled = $("#pickBestBtn").disabled = true;
  const CLI_ONLY = ["echo", "codex", "claude", "grok", "hermes", "opencode", "shell"];
  if (CLI_ONLY.includes(provider)) {
    hint.textContent = provider === "echo" ? "Agent démo : aucun modèle requis." : "Modèle libre : il appartient à votre compte/clé du provider (pas un modèle de cette machine). Tapez son nom ci-dessous.";
    return;
  }
  if (provider !== "ollama" && provider !== "lmstudio") {
    // Fournisseur HTTP (Mistral, OpenAI…): le menu se remplit depuis SON API (/models), avec la clé du serveur.
    try {
      const d = await api(`/api/providers/${encodeURIComponent(provider)}/models`);
      const g = document.createElement("optgroup"); g.label = `Modèles de ${d.provider} (réponse de son API)`;
      for (const name of d.models) { const o = document.createElement("option"); o.value = name; o.textContent = name; g.appendChild(o); }
      if (d.models.length) { sel.appendChild(g); hint.textContent = `${d.models.length} modèle(s) renvoyé(s) par l'API ${d.provider} — choisissez, ou tapez un autre nom ci-dessous.`; }
      else hint.textContent = `L'API ${d.provider} ne renvoie aucun modèle : tapez le nom du modèle à la main ci-dessous.`;
      if (input.value && d.models.includes(input.value)) sel.value = input.value;
      else if (d.models.length === 1) { input.value = d.models[0]; sel.value = d.models[0]; }
    } catch (e) {
      hint.textContent = "Modèles indisponibles pour l'instant (" + e.message + ") — vous pouvez quand même taper le nom du modèle ci-dessous.";
    }
    return;
  }
  try { localModelsData = await api("/api/models"); } catch (e) { hint.textContent = "Impossible de lister les modèles : " + e.message; return; }
  const d = localModelsData, src = provider === "ollama" ? d.ollama : d.lmstudio;
  const m = d.machine;
  hint.textContent = src.available
    ? `Cette machine : RAM ${m.totalRamGB} Go (libre ${m.freeRamGB} Go) · ${m.cpus} cœurs · ${m.cpuModel} — ${provider === "ollama" ? "Ollama" : "LM Studio"} accessible, ${src.models.length} modèle(s) installé(s).`
    : `Cette machine : RAM ${m.totalRamGB} Go · ${m.cpus} cœurs. ${provider === "ollama" ? "Ollama ne répond pas sur 127.0.0.1:11434 — démarrez-le (ollama serve) pour lister ses modèles." : "LM Studio ne répond pas sur 127.0.0.1:1234."}`;
  if (!src.available) return;
  const byName = Object.fromEntries(src.models.map((x) => [x.name, x]));
  const usable = src.models.filter((x) => x.fit !== "too-heavy");
  const heavy = src.models.filter((x) => x.fit === "too-heavy");
  const label = (x) => `${x.name}${x.loaded ? " ● chargé" : ""}${x.sizeGB ? ` · ${x.sizeGB} Go` : ""}${x.paramsB ? ` · ${x.paramsB} MdP` : ""}${x.quantization ? ` · ${x.quantization}` : ""}${x.estRamGB ? ` · RAM ~${x.estRamGB} Go` : ""}`;
  const group = (title, list, disabled = false) => {
    if (!list.length) return;
    const g = document.createElement("optgroup"); g.label = title;
    for (const x of list) { const o = document.createElement("option"); o.value = x.name; o.textContent = label(x); o.disabled = disabled; g.appendChild(o); }
    sel.appendChild(g);
  };
  const rec = d.recommendations || {};
  if (provider === "ollama" && rec.recommended && byName[rec.recommended]) group("⭐ Le plus adapté à cette machine", [byName[rec.recommended]]);
  if (provider === "ollama" && rec.fastest && byName[rec.fastest]) group("⚡ Le plus rapide", [byName[rec.fastest]]);
  if (provider === "ollama" && rec.coding && byName[rec.coding]) group("💻 Le meilleur pour coder (compatible)", [byName[rec.coding]]);
  group("Compatibles avec cette machine", usable);
  if (heavy.length) group("⛔ Trop lourds pour la RAM de cette machine", heavy, true);
  $("#pickFastestBtn").disabled = !(rec.fastest && byName[rec.fastest]);
  $("#pickBestBtn").disabled = !(rec.recommended && byName[rec.recommended]);
  if (input.value && byName[input.value]) sel.value = input.value;
}
function pickModel(which) {
  const rec = localModelsData?.recommendations || {};
  const name = which === "fastest" ? rec.fastest : rec.recommended;
  if (!name) return;
  $("#agentModelInput").value = name; $("#modelSelect").value = name;
}

// Dialogs
function bindDialog(id, btnId, submit, onOpen = null) {
  const dlg = $(id);
  $(btnId).onclick = () => { if (id === "#routineDialog") fillRoutineAgents(); if (id === "#workflowDialog") guessAgentIdInSteps(); onOpen?.(); dlg.showModal(); };
  $(id + " form").addEventListener("submit", async (e) => {
    if (e.submitter?.value === "cancel") return;
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target).entries());
    try { await submit(data); dlg.close(); await refreshAll(); } catch (err) { alert(err.message); }
  });
}
function fillRoutineAgents() { const s = $("#routineAgent"); s.innerHTML = agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join(""); }
function guessAgentIdInSteps() { const ta = document.querySelector('#workflowDialog textarea[name="steps"]'); if (agents[0]) ta.value = ta.value.replace("AGT_ID", agents[0].id); }

// --- Sélecteur de skills (dont les personas Agency Agents importés) ---
let allSkills = [], pickerSelected = new Set();
function drawSkillsPicker() {
  const box = $("#skillsPicker"); if (!box) return;
  const q = ($("#skillSearch")?.value || "").toLowerCase().trim();
  const all = allSkills.filter((s) => !q || s.toLowerCase().includes(q));
  // NG : plafond de rendu DOM (les sélectionnées d'abord) — raffinez la recherche pour voir le reste.
  const list = [...all.filter((s) => pickerSelected.has(s)), ...all.filter((s) => !pickerSelected.has(s))].slice(0, 60);
  box.innerHTML = "";
  if (!list.length) box.innerHTML = `<span class="hint">Aucune compétence${q ? " pour « " + escapeHtml(q) + " »" : ""}.</span>`;
  for (const s of list) {
    const lab = document.createElement("label"); lab.className = "check";
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.value = s; cb.checked = pickerSelected.has(s);
    const txt = document.createElement("span");
    txt.textContent = s.startsWith("agency-") ? "🧑‍💼 " + s.slice(7).replaceAll("-", " ") : s;
    lab.append(cb, txt); box.appendChild(lab);
  }
  $("#skillsCount").textContent = `${pickerSelected.size} compétence(s) sélectionnée(s) sur ${allSkills.length} disponibles${q ? ` — ${all.length} résultat(s)` : ""}${all.length > list.length ? `, ${list.length} affichées (affinez la recherche)` : ""}.`;
}
async function renderSkillsPicker() {
  if (!allSkills.length) allSkills = await api("/api/skills").catch(() => []);
  drawSkillsPicker();
}
$("#skillsPicker")?.addEventListener("change", (e) => {
  if (e.target.type !== "checkbox") return;
  e.target.checked ? pickerSelected.add(e.target.value) : pickerSelected.delete(e.target.value);
  drawSkillsPicker();
});
$("#skillSearch")?.addEventListener("input", drawSkillsPicker);

document.querySelector('#agentDialog select[name="provider"]')?.addEventListener("change", (e) => populateModelOptions(e.target.value));
$("#avatarSelect")?.addEventListener("change", updateAvatarPreview);
$("#modelSelect")?.addEventListener("change", (e) => { if (e.target.value) $("#agentModelInput").value = e.target.value; });
$("#pickFastestBtn").onclick = () => pickModel("fastest");
$("#pickBestBtn").onclick = () => pickModel("recommended");

bindDialog("#agentDialog", "#newAgentBtn", async (d) => {
  let command = null;
  if (String(d.command || "").trim()) {
    command = JSON.parse(d.command); // lève si JSON invalide (message affiché par bindDialog)
    if (!Array.isArray(command) || !command.every((x) => typeof x === "string")) throw new Error("Commande CLI : tableau JSON de chaînes attendu, ex. [\"moncli\",\"run\",\"{prompt}\"]");
  }
  const payload = { name: d.name, provider: d.provider, model: d.model, instructions: d.instructions, workspace: d.workspace || undefined, emoji: d.emoji || "🤖", avatar: d.avatar || "", localScripts: !!d.localScripts, command, skills: [...pickerSelected], ...(d.promptViaStdin || command ? { promptViaStdin: !!d.promptViaStdin } : {}), ...(d.temperature !== "" && d.temperature !== undefined ? { temperature: Number(d.temperature) } : {}), ...(d.historyLimit !== "" && d.historyLimit !== undefined ? { historyLimit: Number(d.historyLimit) } : {}) };
  if (editingAgentId) {
    const id = editingAgentId;
    await api(`/api/agents/${id}`, { method: "PATCH", body: JSON.stringify(payload) });
    const upd = (await api("/api/agents")).find((x) => x.id === id);
    editingAgentId = null;
    if (upd) selectAgent(upd);
  } else await api("/api/agents", { method: "POST", body: JSON.stringify(payload) });
}, () => {
  editingAgentId = null;
  $("#agentDialogTitle").textContent = "Nouvel agent"; $("#agentSave").textContent = "Créer";
  $("#agentForm").reset();
  updateAvatarPreview();
  const cb = document.querySelector('#agentForm input[name="localScripts"]'); if (cb) cb.checked = true;
  pickerSelected = new Set(); $("#skillSearch").value = ""; renderSkillsPicker();
  populateModelOptions(document.querySelector('#agentDialog select[name="provider"]').value);
});

// Modifier l'agent sélectionné (changer de modèle via le menu déroulant, etc.)
$("#editAgentBtn").onclick = () => {
  const a = agents.find((x) => x.id === selected?.id); if (!a) return;
  editingAgentId = a.id;
  $("#agentDialogTitle").textContent = "Modifier — " + a.name; $("#agentSave").textContent = "Enregistrer";
  const f = $("#agentForm");
  f.name.value = a.name; f.provider.value = a.provider; f.model.value = a.model || "";
  f.instructions.value = a.instructions || ""; f.workspace.value = a.workspace || ""; f.emoji.value = a.emoji || "";
  if (f.avatar) f.avatar.value = a.avatar || ""; updateAvatarPreview();
  f.temperature.value = a.temperature ?? ""; f.historyLimit.value = a.historyLimit ?? "";
  f.command.value = a.command ? JSON.stringify(a.command) : "";
  const stdinCb = f.querySelector('input[name="promptViaStdin"]'); if (stdinCb) stdinCb.checked = !!a.promptViaStdin;
  const cb = f.querySelector('input[name="localScripts"]'); if (cb) cb.checked = a.localScripts !== false;
  pickerSelected = new Set(a.skills || []); $("#skillSearch").value = ""; renderSkillsPicker();
  populateModelOptions(a.provider);
  $("#agentDialog").showModal();
};
$("#newChannelBtn").onclick = () => openChannelDialog(null);
bindDialog("#taskDialog", "#addTaskBtn", async (d) => {
  const c = currentChannel(); if (!c) throw new Error("Sélectionnez un canal d'abord.");
  await api(`/api/channels/${c.id}/tasks`, { method: "POST", body: JSON.stringify({ title: d.title, prompt: d.prompt, agentId: d.agentId || null }) });
  await refreshAll(); renderChannelPanel();
}, () => {
  const c = currentChannel(); const sel = $("#taskAgent");
  sel.innerHTML = `<option value="">Tous les agents du canal</option>` + (c?.memberIds || []).map((id) => {
    const a = agents.find((x) => x.id === id); return a ? `<option value="${a.id}">${escapeHtml(a.name)}</option>` : "";
  }).join("");
});
let editingRoutineId = null;
function syncRoutineSchedule() {
  const sel = $("#routineSchedule"); if (!sel) return;
  document.querySelectorAll('#routineForm [data-sched]').forEach((el) => el.classList.toggle("hidden", el.dataset.sched !== sel.value));
  const mailOn = document.querySelector('#routineForm input[name="mailEnabled"]')?.checked;
  const mf = $("#mailFields"); if (mf) mf.classList.toggle("hidden", !mailOn);
}
$("#routineSchedule")?.addEventListener("change", syncRoutineSchedule);
document.querySelector('#routineForm input[name="mailEnabled"]')?.addEventListener("change", syncRoutineSchedule);
function openRoutineEditor(r) {
  editingRoutineId = r.id;
  fillRoutineAgents();
  $("#routineDialogTitle").textContent = "Modifier — " + r.name; $("#routineSaveBtn").textContent = "Enregistrer";
  const f = $("#routineForm");
  f.name.value = r.name; f.agentId.value = r.agentId; f.prompt.value = r.prompt || "";
  f.schedule.value = r.schedule; f.cron.value = r.cron || ""; f.intervalMs.value = r.intervalMs || "";
  if (r.runAt) { const d = new Date(r.runAt); const p2 = (n) => String(n).padStart(2, "0"); f.runAt.value = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`; } else f.runAt.value = "";
  f.checkScript.value = r.checkScript || "";
  const setCb = (n, v) => { const el = f.querySelector(`input[name="${n}"]`); if (el) el.checked = !!v; };
  setCb("allowShell", r.allowShell); setCb("retryUntilSuccess", r.retryUntilSuccess);
  const ms = r.mailSearch || {};
  setCb("mailEnabled", !!r.mailSearch); setCb("mailUnread", !!ms.unread);
  f.mailFolder.value = ms.folder || "INBOX"; f.mailMax.value = ms.maxMessages || 20;
  f.mailFrom.value = ms.fromContains || ""; f.mailSubject.value = ms.subjectContains || "";
  f.mailSince.value = ms.sinceDays ?? 0; f.mailSendTo.value = r.mailSendTo || "";
  f.telegramChatId.value = r.telegramChatId || "";
  syncRoutineSchedule();
  $("#routineDialog").showModal();
}
bindDialog("#routineDialog", "#newRoutineBtn", async (d) => {
  const mailSearch = d.mailEnabled ? { folder: d.mailFolder || "INBOX", maxMessages: Math.min(100, Math.max(1, Number(d.mailMax) || 20)), unread: !!d.mailUnread, fromContains: d.mailFrom || "", subjectContains: d.mailSubject || "", sinceDays: Number(d.mailSince) || 0 } : null;
  const payload = { name: d.name, agentId: d.agentId, prompt: d.prompt, schedule: d.schedule, cron: d.cron || undefined, intervalMs: d.intervalMs ? Number(d.intervalMs) : undefined, runAt: d.runAt ? new Date(d.runAt).toISOString() : undefined, checkScript: d.checkScript || undefined, allowShell: !!d.allowShell, retryUntilSuccess: !!d.retryUntilSuccess, mailSearch, mailSendTo: d.mailSendTo || null, telegramChatId: d.telegramChatId || null };
  if (editingRoutineId) { await api(`/api/routines/${editingRoutineId}`, { method: "PATCH", body: JSON.stringify(payload) }); editingRoutineId = null; }
  else await api("/api/routines", { method: "POST", body: JSON.stringify(payload) });
}, () => {
  editingRoutineId = null;
  $("#routineDialogTitle").textContent = "Nouvelle routine"; $("#routineSaveBtn").textContent = "Créer";
  $("#routineForm").reset();
  document.querySelector('#routineForm input[name="mailFolder"]').value = "INBOX";
  document.querySelector('#routineForm input[name="mailMax"]').value = 20;
  document.querySelector('#routineForm input[name="mailSince"]').value = 1;
  syncRoutineSchedule();
});

// --- Exemples pré-établis (GET /api/presets) : cartes « Utiliser » qui pré-remplissent les formulaires ---
let presetsData = null;
async function renderPresets() {
  if (!presetsData) presetsData = await api("/api/presets").catch(() => ({ routines: [], workflows: [] }));
  const mkCard = (emoji, name, desc, meta) => {
    const div = document.createElement("div"); div.className = "preset";
    const b = document.createElement("b"); b.textContent = `${emoji} ${name}`; div.appendChild(b);
    const p = document.createElement("span"); p.className = "hint"; p.textContent = desc; div.appendChild(p);
    if (meta) { const mm = document.createElement("span"); mm.className = "meta"; mm.textContent = meta; div.appendChild(mm); }
    const btn = document.createElement("button"); btn.textContent = "✨ Utiliser cet exemple"; div.appendChild(btn);
    return { div, btn };
  };
  const rc = $("#routinePresets"); rc.innerHTML = "";
  for (const p of presetsData.routines) {
    const meta = p.schedule === "cron" ? `cron ${p.cron}` : p.schedule === "interval" ? `toutes les ${Math.round((p.intervalMs || 0) / 60000)} min` : p.schedule;
    const { div, btn } = mkCard(p.emoji || "⏰", p.name, p.description, meta + (p.checkScript ? " · script de contrôle inclus" : ""));
    btn.onclick = () => {
      if (!agents.length) { alert("Créez d’abord un agent."); return; }
      fillRoutineAgents();
      const f = $("#routineForm");
      f.name.value = p.name; f.prompt.value = p.prompt; f.schedule.value = p.schedule;
      f.cron.value = p.cron || ""; f.intervalMs.value = p.intervalMs || ""; f.runAt.value = ""; f.checkScript.value = p.checkScript || "";
      f.agentId.value = selected?.kind === "agent" ? selected.id : agents[0].id;
      const sc = f.querySelector('input[name="allowShell"]'); if (sc) sc.checked = !!p.allowShell;
      const rc = f.querySelector('input[name="retryUntilSuccess"]'); if (rc) rc.checked = !!p.retryUntilSuccess;
      const ms = p.mailSearch || {};
      const setCb = (n, v) => { const el = f.querySelector(`input[name="${n}"]`); if (el) el.checked = !!v; };
      setCb("mailEnabled", !!p.mailSearch); setCb("mailUnread", !!ms.unread);
      f.mailFolder.value = ms.folder || "INBOX"; f.mailMax.value = ms.maxMessages || 20;
      f.mailFrom.value = ms.fromContains || ""; f.mailSubject.value = ms.subjectContains || "";
      f.mailSince.value = ms.sinceDays ?? 1; f.mailSendTo.value = p.mailSendTo || ""; f.telegramChatId.value = p.telegramChatId || "";
      editingRoutineId = null; $("#routineDialogTitle").textContent = "Nouvelle routine"; $("#routineSaveBtn").textContent = "Créer";
      syncRoutineSchedule();
      $("#routineDialog").showModal();
    };
    rc.appendChild(div);
  }
  const wc = $("#workflowPresets"); wc.innerHTML = "";
  for (const p of presetsData.workflows) {
    const { div, btn } = mkCard(p.emoji || "🔀", p.name, p.description, `${p.steps.length} étape(s) : ${p.steps.map((s) => s.type).join(" → ")}`);
    btn.onclick = () => {
      if (!agents.length) { alert("Créez d’abord un agent."); return; }
      const aid = selected?.kind === "agent" ? selected.id : agents[0].id;
      const steps = JSON.parse(JSON.stringify(p.steps).replaceAll('"{agent}"', JSON.stringify(aid)));
      const f = $("#workflowForm");
      f.name.value = p.name; f.steps.value = JSON.stringify(steps, null, 2);
      $("#workflowDialog").showModal();
    };
    wc.appendChild(div);
  }
}
let editingWorkflowId = null;
function openWorkflowEditor(w) {
  editingWorkflowId = w.id;
  $("#workflowDialogTitle").textContent = "Modifier — " + w.name; $("#workflowSaveBtn").textContent = "Enregistrer";
  const f = $("#workflowForm"); f.name.value = w.name; f.steps.value = JSON.stringify(w.steps || [], null, 2);
  $("#workflowStepsErr").textContent = "";
  $("#workflowDialog").showModal();
}
$("#workflowRunClose")?.addEventListener("click", () => $("#workflowRunBox").classList.add("hidden"));
bindDialog("#workflowDialog", "#newWorkflowBtn", async (d) => {
  let steps;
  try { steps = JSON.parse(d.steps); } catch (e) { $("#workflowStepsErr").textContent = "JSON invalide : " + e.message; throw new Error("Étapes JSON invalides : " + e.message); }
  if (!Array.isArray(steps) || !steps.length) throw new Error("steps doit être un tableau non vide.");
  if (editingWorkflowId) { const id = editingWorkflowId; editingWorkflowId = null; await api(`/api/workflows/${id}`, { method: "PATCH", body: JSON.stringify({ name: d.name, steps }) }); }
  else await api("/api/workflows", { method: "POST", body: JSON.stringify({ name: d.name, steps }) });
}, () => { editingWorkflowId = null; $("#workflowDialogTitle").textContent = "Nouveau workflow"; $("#workflowSaveBtn").textContent = "Créer"; $("#workflowStepsErr").textContent = ""; });

const BUILTIN_HTTP = ["openai", "anthropic", "openrouter", "ollama", "lmstudio", "xai"];
function populateProviderOptions(st) {
  const sel = $("#agentProviderSelect"); if (!sel || !st?.httpProviders) return;
  const current = sel.value;
  sel.querySelectorAll('option[data-custom="1"]').forEach((o) => o.remove());
  for (const [id, cfg] of Object.entries(st.httpProviders)) {
    if (BUILTIN_HTTP.includes(id) || [...sel.options].some((o) => o.value === id)) continue;
    const o = document.createElement("option");
    o.value = id; o.dataset.custom = "1";
    o.textContent = `${cfg.label || id} (${id})`;
    sel.appendChild(o);
  }
  if (current) sel.value = current;
}
function renderProviders(st) {
  const box = $("#providerList"); if (!box || !st?.httpProviders) return;
  box.innerHTML = "";
  if (!Object.keys(st.httpProviders).length) box.appendChild(Object.assign(document.createElement("span"), { textContent: "Aucun fournisseur HTTP personnalisé." }));
  for (const [id, cfg] of Object.entries(st.httpProviders)) {
    const row = document.createElement("div"); row.className = "providerRow";
    const grow = document.createElement("span"); grow.className = "grow"; row.appendChild(grow);
    grow.textContent = `${cfg.label || id} — ${id} · ${cfg.baseUrl} · format ${cfg.format}${cfg.apiKeyEnv ? ` · clé: $${cfg.apiKeyEnv} ${cfg.apiKeyPresent ? "✅" : "❌ absente"}` : " · sans clé"}`;
    if (!BUILTIN_HTTP.includes(id)) {
      const b = document.createElement("button"); b.type = "button"; b.textContent = "Supprimer";
      b.onclick = async () => { if (confirm(`Supprimer le fournisseur ${id} ?`)) { await api("/api/settings", { method: "PATCH", body: JSON.stringify({ httpProviders: { [id]: null } }) }); await loadSettingsPanel(); } };
      row.appendChild(b);
    }
    box.appendChild(row);
  }
}
$("#addProviderBtn").onclick = async () => {
  const slug = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const id = slug($("#provId").value); const baseUrl = $("#provBase").value.trim();
  const keyEnv = $("#provKeyEnv").value.trim();
  if (!id || !/^https?:\/\//i.test(baseUrl)) { setResult($("#providerResult"), "⚠️ Identifiant et URL de base http(s):// requis.", false); return; }
  if (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) {
    alert("« Variable d'environnement » doit contenir uniquement le NOM de la variable (ex. MISTRAL_API_KEY).\nLa clé elle-même ne va JAMAIS ici : elle se met dans ~/.config/mybots/server.env (voir l'aide sous le formulaire).");
    return;
  }
  try {
    await api("/api/settings", { method: "PATCH", body: JSON.stringify({ httpProviders: { [id]: { label: $("#provLabel").value.trim() || id, baseUrl, apiKeyEnv: keyEnv, format: $("#provFormat").value } } }) });
    $("#provId").value = $("#provLabel").value = $("#provBase").value = $("#provKeyEnv").value = "";
    await loadSettingsPanel();
    alert(`Fournisseur « ${id} » enregistré. Pensez à définir la clé dans l'environnement du serveur puis redémarrez Mybots si besoin.`);
  } catch (e) { alert(e.message); }
};

async function loadSettingsPanel() {
  const det = await api("/api/providers/detect").catch(() => null);
  if (det) {
    const box = $("#detectOut"); box.textContent = "";
    const line = (label, pairs) => { const d = document.createElement("div"); const b = document.createElement("b"); b.textContent = label + " : "; d.appendChild(b); for (const [k, v] of pairs) { const sp = document.createElement("span"); sp.className = v ? "detectOk" : "detectNo"; sp.textContent = `${v ? "✅" : "—"} ${k} `; d.appendChild(sp); } box.appendChild(d); };
    line("CLI", Object.entries(det.binaries || {}));
    line("Ollama HTTP", [["127.0.0.1:11434", det.ollamaHttp]]);
    line("Clés env", (det.envKeys || []).map((k) => [k.name, k.present]));
  } else $("#detectOut").textContent = "Détection indisponible (serveur injoignable).";
  const st = await api("/api/settings").catch(() => null);
  if (st) {
    $("#setParallel").value = st.maxParallel; $("#setHistory").value = st.historyLimit; $("#setShell").checked = !!st.allowShell;
    renderProviders(st); populateProviderOptions(st);
    const mail = st.mail || {};
    $("#mImapHost").value = mail.imap?.host || ""; $("#mImapPort").value = mail.imap?.port || 993;
    $("#mImapUser").value = mail.imap?.user || ""; $("#mImapPassEnv").value = mail.imap?.passwordEnv || "IMAP_PASSWORD";
    $("#mSmtpHost").value = mail.smtp?.host || ""; $("#mSmtpPort").value = mail.smtp?.port || 587;
    $("#mSmtpUser").value = mail.smtp?.user || ""; $("#mSmtpPassEnv").value = mail.smtp?.passwordEnv || "SMTP_PASSWORD";
    $("#mSmtpFrom").value = mail.smtp?.from || ""; $("#mSmtpTo").value = mail.smtp?.to || "";
    const tg = st.telegram || {};
    $("#tgEnabled").checked = !!tg.enabled;
    $("#tgTokenEnv").value = tg.botTokenEnv || "TELEGRAM_BOT_TOKEN";
    $("#tgAllowed").value = (tg.allowedUserIds || []).join("\n");
    const tgSel = $("#tgDefaultChannel");
    tgSel.innerHTML = `<option value="">Créer un canal automatique par chat</option>` + channels.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");
    tgSel.value = tg.defaultChannelId || "";
  }
  const mcp = await api("/api/mcp").catch(() => []);
  $("#mcpOut").textContent = mcp.length ? mcp.map((m) => `${m.name}: ${m.command}`).join("\n") : "(aucun serveur MCP configuré — POST /api/mcp {name,command,args})";
}
$("#saveSettingsBtn").onclick = async () => {
  const btn = $("#saveSettingsBtn"), out = $("#settingsResult");
  const par = Number($("#setParallel").value), hist = Number($("#setHistory").value);
  if (!Number.isInteger(par) || par < 1 || par > 16) { setResult(out, "⚠️ Parallélisme max : entier entre 1 et 16 requis.", false); $("#setParallel").focus(); return; }
  if (!Number.isInteger(hist) || hist < 0 || hist > 100) { setResult(out, "⚠️ Historique : entier entre 0 et 100 requis.", false); $("#setHistory").focus(); return; }
  busy(btn, true, "Enregistrement…");
  try { await api("/api/settings", { method: "PATCH", body: JSON.stringify({ maxParallel: par, historyLimit: hist, allowShell: $("#setShell").checked }) }); setResult(out, "✅ Réglages enregistrés."); }
  catch (e) { setResult(out, "⚠️ " + e.message, false); }
  finally { busy(btn, false); }
};
function readMailSettings() {
  return { mail: {
    imap: { host: $("#mImapHost").value.trim(), port: Number($("#mImapPort").value) || 993, secure: true, user: $("#mImapUser").value.trim(), passwordEnv: $("#mImapPassEnv").value.trim() || "IMAP_PASSWORD" },
    smtp: { host: $("#mSmtpHost").value.trim(), port: Number($("#mSmtpPort").value) || 587, secure: Number($("#mSmtpPort").value) === 465, user: $("#mSmtpUser").value.trim(), passwordEnv: $("#mSmtpPassEnv").value.trim() || "SMTP_PASSWORD", from: $("#mSmtpFrom").value.trim(), to: $("#mSmtpTo").value.trim() },
  } };
}
$("#saveMailBtn").onclick = async () => { const b = $("#saveMailBtn"); busy(b, true, "Enregistrement…"); try { await api("/api/settings", { method: "PATCH", body: JSON.stringify(readMailSettings()) }); setResult($("#mailResult"), "✅ Messagerie enregistrée. Pensez aux mots de passe dans server.env + redémarrage."); } catch (e) { setResult($("#mailResult"), "⚠️ " + e.message, false); } finally { busy(b, false); } };
$("#testMailBtn").onclick = async () => {
  $("#mailResult").textContent = "Connexion IMAP en cours…";
  try {
    await api("/api/settings", { method: "PATCH", body: JSON.stringify(readMailSettings()) });
    const r = await api("/api/mail/test", { method: "POST", body: "{}" });
    $("#mailResult").textContent = `✅ IMAP OK — dossier ${r.folder} : ${r.messages} message(s).`;
  } catch (e) { $("#mailResult").textContent = "⚠️ " + e.message; }
};
$("#mailPreset").onchange = (e) => {
  const presets = { gmail: ["imap.gmail.com", 993, "smtp.gmail.com", 587], outlook: ["imap-mail.outlook.com", 993, "smtp-mail.outlook.com", 587] };
  const p = presets[e.target.value]; if (!p) return;
  $("#mImapHost").value = p[0]; $("#mImapPort").value = p[1]; $("#mSmtpHost").value = p[2]; $("#mSmtpPort").value = p[3];
};
function readTelegramSettings() {
  const allowed = [...new Set($("#tgAllowed").value.split(/[\s,;]+/).map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n !== 0))];
  return { telegram: { enabled: $("#tgEnabled").checked, botTokenEnv: $("#tgTokenEnv").value.trim() || "TELEGRAM_BOT_TOKEN", allowedUserIds: allowed, defaultChannelId: $("#tgDefaultChannel").value || null } };
}
$("#saveTelegramBtn").onclick = async () => {
  const b = $("#saveTelegramBtn"); busy(b, true, "Enregistrement…");
  try { await api("/api/settings", { method: "PATCH", body: JSON.stringify(readTelegramSettings()) }); setResult($("#tgResult"), "✅ Telegram enregistré. Pensez au token dans server.env + redémarrage du serveur."); }
  catch (e) { setResult($("#tgResult"), "⚠️ " + e.message, false); } finally { busy(b, false); }
};
$("#testTelegramBtn").onclick = async () => {
  $("#tgResult").textContent = "Connexion Telegram en cours…";
  try {
    await api("/api/settings", { method: "PATCH", body: JSON.stringify(readTelegramSettings()) });
    const r = await api("/api/telegram/test", { method: "POST", body: "{}" });
    $("#tgResult").textContent = `✅ Bot connecté : @${r.bot.username} (${r.bot.first_name || ""})`;
  } catch (e) { $("#tgResult").textContent = "⚠️ " + e.message; }
};
$("#logoutBtn").onclick = () => { localStorage.removeItem("mybots_token"); token = ""; showLogin(); };
$("#loginBtn").onclick = () => { token = sanitizeToken($("#tokenInput").value); enter(); };
$("#localLoginBtn").onclick = () => tryLocalSession(false);
$("#tokenInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#loginBtn").click(); });

if (token) enter(); else { showLogin(); tryLocalSession(true); } // accès depuis cette machine: entrée directe

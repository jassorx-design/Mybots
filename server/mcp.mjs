// Client MCP minimal (stdio, JSON-RPC lignes): initialize + tools/list + tools/call.
import { spawn } from "node:child_process";
export async function mcpCall(serverCfg, method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(serverCfg.command, serverCfg.args || [], { env: { ...process.env, ...(serverCfg.env || {}) } });
    let buf = "", settled = false;
    const timer = setTimeout(() => finish(new Error("MCP: délai dépassé")), timeoutMs);
    const finish = (v) => { if (!settled) { settled = true; clearTimeout(timer); try { child.kill(); } catch {} v instanceof Error ? reject(v) : resolve(v); } };
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    child.on("error", (e) => finish(e));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      buf += c; let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) { send({ jsonrpc: "2.0", method: "notifications/initialized" }); send({ jsonrpc: "2.0", id: 2, method, params }); }
          else if (msg.id === 2) finish(msg.error ? new Error(JSON.stringify(msg.error)) : msg.result);
        } catch {}
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mybots", version: "1.0.0" } } });
  });
}
export const mcpListTools = (cfg) => mcpCall(cfg, "tools/list", {});
export const mcpCallTool = (cfg, name, args) => mcpCall(cfg, "tools/call", { name, arguments: args || {} });

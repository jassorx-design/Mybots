#!/usr/bin/env node
// Importe les personas d'Agency Agents (déjà installés sur ce PC) comme skills Mybots.
// Source par défaut: corpus local de l'app Agency Agents (com.zerologic.agency-agents-app).
// Chaque fichier .md du corpus devient skills/agency-<slug>/SKILL.md (même corps, frontmatter adapté).
// Usage: node scripts/import-agency-agents.mjs [--source DIR] [--dest DIR] [--force]
import { readdir, readFile, mkdir, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const FORCE = argv.includes("--force");
const SRC = opt("--source", join(homedir(), ".local/share/com.zerologic.agency-agents-app/corpus"));
const DEST = opt("--dest", join(ROOT, "skills"));

const slug = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function parseFront(body) {
  const m = body.match(/^---\n([\s\S]*?)\n---\n?/);
  const fm = {};
  if (m) for (const line of m[1].split("\n")) { const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/); if (kv) fm[kv[1]] = kv[2].trim(); }
  return { fm, rest: m ? body.slice(m[0].length) : body };
}
async function walk(dir, category = "") {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p, e.name));
    else if (e.isFile() && e.name.endsWith(".md")) out.push({ path: p, category });
  }
  return out;
}
if (!existsSync(SRC)) { console.error(`❌ Source introuvable: ${SRC}\nInstallez Agency Agents ou passez --source DIR.`); process.exit(1); }
const files = await walk(SRC);
let created = 0, updated = 0, skipped = 0;
for (const f of files) {
  const raw = await readFile(f.path, "utf8");
  const { fm, rest } = parseFront(raw);
  const base = slug(basename(f.path, ".md"));
  const folder = `agency-${base}`;
  const name = fm.name || base;
  const desc = fm.description || name;
  const skill = `---\nname: ${folder}\ndescription: "Agency Agents — ${name}: ${desc} (catégorie ${f.category})"\n---\n\n<!-- Importé d'Agency Agents (${f.category}/${basename(f.path)}). Persona complet ; Mybots en injecte le début (plafond par skill). -->\n\n${rest.trim()}\n`;
  const destDir = join(DEST, folder);
  const destFile = join(destDir, "SKILL.md");
  if (existsSync(destFile) && !FORCE) { skipped++; continue; }
  const existed = existsSync(destFile);
  await mkdir(destDir, { recursive: true });
  await writeFile(destFile, skill);
  existed ? updated++ : created++;
}
console.log(`✅ Agency Agents importés dans ${DEST}`);
console.log(`   créés: ${created} · mis à jour: ${updated} · ignorés (déjà présents, --force pour écraser): ${skipped} · total source: ${files.length}`);
console.log(`   Ces skills apparaissent dans Mybots (GET /api/skills) et dans le sélecteur « Skills » du formulaire d'agent.`);

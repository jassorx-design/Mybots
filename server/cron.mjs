// Petit parseur cron 5 champs (minute heure jour mois jour-semaine), zéro dépendance.
function parseField(expr, min, max, names = {}) {
  const out = new Set();
  for (const part of String(expr).split(",")) {
    const [range, stepStr] = part.split("/");
    const step = stepStr ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron: pas invalide: ${part}`);
    let lo, hi;
    if (range === "*") { lo = min; hi = max; }
    else if (range.includes("-")) {
      const [a, b] = range.split("-").map((v) => names[v.toLowerCase()] ?? Number(v));
      lo = a; hi = b;
    } else {
      const v = names[range.toLowerCase()] ?? Number(range);
      lo = hi = v;
      if (stepStr) hi = max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi)
      throw new Error(`cron: champ invalide: ${part}`);
    for (let i = lo; i <= hi; i += step) out.add(i);
  }
  return out;
}
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, 0: 0, 7: 0 };
export function parseCron(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) throw new Error("cron: 5 champs attendus (minute heure jour mois jour-semaine)");
  return {
    minute: parseField(f[0], 0, 59),
    hour: parseField(f[1], 0, 23),
    dom: parseField(f[2], 1, 31),
    month: parseField(f[3], 1, 12),
    dow: parseField(f[4], 0, 6, DOW),
    domRestricted: f[2] !== "*",
    dowRestricted: f[4] !== "*",
  };
}
export function cronMatches(c, d) {
  if (!c.minute.has(d.getMinutes()) || !c.hour.has(d.getHours()) || !c.month.has(d.getMonth() + 1)) return false;
  const domOk = c.dom.has(d.getDate()), dowOk = c.dow.has(d.getDay());
  // Règle cron classique: si dom et dow sont tous deux restreints, l'un suffit.
  if (c.domRestricted && c.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}
/** Prochaine occurrence strictement après `from` (heure locale du serveur), null si > 366 j. */
export function nextCronRun(expr, from = new Date()) {
  const c = parseCron(expr);
  const d = new Date(from); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 527040; i++) { // 366 jours en minutes
    if (cronMatches(c, d)) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}
export function validateCron(expr) { parseCron(expr); return true; }

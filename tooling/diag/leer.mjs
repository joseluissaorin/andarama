#!/usr/bin/env node
// Lee el diagnóstico del arranque y los fallos del navegador (eventos `diag`
// y `client_error` de analytics_events, ver packages/viewer/src/diag.ts) y lo
// enseña agrupado por sesión, con la línea de tiempo de cada una.
//
//   node tooling/diag/leer.mjs                  últimas 2 horas, todo
//   node tooling/diag/leer.mjs --desde 30m      últimos 30 minutos (m, h, d)
//   node tooling/diag/leer.mjs --vr             solo gafas
//   node tooling/diag/leer.mjs --app studio     solo el Studio (o un slug de tour)
//   node tooling/diag/leer.mjs --sid 3f2a       una sesión (por el principio del id)
//   node tooling/diag/leer.mjs --problemas      solo sesiones con error o arranque colgado
//   node tooling/diag/leer.mjs --json           salida en bruto
//
// Usa wrangler contra la D1 remota. Variables: CLOUDFLARE_ACCOUNT_ID (si no
// está, la cuenta de Andarama), ANDARAMA_D1 (por defecto «andarama»).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? "") : null;
};
const flag = (name) => args.includes(`--${name}`);

const desde = opt("desde") ?? "2h";
const m = /^(\d+)([mhd])$/.exec(desde);
if (m == null) {
  console.error("--desde tiene que ser como 30m, 2h o 3d");
  process.exit(1);
}
const ms = Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
const since = Date.now() - ms;

const where = [`event in ('diag','client_error','vr','vr_error','vr_end')`, `ts >= ${since}`];
const app = opt("app");
if (app != null) where.push(`tour_slug = '${app.replace(/'/g, "")}'`);
if (flag("vr")) where.push(`device = 'vr'`);
const sid = opt("sid");
if (sid != null) where.push(`session_hash like '${sid.replace(/[^\w-]/g, "")}%'`);

const sql = `select ts, tour_slug, event, device, country, session_hash, meta_json from analytics_events where ${where.join(" and ")} order by ts limit 2000`;
const out = execFileSync(
  "npx",
  ["wrangler", "d1", "execute", process.env.ANDARAMA_D1 ?? "andarama", "--remote", "--json", "-c", "deploy/cloudflare/wrangler.jsonc", "--command", sql],
  {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID ?? "f22c7a728ddc8e41cefd2644f8fb7632" },
    maxBuffer: 64 * 1024 * 1024,
  },
);
const rows = JSON.parse(out)[0]?.results ?? [];
if (flag("json")) {
  console.log(JSON.stringify(rows, null, 2));
  process.exit(0);
}

const parse = (s) => {
  try {
    return s != null ? JSON.parse(s) : {};
  } catch {
    return { raw: s };
  }
};

const sessions = new Map();
for (const r of rows) {
  const key = r.session_hash ?? "sin-sesion";
  if (!sessions.has(key)) sessions.set(key, []);
  sessions.get(key).push({ ...r, meta: parse(r.meta_json) });
}

const hora = (ts) => new Date(ts).toLocaleString("es-ES", { timeZone: "Atlantic/Canary", hour12: false });
let shown = 0;
for (const [key, evs] of sessions) {
  const problema = evs.some(
    (e) => e.event === "client_error" || e.event === "vr_error" || String(e.meta.phase ?? "").startsWith("stall") || String(e.meta.phase ?? "").startsWith("error"),
  );
  if (flag("problemas") && !problema) continue;
  shown++;
  const first = evs[0];
  const env = evs.find((e) => e.meta.env != null)?.meta.env;
  const ready = evs.some((e) => e.meta.ready === true || e.meta.phase === "ready");
  console.log(
    `\n━━ ${key.slice(0, 8)}  ${first.tour_slug}  ${first.device ?? "?"}  ${first.country ?? "?"}  ${hora(first.ts)} (Canarias)  ${ready ? "LISTA" : "SIN LLEGAR A LISTA"}${problema ? "  ⚠ problemas" : ""}`,
  );
  if (env != null) {
    const e = typeof env === "string" ? parse(env) : env;
    console.log(`   ${e.ua ?? ""}`);
    const resto = Object.entries(e)
      .filter(([k]) => k !== "ua")
      .map(([k, v]) => `${k}=${v}`)
      .join("  ");
    console.log(`   ${resto}`);
  }
  // La línea de tiempo más larga de la sesión (cada envío la lleva entera)
  const diags = evs.filter((e) => e.event === "diag");
  const longest = diags.reduce((a, b) => ((b.meta.tl?.length ?? 0) >= (a?.meta.tl?.length ?? 0) ? b : a), null);
  if (longest != null) {
    console.log(`   envíos: ${diags.map((d) => d.meta.phase).join(", ")}`);
    for (const line of longest.meta.tl ?? []) {
      const [t, ...rest] = line.split(" ");
      const txt = rest.join(" ");
      const mark = /error|fallo|stall|problema|perdido|sin-/.test(txt) ? "✗" : /^ready/.test(txt) ? "✓" : " ";
      console.log(`   ${mark} ${(Number(t) / 1000).toFixed(2).padStart(7)}s  ${txt}`);
    }
  }
  for (const e of evs.filter((x) => x.event !== "diag")) {
    console.log(`   [${e.event}] ${hora(e.ts)}  ${JSON.stringify(e.meta).slice(0, 400)}`);
  }
}
console.log(`\n${shown} sesiones (${rows.length} eventos) desde hace ${desde}.`);

// Rewrites the catalog in config/queries/*.sql to match the deployment's catalog
// before the app builds, so the analytics plugin reads the right workspace's
// tables. Resolution mirrors app/server/catalog.ts: COMPASS_CATALOG env, else a
// per-workspace map keyed on DATABRICKS_HOST, else the main default
// (a no-op for the committed queries). Schema: COMPASS_SCHEMA / HOST_SCHEMA, else lakehouse_compass.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const HOST_CATALOG = {
  // 'my-workspace.cloud.databricks.com': 'my_catalog',
};

const HOST_SCHEMA = {
  // 'my-workspace.cloud.databricks.com': 'my_schema',
};

function resolveSchema() {
  if (process.env.COMPASS_SCHEMA) return process.env.COMPASS_SCHEMA;
  const host = process.env.DATABRICKS_HOST || '';
  for (const [needle, sch] of Object.entries(HOST_SCHEMA)) {
    if (host.includes(needle)) return sch;
  }
  return 'lakehouse_compass';
}

const q = (id) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(id) ? id : `\`${id.replace(/`/g, '``')}\``);

function resolveCatalog() {
  if (process.env.COMPASS_CATALOG) return process.env.COMPASS_CATALOG;
  const host = process.env.DATABRICKS_HOST || '';
  for (const [needle, cat] of Object.entries(HOST_CATALOG)) {
    if (host.includes(needle)) return cat;
  }
  return 'main';
}

const cat = resolveCatalog();
const sch = resolveSchema();
if (cat === 'main' && sch === 'lakehouse_compass') {
  console.log('[compass] catalog=main (default) — queries unchanged');
} else {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'queries');
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.sql')) continue;
    const p = join(dir, f);
    const src = readFileSync(p, 'utf8');
    const out = src.replaceAll('main.lakehouse_compass', `${q(cat)}.${q(sch)}`);
    if (out !== src) { writeFileSync(p, out); n++; }
  }
  console.log(`[compass] resolved ${n} query file(s) to ${q(cat)}.${q(sch)}`);
}

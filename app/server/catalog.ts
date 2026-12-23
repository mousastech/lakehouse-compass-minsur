// Single source of truth for the catalog/schema the app reads. Parameterized so
// Compass can run in any workspace. Resolution order:
//   1. COMPASS_CATALOG env (explicit override), else
//   2. a per-workspace mapping keyed on DATABRICKS_HOST (Databricks Apps inject it),
//   3. the main default.
// Databricks Apps env comes only from app.yaml (static/shared), so the host map is
// how the catalog varies per deployment without editing app.yaml. Add a workspace
// by adding one entry here (or set COMPASS_CATALOG).
const HOST_CATALOG: Record<string, string> = {
  // 'my-workspace.cloud.databricks.com': 'my_catalog',
};

// Schema defaults to lakehouse_compass; override per workspace here or via COMPASS_SCHEMA.
const HOST_SCHEMA: Record<string, string> = {
  // 'my-workspace.cloud.databricks.com': 'my_schema',
};

function resolveCatalog(): string {
  if (process.env.COMPASS_CATALOG) return process.env.COMPASS_CATALOG;
  const host = process.env.DATABRICKS_HOST || '';
  for (const [needle, cat] of Object.entries(HOST_CATALOG)) {
    if (host.includes(needle)) return cat;
  }
  return 'main';
}

function resolveSchema(): string {
  if (process.env.COMPASS_SCHEMA) return process.env.COMPASS_SCHEMA;
  const host = process.env.DATABRICKS_HOST || '';
  for (const [needle, sch] of Object.entries(HOST_SCHEMA)) {
    if (host.includes(needle)) return sch;
  }
  return 'lakehouse_compass';
}

// Backtick identifiers that are not plain [A-Za-z_][A-Za-z0-9_]* (e.g. catalogs starting with digits).
const q = (id: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(id) ? id : `\`${id.replace(/`/g, '``')}\``);

const CATALOG = resolveCatalog();
const SCHEMA = resolveSchema();

export const CAT = `${q(CATALOG)}.${q(SCHEMA)}`;
export const REPORTS_PREFIX = `/Volumes/${CATALOG}/${SCHEMA}/reports/`;

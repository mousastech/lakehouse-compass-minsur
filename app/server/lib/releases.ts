import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { runSql } from './dbx';
import { CAT } from '../catalog';

/** Release notes (app/releases.json) + automatic deploy log (app_deploys table).
 * Every deploy rebuilds the app, so the build time of dist/server.js identifies a
 * deploy; on startup the server records (version, build_time) once. */
const root = process.cwd();

export function appVersion(): string {
  try {
    return String(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version || '');
  } catch {
    return '';
  }
}

function buildTime(): string {
  for (const f of ['dist/server.js', 'package.json']) {
    try {
      return statSync(path.join(root, f)).mtime.toISOString();
    } catch {
      /* next */
    }
  }
  return '';
}

export function releaseNotes(): unknown[] {
  try {
    return (JSON.parse(readFileSync(path.join(root, 'releases.json'), 'utf8')).releases as unknown[]) || [];
  } catch {
    return [];
  }
}

export async function recordDeploy(): Promise<void> {
  const version = appVersion();
  const built = buildTime();
  try {
    const seen = await runSql(`SELECT 1 FROM ${CAT}.app_deploys WHERE version = :v AND build_time = :b LIMIT 1`, [
      { name: 'v', value: version },
      { name: 'b', value: built },
    ]);
    if (seen.length) return;
    await runSql(
      `INSERT INTO ${CAT}.app_deploys (version, build_time, started_at, app_name, workspace_id) VALUES (:v, :b, :s, :a, :w)`,
      [
        { name: 'v', value: version },
        { name: 'b', value: built },
        { name: 's', value: new Date().toISOString() },
        { name: 'a', value: process.env.DATABRICKS_APP_NAME || 'lakehouse-compass' },
        { name: 'w', value: process.env.DATABRICKS_WORKSPACE_ID || '' },
      ],
    );
    console.log(`[compass] deploy recorded: v${version} built ${built}`);
  } catch (e) {
    // Table is created by the scan job (app tables); until then deploys are not logged.
    console.log(`[compass] deploy log unavailable: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);
  }
}

export async function deployHistory(): Promise<Record<string, unknown>[]> {
  try {
    return await runSql(`SELECT version, build_time, started_at FROM ${CAT}.app_deploys ORDER BY build_time DESC LIMIT 100`);
  } catch {
    return [];
  }
}

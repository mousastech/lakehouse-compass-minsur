import type { Application, Request, Response } from 'express';
import { runSql, type SqlParam } from '../lib/dbx';
import { CAT } from '../catalog';
import { userEmail } from '../agent/agent-routes';
import { isAdmin } from '../lib/admins';
import { existingFindingIds, insertChange, type Fix } from './domain-routes';

// Storage hygiene (D26) — turn the scan's deterministic SQL drafts into ProposedChanges.
//   kind 'quarantine'              : one change per unread / idle table (tag compass_quarantine)
//   kind 'predictive_optimization' : one change per schema, one ALTER per table with PO off
//   kind 'bloat'                   : one change per table (deletion vectors + VACUUM)       — STO-004
//   kind 'liquid_clustering'       : one change per table (CREATE OR REPLACE … CLUSTER BY)   — STO-005
// The SQL and rollback come from storage_tables (written by the scan); nothing is executed.

interface AppKitServer {
  server: { extend(fn: (app: Application) => void): void };
}

const KINDS = new Set(['quarantine', 'predictive_optimization', 'bloat', 'liquid_clustering']);
const MAX_TABLES = 25; // quarantine drafts per request
const MAX_PER_SCHEMA = 50; // PO statements per schema change

function wsParam(v: unknown): string {
  return typeof v === 'string' && /^[0-9]+$/.test(v) ? v : '';
}
function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 240);
}

const STEPS: Record<string, string> = {
  quarantine:
    '1. Confirm with the UC owner (and the producer job owner) that nothing reads the table outside Unity Catalog lineage. ' +
    '2. Run the SQL as an owner of the table: it only adds a tag — no data or grant changes. ' +
    '3. After the agreed quarantine period with no complaints, pause the producer and archive or drop the table.',
  predictive_optimization:
    '1. Check that no scheduled OPTIMIZE / VACUUM job already maintains these tables (it becomes redundant). ' +
    '2. Run the SQL as an owner of the tables (or with MANAGE). 3. Re-run the Compass scan: STO-003 drops for the schema.',
  bloat:
    '1. Check which jobs MERGE/UPDATE the table and that readers run a DBR with deletion-vector support. ' +
    '2. Agree the time-travel window the business needs (VACUUM removes older versions for good). ' +
    '3. Run the SQL as an owner; with Predictive Optimization on, later VACUUMs run by themselves.',
  liquid_clustering:
    '1. Note the current version (DESCRIBE HISTORY) and copy grants, comments and constraints. ' +
    '2. Pause writers, run the rewrite in a maintenance window (one full read + write of the table). ' +
    '3. Resume writers; re-run the scan. Rollback: RESTORE TABLE … TO VERSION AS OF the version you noted.',
};

interface StoredFix { kind: string; code: string; rollback: string }
function fixesOf(r: Record<string, unknown>, kind: string): StoredFix | null {
  try {
    const list = JSON.parse(String(r.fixes_json || '[]')) as StoredFix[];
    const hit = list.find((f) => f.kind === kind);
    if (hit) return hit;
  } catch {
    /* older scans: single fix columns */
  }
  return String(r.fix_kind || '') === kind ? { kind, code: String(r.fix_code), rollback: String(r.rollback) } : null;
}

export function setupStorageRoutes(appkit: AppKitServer): void {
  appkit.server.extend((app) => {
    app.post('/api/storage/propose', async (req: Request, res: Response) => {
      try {
        const body = (req.body || {}) as { ws?: string; kind?: string; targets?: unknown };
        const ws = wsParam(body.ws);
        const kind = typeof body.kind === 'string' && KINDS.has(body.kind) ? body.kind : '';
        const targets = (Array.isArray(body.targets) ? body.targets : []).map(String).filter((x) => x.split('.').length === 3);
        if (!ws || !kind) {
          res.status(400).json({ error: 'ws and kind (quarantine | predictive_optimization) required' });
          return;
        }
        const who = userEmail(req);
        if (!(await isAdmin(who))) {
          res.status(403).json({ error: `Drafting fixes is limited to Compass administrators. ${who} is not one — ask an administrator to add you in Settings.` });
          return;
        }
        const p: SqlParam[] = [{ name: 'ws', value: ws }, { name: 'k', value: kind }];
        const tf = targets.slice(0, 200);
        tf.forEach((v, i) => p.push({ name: `t${i}`, value: v }));
        const rows = await runSql(
          `WITH latest AS (SELECT MAX(scan_id) AS scan_id FROM ${CAT}.storage_tables WHERE workspace_id = :ws)
           SELECT t.catalog, t.\`schema\`, t.\`table\`, t.status, t.flags, t.active_gb, t.producer, t.uc_owner, t.steward,
                  t.fix_kind, t.fix_code, t.rollback, t.fixes_json
           FROM ${CAT}.storage_tables t JOIN latest l ON t.scan_id = l.scan_id
           WHERE t.workspace_id = :ws AND array_contains(split(t.fix_kind, ','), :k)
             ${tf.length ? `AND concat_ws('.', t.catalog, t.\`schema\`, t.\`table\`) IN (${tf.map((_, i) => `:t${i}`).join(', ')})` : ''}
           ORDER BY coalesce(t.savings_usd_month, t.producer_usd_month, 0) DESC, coalesce(t.active_gb, 0) DESC
           LIMIT 2000`,
          p
        );
        if (!rows.length) {
          res.json({ proposed: 0, skipped: 0, change_ids: [], note: 'Nothing to draft for this kind in the latest scan.' });
          return;
        }

        const drafts: { ruleId: string; fid: string; fix: Fix }[] = [];
        const META: Record<string, { rule: string; title: string; blast: string; conf: string }> = {
          bloat: { rule: 'STO-004', title: 'Reclaim time-travel / vacuumable storage on', blast: 'Medium — VACUUM permanently removes versions older than the retention window', conf: 'MEDIUM' },
          liquid_clustering: { rule: 'STO-005', title: 'Move to liquid clustering:', blast: 'High — rewrites the whole table once; writers must pause during the rewrite', conf: 'LOW' },
        };
        if (kind === 'bloat' || kind === 'liquid_clustering') {
          const m = META[kind];
          for (const r of rows.slice(0, MAX_TABLES)) {
            const fx = fixesOf(r, kind);
            if (!fx) continue;
            const fq = `${r.catalog}.${r.schema}.${r.table}`;
            drafts.push({
              ruleId: m.rule,
              fid: `storage:${kind}:${fq}`,
              fix: { target: fq, title: `${m.title} ${fq}`, code: fx.code, rollback: fx.rollback, blast_radius: m.blast, confidence: m.conf,
                note: `UC owner ${r.uc_owner || '—'}${r.active_gb != null ? `, ${Number(r.active_gb).toFixed(1)} GB active` : ''}.` },
            });
          }
        } else if (kind === 'quarantine') {
          for (const r of rows.slice(0, MAX_TABLES)) {
            const fx = fixesOf(r, kind);
            if (!fx) continue;
            const fq = `${r.catalog}.${r.schema}.${r.table}`;
            const flags = String(r.flags || '');
            const ruleId = flags.includes('STO-001') ? 'STO-001' : 'STO-002';
            drafts.push({
              ruleId,
              fid: `storage:quarantine:${fq}`,
              fix: {
                target: fq,
                title: `Quarantine ${ruleId === 'STO-001' ? 'unread' : 'idle'} table ${fq}`,
                code: fx.code,
                rollback: fx.rollback,
                blast_radius: 'Low — adds one tag; data, grants and the producer are untouched',
                confidence: ruleId === 'STO-001' ? 'MEDIUM' : 'HIGH',
                note: `UC owner ${r.uc_owner || '—'}${r.steward ? `, steward ${r.steward}` : ', no steward'}${r.producer ? `, written by ${r.producer}` : ''}. Lineage does not see direct storage-path reads.`,
              },
            });
          }
        } else {
          const bySchema = new Map<string, Record<string, unknown>[]>();
          for (const r of rows) {
            const k = `${r.catalog}.${r.schema}`;
            bySchema.set(k, [...(bySchema.get(k) || []), r]);
          }
          for (const [schema, list] of bySchema) {
            const part = list.slice(0, MAX_PER_SCHEMA).map((r) => fixesOf(r, kind)).filter((f): f is StoredFix => !!f);
            if (!part.length) continue;
            drafts.push({
              ruleId: 'STO-003',
              fid: `storage:po:${schema}`,
              fix: {
                target: schema,
                title: `Enable Predictive Optimization on ${part.length} table(s) in ${schema}`,
                code: part.map((f) => f.code).join('\n'),
                rollback: part.map((f) => f.rollback).join('\n'),
                blast_radius: 'Low — PO runs OPTIMIZE / VACUUM / ANALYZE in the background, billed as serverless',
                confidence: 'HIGH',
                note: list.length > part.length ? `${list.length - part.length} more table(s) in this schema: run the proposal again after applying.` : undefined,
              },
            });
          }
        }

        const already = await existingFindingIds(ws, drafts.map((d) => d.fid));
        const created: string[] = [];
        let skipped = 0;
        for (const [n, d] of drafts.entries()) {
          if (already.has(d.fid)) {
            skipped += 1;
            continue;
          }
          created.push(await insertChange(ws, d.ruleId, d.fid, d.fix, who, n, STEPS[kind]));
        }
        res.json({
          proposed: created.length, skipped, change_ids: created,
          previews: drafts.slice(0, 3).map((d) => ({ title: d.fix.title, code: d.fix.code })),
          note: 'Drafts stored as NEEDS_INFO on the Changes screen — Compass never executes them.',
        });
      } catch (e) {
        res.status(500).json({ error: errMsg(e) });
      }
    });
  });
}

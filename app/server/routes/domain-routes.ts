import type { Application, Request, Response } from 'express';
import { runSql, invokeLlm, type SqlParam } from '../lib/dbx';
import { CAT } from '../catalog';
import { userEmail } from '../agent/agent-routes';
import { isAdmin } from '../lib/admins';

// Domain Readiness · increment 2 — turn a failing check into ProposedChanges.
//   mode 'rule' : the scan's deterministic SQL drafts (fix_json: PK/FK, tags, certify,
//                 deprecate, revoke, mask, owner) are stored as-is.
//   mode 'ai'   : the governed LLM drafts table/column descriptions (comments) or a
//                 Metric View over a fact (metric_view) from the column list the scan
//                 saved in the domain graph. Compass then builds the SQL itself.
// Nothing is executed: drafts land on the Changes screen as NEEDS_INFO for a human.

interface AppKitServer {
  server: { extend(fn: (app: Application) => void): void };
}

export interface Fix { target: string; title: string; code: string; rollback: string; blast_radius: string; confidence: string; note?: string }
interface Col { n: string; t: string; c: string }
interface Node { id: string; name: string; kind: string; role: string; comment?: string; cols?: Col[]; described?: boolean }

const MAX_AI_TABLES = 5;
const MAX_AI_FACTS = 3;

const qi = (fq: string) => fq.split('.').map((p) => '`' + p.replace(/`/g, '``') + '`').join('.');
const qc = (c: string) => '`' + c.replace(/`/g, '``') + '`';
/** Databricks SQL string literal (backslash escapes) — only for the *proposed* DDL text. */
const lit = (s: string) => "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
const yq = (s: string) => JSON.stringify(String(s ?? '')); // YAML accepts JSON double-quoted scalars

function wsParam(v: unknown): string {
  return typeof v === 'string' && /^[0-9]+$/.test(v) ? v : '';
}
function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 240);
}
function parseJson<T>(v: unknown, fb: T): T {
  if (v && typeof v === 'object') return v as T;
  try {
    return typeof v === 'string' && v.trim() ? (JSON.parse(v) as T) : fb;
  } catch {
    return fb;
  }
}
function llmText(resp: any): string {
  const content = resp?.choices?.[0]?.message?.content;
  return Array.isArray(content) ? content.map((c: { text?: string }) => c?.text ?? '').join('') : String(content ?? '');
}
function firstJson<T>(text: string): T | null {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try {
    return JSON.parse(text.slice(s, e + 1)) as T;
  } catch {
    return null;
  }
}

const LANG: Record<string, string> = { en: 'English', 'pt-BR': 'Brazilian Portuguese', es: 'Spanish' };

// ---- AI drafts ---------------------------------------------------------------
const COMMENTS_SYSTEM = `You write Unity Catalog descriptions that help Genie (an AI analyst) pick the right table and column.
Rules: describe business meaning, grain and units; name codes/flags and what values mean when obvious from the name;
never invent facts you cannot infer from names, types and existing text — if unsure, say what the column most likely holds
and mark it "(to confirm)". Table description: 1–2 sentences incl. the grain ("one row per ..."). Column: <= 160 chars.
Return ONLY JSON: {"table_comment": "...", "columns": {"<column>": "<comment>", ...}}.`;

async function draftComments(domain: string, node: Node, lang: string): Promise<Fix | null> {
  const cols = (node.cols || []).filter((c) => !c.c);
  const needTable = !(node.comment || '').trim();
  if (!cols.length && !needTable) return null;
  const resp = await invokeLlm({
    messages: [
      { role: 'system', content: COMMENTS_SYSTEM },
      {
        role: 'user',
        content: `Language: ${LANG[lang] || 'the language of the names'}. Business domain: ${domain}.\n` +
          `Table: ${node.id} (role: ${node.role}). Current table description: ${node.comment || '(none)'}.\n` +
          `Columns (name, type, current comment):\n${JSON.stringify((node.cols || []).map((c) => [c.n, c.t, c.c || '']))}\n` +
          `Describe the table${needTable ? '' : ' (keep it, return the current text)'} and ONLY these columns: ${JSON.stringify(cols.map((c) => c.n))}`,
      },
    ],
    max_tokens: 2500,
    temperature: 0,
  });
  const j = firstJson<{ table_comment?: string; columns?: Record<string, string> }>(llmText(resp));
  if (!j) throw new Error(`LLM returned no JSON for ${node.name}`);
  const code: string[] = [];
  const rb: string[] = [];
  if (needTable && j.table_comment) {
    code.push(`COMMENT ON TABLE ${qi(node.id)} IS ${lit(j.table_comment.slice(0, 1000))};`);
    rb.push(`COMMENT ON TABLE ${qi(node.id)} IS NULL;`);
  }
  const known = new Set(cols.map((c) => c.n));
  for (const [col, txt] of Object.entries(j.columns || {})) {
    if (!known.has(col) || !txt) continue; // never touch columns we did not ask about
    code.push(`ALTER TABLE ${qi(node.id)} ALTER COLUMN ${qc(col)} COMMENT ${lit(String(txt).slice(0, 400))};`);
    rb.push(`ALTER TABLE ${qi(node.id)} ALTER COLUMN ${qc(col)} COMMENT '';`);
  }
  if (!code.length) return null;
  return {
    target: node.id,
    title: `Describe ${node.name} (${code.length} statement${code.length > 1 ? 's' : ''}, AI draft)`,
    code: code.join('\n'),
    rollback: rb.join('\n'),
    blast_radius: 'Low — metadata only (comments)',
    confidence: 'MEDIUM',
    note: 'Drafted by the governed LLM from names and types only — the domain owner must confirm items marked "(to confirm)".',
  };
}

const MV_SYSTEM = `You design Unity Catalog Metric Views (YAML 1.1) that Genie uses as the governed KPI definitions.
From a fact table's columns, propose: 3–8 dimensions (dates truncated where useful, categorical keys/attributes) and
3–8 measures (SUM/COUNT/COUNT DISTINCT/AVG over existing numeric or key columns; ratios as expressions of measures are
NOT allowed — write them as SUM(a)/NULLIF(SUM(b),0)). Every expr may reference ONLY the listed column names.
Give each item a business name, a short comment and 2–4 synonyms business users would type.
Return ONLY JSON: {"comment": "...", "dimensions": [{"name","expr","comment","synonyms":[]}], "measures": [same]}.`;

interface MvItem { name: string; expr: string; comment?: string; synonyms?: string[] }

async function draftMetricView(domain: string, node: Node, lang: string): Promise<Fix | null> {
  const cols = node.cols || [];
  if (!cols.length) return null;
  const resp = await invokeLlm({
    messages: [
      { role: 'system', content: MV_SYSTEM },
      {
        role: 'user',
        content: `Language for names/comments/synonyms: ${LANG[lang] || 'the language of the names'}. Domain: ${domain}.\n` +
          `Fact table: ${node.id}. Description: ${node.comment || '(none)'}.\n` +
          `Columns (name, type, comment): ${JSON.stringify(cols.map((c) => [c.n, c.t, c.c || '']))}`,
      },
    ],
    max_tokens: 3000,
    temperature: 0,
  });
  const j = firstJson<{ comment?: string; dimensions?: MvItem[]; measures?: MvItem[] }>(llmText(resp));
  if (!j) throw new Error(`LLM returned no JSON for ${node.name}`);
  const names = cols.map((c) => c.n.toLowerCase());
  // Guardrail: keep only expressions that reference at least one real column and nothing dangerous.
  const ok = (e: string) =>
    !!e && !/[;$]|--|\/\*/.test(e) && names.some((n) => new RegExp(`(^|[^a-z0-9_])${n.replace(/[^a-z0-9_]/g, '')}([^a-z0-9_]|$)`, 'i').test(e));
  const dims = (j.dimensions || []).filter((d) => d?.name && ok(d.expr)).slice(0, 10);
  const meas = (j.measures || []).filter((m) => m?.name && ok(m.expr)).slice(0, 10);
  if (!meas.length) return null;
  const item = (x: MvItem) =>
    `  - name: ${yq(x.name)}\n    expr: ${yq(x.expr)}\n` +
    (x.comment ? `    comment: ${yq(x.comment)}\n` : '') +
    (x.synonyms?.length ? `    synonyms: [${x.synonyms.slice(0, 6).map(yq).join(', ')}]\n` : '');
  const yaml =
    `version: 1.1\nsource: ${node.id}\n` + (j.comment ? `comment: ${yq(j.comment)}\n` : '') +
    (dims.length ? `dimensions:\n${dims.map(item).join('')}` : '') + `measures:\n${meas.map(item).join('')}`;
  const [cat, sch, tab] = node.id.split('.');
  const mv = `${cat}.${sch}.mv_${tab.replace(/^(fato|fact|fct|f|hecho|hechos)_/i, '')}`;
  return {
    target: mv,
    title: `Create Metric View ${mv.split('.').pop()} over ${node.name} (${meas.length} measures, ${dims.length} dimensions, AI draft)`,
    code: `CREATE OR REPLACE VIEW ${qi(mv)}\nWITH METRICS\nLANGUAGE YAML\nAS $$\n${yaml}$$;`,
    rollback: `DROP VIEW IF EXISTS ${qi(mv)};`,
    blast_radius: 'Low — new view; nothing existing changes',
    confidence: 'LOW',
    note: 'AI draft from column names: validate each measure with the KPI owner, then certify the view.',
  };
}

// ---- persistence ----------------------------------------------------------------
export async function existingFindingIds(ws: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const params: SqlParam[] = [{ name: 'ws', value: ws }, ...ids.map((v, i) => ({ name: `f${i}`, value: v }))];
  const rows = await runSql(
    `SELECT finding_id FROM (
       SELECT finding_id, status, ROW_NUMBER() OVER (PARTITION BY change_id ORDER BY coalesce(decided_at, created_at) DESC) rk
       FROM ${CAT}.proposed_changes WHERE workspace_id = :ws AND finding_id IN (${ids.map((_, i) => `:f${i}`).join(', ')}))
     WHERE rk = 1 AND status <> 'REJECTED'`,
    params
  );
  return new Set(rows.map((r) => String(r.finding_id)));
}

export async function insertChange(ws: string, ruleId: string, findingId: string, f: Fix, who: string, n: number,
  stepsText?: string): Promise<string> {
  const changeId = `pc-${Date.now()}${n}`;
  const steps = (stepsText ?? `1. Review the SQL against the real data and replace any <placeholder>. 2. Run it in the SQL editor as an owner of the object. 3. Re-run the Compass scan to see the layer move.`) + (f.note ? ' Note: ' + f.note : '');
  const vals: Record<string, string | null> = {
    change_id: changeId, finding_id: findingId, rule_id: ruleId, workspace_id: ws, title: f.title, steps,
    code: f.code, rollback: f.rollback, blast_radius: f.blast_radius, confidence: f.confidence, status: 'NEEDS_INFO',
    created_by: who, created_at: new Date().toISOString(),
  };
  const cols = Object.keys(vals);
  await runSql(
    `INSERT INTO ${CAT}.proposed_changes (${cols.join(', ')}, decided_by, decided_at) VALUES (${cols.map((c) => `:${c}`).join(', ')}, NULL, NULL)`,
    cols.map((c) => ({ name: c, value: vals[c] }))
  );
  return changeId;
}

export function setupDomainRoutes(appkit: AppKitServer): void {
  appkit.server.extend((app) => {
    app.post('/api/domain/propose', async (req: Request, res: Response) => {
      try {
        const body = (req.body || {}) as { ws?: string; domain?: string; check_id?: string; mode?: string; targets?: unknown; lang?: string };
        const ws = wsParam(body.ws);
        const domain = typeof body.domain === 'string' ? body.domain.slice(0, 200) : '';
        const checkId = typeof body.check_id === 'string' && /^L[0-5]\.[0-9]$/.test(body.check_id) ? body.check_id : '';
        const mode = body.mode === 'ai' ? 'ai' : 'rule';
        const targets = new Set((Array.isArray(body.targets) ? body.targets : []).map(String));
        const lang = typeof body.lang === 'string' ? body.lang : 'en';
        if (!ws || !domain || !checkId) {
          res.status(400).json({ error: 'ws, domain and check_id required' });
          return;
        }
        const who = userEmail(req);
        if (!(await isAdmin(who))) {
          res.status(403).json({ error: `Drafting fixes is limited to Compass administrators. ${who} is not one — ask an administrator to add you in Settings.` });
          return;
        }
        const p: SqlParam[] = [{ name: 'ws', value: ws }, { name: 'd', value: domain }, { name: 'c', value: checkId }];
        const rows = await runSql(
          `WITH latest AS (SELECT MAX(scan_id) AS scan_id FROM ${CAT}.domain_readiness_checks WHERE workspace_id = :ws AND domain = :d)
           SELECT t.layer, t.fix_kind, t.fix_json, t.evidence_json FROM ${CAT}.domain_readiness_checks t JOIN latest l ON t.scan_id = l.scan_id
           WHERE t.workspace_id = :ws AND t.domain = :d AND t.check_id = :c`,
          p
        );
        if (!rows.length) {
          res.status(404).json({ error: 'Check not found in the latest scan of this domain.' });
          return;
        }
        const r = rows[0];
        const ruleId = `DOM-READY-L${Number(r.layer)}`;
        const kind = String(r.fix_kind || '');
        let fixes: Fix[] = [];
        const errors: string[] = [];

        if (mode === 'rule') {
          fixes = parseJson<Fix[]>(r.fix_json, []);
        } else {
          if (kind !== 'comments' && kind !== 'metric_view') {
            res.status(400).json({ error: `AI drafts are available for descriptions and Metric Views; this check (${kind || 'none'}) uses rule-based fixes.` });
            return;
          }
          const g = await runSql(
            `WITH latest AS (SELECT MAX(scan_id) AS scan_id FROM ${CAT}.domain_readiness_graph WHERE workspace_id = :ws AND domain = :d)
             SELECT t.nodes_json FROM ${CAT}.domain_readiness_graph t JOIN latest l ON t.scan_id = l.scan_id
             WHERE t.workspace_id = :ws AND t.domain = :d`,
            p.slice(0, 2)
          );
          const nodes = parseJson<Node[]>(g[0]?.nodes_json, []);
          const evidence = parseJson<{ object: string }[]>(r.evidence_json, []).map((e) => e.object);
          const wanted = targets.size ? [...targets] : evidence;
          const pick = nodes.filter((n) => n.kind === 'curated' && wanted.includes(n.id) && (n.cols || []).length);
          const max = kind === 'metric_view' ? MAX_AI_FACTS : MAX_AI_TABLES;
          const draft = kind === 'metric_view' ? draftMetricView : draftComments;
          const settled = await Promise.allSettled(pick.slice(0, max).map((n) => draft(domain, n, lang)));
          for (const s of settled) {
            if (s.status === 'fulfilled' && s.value) fixes.push(s.value);
            else if (s.status === 'rejected') errors.push(errMsg(s.reason));
          }
        }
        if (targets.size && mode === 'rule') fixes = fixes.filter((f) => targets.has(f.target));
        const fid = (f: Fix) => `${domain}:${checkId}:${f.target}`;
        const already = await existingFindingIds(ws, fixes.map(fid));
        const created: string[] = [];
        let skipped = 0;
        for (const [n, f] of fixes.entries()) {
          if (already.has(fid(f))) {
            skipped += 1;
            continue;
          }
          created.push(await insertChange(ws, ruleId, fid(f), f, who, n));
        }
        res.json({
          proposed: created.length, skipped, change_ids: created, errors,
          previews: fixes.slice(0, 3).map((f) => ({ title: f.title, code: f.code })),
          note: 'Drafts stored as NEEDS_INFO on the Changes screen — Compass never executes them.',
        });
      } catch (e) {
        res.status(500).json({ error: errMsg(e) });
      }
    });
  });
}

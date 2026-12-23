import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runSql, type SqlParam } from '../lib/dbx';

import { CAT } from '../catalog';
import { METRIC_NAMES, compareRows, metricGroups, metricSql } from './metrics';

// Static rule catalog (mirrors packages/compass_core/rules/definitions/*.yaml) for
// get_rule / search_docs — the only place the agent may surface docs URLs.
export const RULE_CATALOG: Record<string, { title: string; severity: string; domain: string; remediation: string; docs: string[] }> = {
  'SEC-014': { title: 'Broad privileges granted to all-account-users groups', severity: 'critical', domain: 'security', remediation: 'REVOKE the broad privilege from `account users`; grant the minimum to specific teams/SPs.', docs: ['https://docs.databricks.com/data-governance/unity-catalog/manage-privileges/'] },
  'SEC-027': { title: 'App/agent service principal holds MANAGE/ALL PRIVILEGES on a catalog', severity: 'critical', domain: 'security', remediation: 'REVOKE ALL PRIVILEGES ON CATALOG; GRANT only USE/SELECT on required schemas.', docs: ['https://docs.databricks.com/data-governance/unity-catalog/manage-privileges/'] },
  'SEC-029': { title: 'Workspace still allows PATs where OAuth is feasible', severity: 'high', domain: 'security', remediation: 'Disable PATs or cap lifetime; migrate integrations to OAuth.', docs: ['https://docs.databricks.com/dev-tools/auth/'] },
  'SEC-030': { title: 'ABAC tagging privileges granted broadly', severity: 'high', domain: 'security', remediation: 'Restrict APPLY TAG / ASSIGN to the data-governance stewardship group.', docs: ['https://docs.databricks.com/data-governance/unity-catalog/tags.html'] },
  'FIN-027': { title: 'Spend without user/team/use-case attribution', severity: 'high', domain: 'finops', remediation: 'Adopt a cost-tag policy; set run-as identities; enable Gateway budgets.', docs: ['https://docs.databricks.com/admin/account-settings/usage.html'] },
  'FIN-104': { title: 'Idle serving endpoint (zero traffic, still billing)', severity: 'medium', domain: 'finops', remediation: 'Scale the endpoint to zero (min_concurrency=0) or delete it if unused.', docs: ['https://docs.databricks.com/machine-learning/model-serving/scale-to-zero.html'] },
  'FIN-101': { title: 'Cluster without (or with loose) auto-termination', severity: 'medium', domain: 'finops', remediation: 'Enable/tighten auto-termination (e.g. 15 min) so the cluster stops when idle.', docs: ['https://docs.databricks.com/compute/clusters-manage.html'] },
  'FIN-102': { title: 'Warehouse auto-stop too loose (classic/PRO)', severity: 'medium', domain: 'finops', remediation: 'Lower the SQL warehouse auto-stop (e.g. to 10 minutes).', docs: ['https://docs.databricks.com/compute/sql-warehouse/warehouse-behavior.html'] },
  'FIN-103': { title: 'Serverless warehouse auto-stop too loose', severity: 'medium', domain: 'finops', remediation: 'Set the serverless warehouse auto-stop to 5 minutes.', docs: ['https://docs.databricks.com/compute/sql-warehouse/warehouse-behavior.html'] },
  'FIN-105': { title: 'Recurring jobs on an all-purpose cluster', severity: 'medium', domain: 'finops', remediation: 'Move recurring jobs to job clusters (jobs compute) to pay the lower rate.', docs: ['https://docs.databricks.com/jobs/compute.html'] },
  'FIN-028': { title: 'Serving endpoints without spend caps', severity: 'high', domain: 'finops', remediation: 'Configure a spend cap/budget via Unity AI Gateway; enable usage tracking.', docs: ['https://docs.databricks.com/ai-gateway/'] },
  'FIN-029': { title: 'Lakebase idle projects or non-scale-to-zero compute', severity: 'medium', domain: 'finops', remediation: 'Enable scale-to-zero; prune idle branches/snapshots.', docs: ['https://docs.databricks.com/oltp/'] },
  'FIN-030': { title: 'Genie consumption without free-allowance attribution', severity: 'medium', domain: 'finops', remediation: 'Attribute Genie usage to named users; review SP-driven Genie traffic.', docs: ['https://docs.databricks.com/genie/'] },
  'AIG-003': { title: 'Endpoints without budget/spend cap; unattributed AI spend', severity: 'high', domain: 'ai_estate', remediation: 'Front with Unity AI Gateway; enable usage tracking + payload logging; set budgets and a spend cap.', docs: ['https://docs.databricks.com/ai-gateway/'] },
  'AIG-004': { title: 'User-facing endpoints without input/output guardrails', severity: 'high', domain: 'ai_estate', remediation: 'Enable input/output guardrails (PII, prompt-injection, content policy) on the Gateway endpoint.', docs: ['https://docs.databricks.com/ai-gateway/guardrails.html'] },
  'GEN-013': { title: 'Genie Agents built on tables without certified metric views', severity: 'medium', domain: 'genie', remediation: 'Define & certify UC metric views for core metrics; add to the Genie Agent.', docs: ['https://docs.databricks.com/genie/'] },
  'LKB-001': { title: 'Native password authentication enabled on Lakebase', severity: 'high', domain: 'lakebase', remediation: 'Disable native password auth; use OAuth tokens rotated by the pool.', docs: ['https://docs.databricks.com/oltp/'] },
  'LKB-002': { title: 'App/agent Lakebase roles with owner/superuser privileges', severity: 'high', domain: 'lakebase', remediation: 'Create a least-privilege role scoped to the app schema (no OWNER/SUPERUSER).', docs: ['https://docs.databricks.com/oltp/'] },
};

type RuleEntry = { title: string; severity: string; domain: string; remediation: string; docs: string[]; description?: string; explainer?: string };

// O1: the full rule catalog + ontology are written by the scan job to the Compass
// schema (rule_catalog / ontology). Read them with a short cache; fall back to the
// static RULE_CATALOG above on installs whose scan has not written them yet.
const TTL_MS = 5 * 60 * 1000;
let ruleCache: { at: number; rules: Record<string, RuleEntry> } | null = null;
let ontoCache: { at: number; summary: string; version: string } | null = null;

const parseList = (v: unknown): string[] => {
  try {
    const x = JSON.parse(String(v ?? '[]'));
    return Array.isArray(x) ? x.map(String) : [];
  } catch {
    return [];
  }
};

export async function loadRuleCatalog(): Promise<Record<string, RuleEntry>> {
  if (ruleCache && Date.now() - ruleCache.at < TTL_MS) return ruleCache.rules;
  try {
    const rows = await runSql(`SELECT rule_id, domain, title, description, severity, remediation, agent_explainer, docs_json FROM ${CAT}.rule_catalog`);
    if (rows.length) {
      const rules: Record<string, RuleEntry> = {};
      for (const r of rows) {
        rules[String(r.rule_id)] = {
          title: String(r.title ?? ''), severity: String(r.severity ?? ''), domain: String(r.domain ?? ''),
          remediation: String(r.remediation ?? ''), docs: parseList(r.docs_json),
          description: String(r.description ?? ''), explainer: String(r.agent_explainer ?? ''),
        };
      }
      ruleCache = { at: Date.now(), rules };
      return rules;
    }
  } catch {
    /* table not there yet → static fallback */
  }
  return RULE_CATALOG;
}

/** Compact ontology summary for the system prompt ('' when not materialized yet). */
export async function loadOntologySummary(): Promise<{ summary: string; version: string }> {
  if (ontoCache && Date.now() - ontoCache.at < TTL_MS) return ontoCache;
  try {
    const rows = await runSql(`SELECT version, summary FROM ${CAT}.ontology LIMIT 1`);
    ontoCache = { at: Date.now(), summary: String(rows[0]?.summary ?? ''), version: String(rows[0]?.version ?? '') };
  } catch {
    ontoCache = { at: Date.now(), summary: '', version: '' };
  }
  return ontoCache;
}

const NAMED_QUERIES = new Set(['scores', 'findings', 'cost_summary', 'compliance', 'capabilities', 'trend', 'reports']);

// Severity → base priority weight (mirrors compass_core scoring intent).
const SEV_WEIGHT: Record<string, number> = { critical: 100, high: 60, medium: 25, low: 8, info: 1 };

// Short WAF pillar labels for plan rationale (client localizes its own copy).
const PILLAR_LABEL: Record<string, string> = {
  operational_excellence: 'Operational Excellence',
  security: 'Security',
  reliability: 'Reliability',
  performance_efficiency: 'Performance Efficiency',
  cost_optimization: 'Cost Optimization',
  data_ai_governance: 'Data & AI Governance',
  interoperability_usability: 'Interoperability & Usability',
};

function toPillars(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string' && v.trim().startsWith('[')) {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p.map(String) : []; } catch { return []; }
  }
  return [];
}

export interface PlanItem {
  rank: number;
  finding_id: string;
  rule_id: string;
  severity: string;
  title: string;
  resource: string;
  priority: number;
  weakest_pillar: string;
  weakest_pillar_score: number | null;
  rationale: string;
  remediation: string;
}

/**
 * Deterministic remediation triage: rank open findings by severity, boosted by
 * how weak the Well-Architected pillar(s) they touch are (a critical on the
 * weakest pillar tops the list). Read-only — the advisor's prioritized plan.
 */
export async function buildRemediationPlan(ws: string): Promise<PlanItem[]> {
  const w = wsSafe(ws);
  const wc = w ? `AND t.workspace_id='${w}'` : '';
  const findings = await runSql(
    `SELECT t.finding_id, t.rule_id, t.domain, t.severity, t.title, t.resource, t.waf_pillars ` +
    `FROM ${CAT}.findings t WHERE t.scan_id=${latest('findings', ws)} ${wc} AND t.status='open'`
  );
  const wafRows = await runSql(
    `SELECT t.pillar, t.score FROM ${CAT}.waf_scores t WHERE t.scan_id=${latest('waf_scores', ws)} ${wc}`
  );
  const pillarScore = new Map<string, number>();
  for (const r of wafRows as Record<string, unknown>[]) pillarScore.set(String(r.pillar), Number(r.score));

  const items = (findings as Record<string, unknown>[]).map((f) => {
    const sev = String(f.severity || '').toLowerCase();
    const sevW = SEV_WEIGHT[sev] ?? 1;
    let weakest = 101;
    let weakestPillar = '';
    for (const p of toPillars(f.waf_pillars)) {
      const s = pillarScore.get(p);
      if (s !== undefined && s < weakest) { weakest = s; weakestPillar = p; }
    }
    const hasPillar = weakestPillar !== '';
    const pressure = hasPillar ? (100 - weakest) / 100 : 0; // 0..1
    const priority = Math.round(sevW + pressure * 40);
    const rule = RULE_CATALOG[String(f.rule_id)];
    const sevLabel = sev.charAt(0).toUpperCase() + sev.slice(1);
    const rationale = hasPillar
      ? `${sevLabel} severity; weakest pillar ${PILLAR_LABEL[weakestPillar] || weakestPillar} (${weakest}).`
      : `${sevLabel} severity.`;
    return {
      finding_id: String(f.finding_id), rule_id: String(f.rule_id), severity: sev,
      title: String(f.title || ''), resource: String(f.resource || ''),
      priority, weakest_pillar: weakestPillar, weakest_pillar_score: hasPillar ? weakest : null,
      rationale, remediation: rule?.remediation || '',
    };
  });
  items.sort((a, b) => b.priority - a.priority);
  return items.map((it, i) => ({ rank: i + 1, ...it }));
}

/**
 * Draft a ProposedChange for a finding and persist it for human approval.
 * Shared by the agent's draft_proposed_change tool and the one-click draft
 * endpoint. Never executes anything.
 */
export async function draftChange(findingId: string, user: string, ws: string): Promise<Record<string, unknown>> {
  const w = wsSafe(ws);
  if (!ID_RE.test(String(findingId || ''))) return { error: 'invalid finding_id' };
  const found = await runSql(`SELECT finding_id, rule_id, title, resource, remediation, workspace_id FROM ${CAT}.findings t WHERE t.finding_id = :fid LIMIT 1`, [{ name: 'fid', value: findingId }]);
  let f: Record<string, string>;
  if (found.length) {
    f = found[0] as Record<string, string>;
  } else {
    // Fallback: the id may be a FinOps recommendation (not a diagnostic finding).
    // Draft from its own why/how so the /changes approval flow works identically.
    const rec = await runSql(`SELECT recommendation_id, rule_id, rule_title AS title, resource_name AS resource, how AS remediation, workspace_id FROM ${CAT}.finops_recommendations t WHERE t.recommendation_id = :fid LIMIT 1`, [{ name: 'fid', value: findingId }]);
    if (!rec.length) return { error: 'finding not found' };
    f = rec[0] as Record<string, string>;
  }
  const rule = RULE_CATALOG[f.rule_id] || { remediation: String(f.remediation || ''), title: String(f.title || '') };
  const changeId = `pc-${Date.now()}`;
  const steps = `1. Review ${f.rule_id} on ${f.resource}. 2. ${rule.remediation} 3. Re-run the Compass scan to verify resolution.`;
  const code = String(rule.remediation || f.remediation || '');
  const rollback = 'Re-apply the previous grant/config if the change causes access regressions.';
  const blast = f.rule_id.startsWith('SEC') ? 'High — affects access control' : 'Medium';
  const b = new Binds();
  const vals = [changeId, findingId, String(f.rule_id), String(f.workspace_id || w), 'Remediate ' + f.rule_id, steps, code, rollback, blast, 'MEDIUM', 'NEEDS_INFO', user, new Date().toISOString()].map((v) => b.bind(v));
  await runSql(`INSERT INTO ${CAT}.proposed_changes VALUES (${vals.join(',')},NULL,NULL)`, b.list);
  return { change_id: changeId, finding_id: findingId, rule_id: f.rule_id, status: 'NEEDS_INFO', steps, rollback, blast_radius: blast, note: 'Draft stored for human approval — Compass never executes changes.' };
}

function wsSafe(ws: string): string {
  return /^[0-9]+$/.test(ws) ? ws : '';
}
// Ids accepted from callers (finding / recommendation / control ids). Anything else is rejected.
const ID_RE = /^[A-Za-z0-9_.:\-]{1,128}$/;
/** Collects named parameters for runSql — values are never interpolated into SQL text. */
class Binds {
  list: SqlParam[] = [];
  bind(v: unknown): string {
    const name = `p${this.list.length}`;
    this.list.push({ name, value: String(v) });
    return `:${name}`;
  }
}
function latest(table: string, ws: string): string {
  const w = wsSafe(ws);
  const lclause = w ? `WHERE workspace_id='${w}'` : '';
  return `(SELECT MAX(scan_id) FROM ${CAT}.${table} ${lclause})`;
}

// ---- OpenAI-format tool specs (all read-only; draft_proposed_change writes only to proposed_changes) ----
const BASE_TOOL_SPECS = [
  { type: 'function', function: { name: 'get_findings', description: 'List findings for the selected workspace, optionally filtered by domain or severity.', parameters: { type: 'object', properties: { domain: { type: 'string' }, severity: { type: 'string' } } } } },
  { type: 'function', function: { name: 'get_finding', description: 'Get one finding by finding_id.', parameters: { type: 'object', properties: { finding_id: { type: 'string' } }, required: ['finding_id'] } } },
  { type: 'function', function: { name: 'get_rule', description: 'Get a rule definition (title, severity, remediation, docs) by rule_id.', parameters: { type: 'object', properties: { rule_id: { type: 'string' } }, required: ['rule_id'] } } },
  { type: 'function', function: { name: 'list_rules', description: 'List every rule Compass evaluates (id, domain, severity, title), optionally for one domain. Use to explain what Compass checks or to find the rule behind a topic.', parameters: { type: 'object', properties: { domain: { type: 'string' } } } } },
  { type: 'function', function: { name: 'describe_ontology', description: 'Return the Compass platform ontology: entities (and the table each lives in), relations, governed metrics and multilingual synonyms. Call it to map the user\'s words to Compass concepts before choosing other tools.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_scores', description: 'Get overall + per-domain scores and coverage for the selected workspace.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_capabilities', description: 'Get capability availability (AVAILABLE/NOT_AVAILABLE) for the selected workspace.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_cost_summary', description: 'Get cost by product (and unattributed share) for the selected workspace.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_compliance', description: 'Get dbx-security-best-practices control statuses for the selected workspace.', parameters: { type: 'object', properties: { framework: { type: 'string' } } } } },
  { type: 'function', function: { name: 'get_finops_recommendations', description: 'List dollarized, NBA-ranked FinOps cost recommendations for the selected workspace: each has a savings band (low/point/high), a confidence tier (high/medium/low), a savings status (bookable/estimated/advisory), effort and priority. Use for "how do I cut cost" / "what should I fix to save money" and to draft a change on a recommendation_id.', parameters: { type: 'object', properties: { status: { type: 'string' } } } } },
  { type: 'function', function: { name: 'run_named_query', description: 'Run a whitelisted named query (scores, findings, cost_summary, compliance, capabilities, trend, reports) for the selected workspace.', parameters: { type: 'object', properties: { query_id: { type: 'string' } }, required: ['query_id'] } } },
  { type: 'function', function: { name: 'propose_remediation_plan', description: 'Return a prioritized remediation plan for the selected workspace: open findings ranked by severity and how weak the Well-Architected pillar they touch is. Use this to triage what to fix first.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'draft_proposed_change', description: 'Draft a ProposedChange (steps, code, rollback, blast radius) for a finding and persist it for human approval. Never executes.', parameters: { type: 'object', properties: { finding_id: { type: 'string' } }, required: ['finding_id'] } } },
  { type: 'function', function: { name: 'search_docs', description: 'Return Databricks docs URLs from the rule catalog and WAF controls matching a topic.', parameters: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] } } },
  { type: 'function', function: { name: 'get_waf_control', description: 'Get one Well-Architected control by control_id (e.g. CO-ATTR-01): pillar, principle, title, severity, status, remediation, doc_url and mapped rule_id.', parameters: { type: 'object', properties: { control_id: { type: 'string' } }, required: ['control_id'] } } },
  { type: 'function', function: { name: 'get_waf_controls', description: 'List Well-Architected controls for the selected workspace at the latest scan, optionally filtered by pillar and/or status (pass, gap, attestation). Use for "how do I improve <pillar>" / control-gap questions.', parameters: { type: 'object', properties: { pillar: { type: 'string' }, status: { type: 'string' } } } } },
  { type: 'function', function: { name: 'get_waf_pillars', description: 'Get per-pillar Well-Architected band scores (score + controls total/measured/passed + low/high band) for the selected workspace. Use for pillar-level context.', parameters: { type: 'object', properties: {} } } },
];

// Tools that read workspace-scoped data accept an optional `workspace` (id, name or
// environment word like "prod" / "dev"); catalog-level tools do not need it.
const NO_WORKSPACE_ARG = new Set(['compare', 'get_rule', 'list_rules', 'describe_ontology', 'list_workspaces', 'get_finding', 'draft_proposed_change']);
const WORKSPACE_ARG = {
  type: 'string',
  description: 'Optional: workspace to query instead of the selected one — a workspace id, name, environment (prod, dev, non-prod, staging) or "all". Call list_workspaces to see them.',
};

export const TOOL_SPECS = [
  { type: 'function', function: { name: 'metric', description: `Governed platform metric (pre-defined SQL — never write SQL yourself). Names: ${METRIC_NAMES.join(', ')}. Optional group_by per metric: spend_30d [${metricGroups('spend_30d').join('|')}], photon_premium [${metricGroups('photon_premium').join('|')}], open_findings [${metricGroups('open_findings').join('|')}], savings_bookable [${metricGroups('savings_bookable').join('|')}]. Results always carry workspace_id; workspace="all" returns one row per workspace. Costs are Databricks list price.`, parameters: { type: 'object', properties: { name: { type: 'string', enum: [...METRIC_NAMES] }, group_by: { type: 'string' } }, required: ['name'] } } },
  { type: 'function', function: { name: 'compare', description: 'Compare one governed metric between two workspaces (e.g. dev vs prod): returns a, b and delta (b − a) per field, per group when group_by is set. workspace_a / workspace_b accept ids, names or environments (prod, dev, non-prod).', parameters: { type: 'object', properties: { name: { type: 'string', enum: [...METRIC_NAMES] }, workspace_a: { type: 'string' }, workspace_b: { type: 'string' }, group_by: { type: 'string' } }, required: ['name', 'workspace_a', 'workspace_b'] } } },
  { type: 'function', function: { name: 'find', description: 'Find entities in the Compass platform graph (ontology): entity_type one of Workspace, Identity, Cluster, Warehouse, ClusterPolicy, GenieSpace, ServingEndpoint, Table, Catalog, Job, Pipeline, Notebook, App, Product, Recommendation, Rule, Finding; optional text matched in name / id / attributes (e.g. "LIGHT", a user email, "unread"). Use it to locate the entity before neighbors.', parameters: { type: 'object', properties: { entity_type: { type: 'string' }, text: { type: 'string' } }, required: ['entity_type'] } } },
  { type: 'function', function: { name: 'neighbors', description: 'Walk one hop in the Compass platform graph from an entity (id or exact name): returns related entities with the relation, direction and weight (USD for spendsOn / billedAs). Relations: owns, spendsOn, billedAs, about (finding → asset), instanceOf (finding → rule), produces (job → table), in / boundTo / memberOf, targets / from (recommendation). Chain calls to answer cross-entity questions, e.g. finding → about → cluster → owns (in) → identity.', parameters: { type: 'object', properties: { entity_type: { type: 'string' }, entity: { type: 'string' }, relation: { type: 'string' } }, required: ['entity_type', 'entity'] } } },
  { type: 'function', function: { name: 'list_workspaces', description: 'List the workspaces Compass scanned: id, name, environment (env_label: prod / non-prod / dev / staging), whether it is the hub, latest scan time, overall score, coverage and finding counts. Call it for any question about environments (prod vs dev) or to compare workspaces.', parameters: { type: 'object', properties: {} } } },
  ...BASE_TOOL_SPECS.map((spec) => {
    const f = (spec as { function: { name: string; parameters?: { properties?: Record<string, unknown> } } }).function;
    if (NO_WORKSPACE_ARG.has(f.name)) return spec;
    return { ...spec, function: { ...f, parameters: { type: 'object', ...(f.parameters || {}), properties: { ...(f.parameters?.properties || {}), workspace: WORKSPACE_ARG } } } };
  }),
];

// Words users use for environments → env_label values written by the scan.
const ENV_WORDS: Record<string, string> = {
  prod: 'prod', production: 'prod', produção: 'prod', producao: 'prod', producción: 'prod', produccion: 'prod', prd: 'prod',
  dev: 'dev', development: 'dev', desenvolvimento: 'dev', desarrollo: 'dev',
  'non-prod': 'non-prod', nonprod: 'non-prod', noprod: 'non-prod', 'não-prod': 'non-prod', 'no-prod': 'non-prod',
  staging: 'staging', hom: 'staging', homologação: 'staging', homologacion: 'staging', qa: 'staging', uat: 'staging',
};

/** Scanned workspaces with their environment, hub flag and latest score. */
export async function listWorkspaces(): Promise<Record<string, unknown>[]> {
  const hub = process.env.DATABRICKS_WORKSPACE_ID || '';
  const rows = await runSql(`
    WITH s AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY generated_at DESC) rn FROM ${CAT}.scan_runs)
    SELECT s.workspace_id, COALESCE(w.workspace_name, s.workspace_name) AS workspace_name, w.env_label,
           s.scan_id AS latest_scan, s.generated_at, s.overall_score, s.coverage_pct, s.total_findings, s.crit, s.high
    FROM s LEFT JOIN ${CAT}.workspaces w ON w.workspace_id = s.workspace_id
    WHERE s.rn = 1 ORDER BY s.generated_at DESC`);
  return rows.map((r) => ({ ...r, is_hub: String(r.workspace_id) === hub }));
}

/** Resolve a user-facing workspace reference (id, name or environment word) to a
 * scanned workspace id; '' = all workspaces. Unknown → error for the model. */
async function resolveWorkspace(ref: string): Promise<{ id: string } | { error: string }> {
  const raw = ref.trim().toLowerCase();
  if (!raw || raw === 'all' || raw === 'todos' || raw === 'account') return { id: '' };
  const list = await listWorkspaces();
  const byId = list.find((r) => String(r.workspace_id) === raw);
  if (byId) return { id: String(byId.workspace_id) };
  const env = ENV_WORDS[raw];
  if (env) {
    const hits = list.filter((r) => String(r.env_label || '') === env || (env === 'dev' && String(r.env_label || '') === 'non-prod'));
    if (hits.length === 1) return { id: String(hits[0].workspace_id) };
    if (hits.length > 1) return { error: `several workspaces are labelled ${env}: ${hits.map((h) => `${h.workspace_name} (${h.workspace_id})`).join(', ')} — pass the id` };
  }
  const byName = list.filter((r) => String(r.workspace_name || '').toLowerCase().includes(raw));
  if (byName.length === 1) return { id: String(byName[0].workspace_id) };
  return { error: `unknown workspace "${ref}". Call list_workspaces for the scanned workspaces and their env_label.` };
}

export async function executeTool(name: string, args: Record<string, unknown>, ws: string, user: string): Promise<unknown> {
  // Any data tool may target another scanned workspace (id, name or env word such
  // as "prod"), overriding the one selected in the UI — e.g. Dev vs Prod questions.
  if (typeof args.workspace === 'string' && args.workspace.trim()) {
    const r = await resolveWorkspace(args.workspace);
    if ('error' in r) return r;
    ws = r.id;
  }
  const w = wsSafe(ws);
  switch (name) {
    case 'get_findings': {
      const b = new Binds();
      const conds = [`t.scan_id=${latest('findings', ws)}`];
      if (w) conds.push(`t.workspace_id='${w}'`);
      if (typeof args.domain === 'string') conds.push(`t.domain=${b.bind(args.domain)}`);
      if (typeof args.severity === 'string') conds.push(`t.severity=${b.bind(args.severity)}`);
      return runSql(`SELECT t.finding_id, t.rule_id, t.domain, t.severity, t.title, t.resource, t.status FROM ${CAT}.findings t WHERE ${conds.join(' AND ')} ORDER BY t.rule_id`, b.list);
    }
    case 'get_finding':
      return runSql(`SELECT t.finding_id, t.rule_id, t.domain, t.severity, t.title, t.resource, t.status, t.evidence_json, t.remediation, t.framework_controls FROM ${CAT}.findings t WHERE t.finding_id = :fid LIMIT 1`, [{ name: 'fid', value: String(args.finding_id ?? '') }]);
    case 'get_rule': {
      const r = (await loadRuleCatalog())[String(args.rule_id)];
      return r ? { rule_id: args.rule_id, ...r } : { error: 'unknown rule_id' };
    }
    case 'list_workspaces':
      return listWorkspaces();
    case 'find': {
      // Ontology graph (O3): instances of an entity type, optionally matching text in
      // the name/id/attributes, at the latest scan of each (or the selected) workspace.
      const type = String(args.entity_type || '');
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      const b = new Binds();
      const conds = [`t.entity_type = ${b.bind(type)}`];
      if (text) {
        const like = b.bind(`%${text.toLowerCase()}%`);
        conds.push(`(LOWER(t.name) LIKE ${like} OR LOWER(t.entity_id) LIKE ${like} OR LOWER(t.attrs_json) LIKE ${like})`);
      }
      return runSql(`SELECT t.workspace_id, t.entity_type, t.entity_id, t.name, t.attrs_json
        FROM ${CAT}.ont_entities t JOIN (SELECT workspace_id AS lw, MAX(scan_id) AS ls FROM ${CAT}.ont_entities GROUP BY 1) l
          ON t.workspace_id = l.lw AND t.scan_id = l.ls
        WHERE ${conds.join(' AND ')}${w ? ` AND t.workspace_id = '${w}'` : ''} ORDER BY t.name LIMIT 50`, b.list);
    }
    case 'neighbors': {
      // One hop in the graph from an entity (by id or exact name), both directions,
      // optionally restricted to a relation. Returns the related entities + edge weight.
      const type = String(args.entity_type || '');
      const ref = String(args.entity || '');
      const rel = typeof args.relation === 'string' && args.relation ? args.relation : '';
      const L = `(SELECT workspace_id AS lw, MAX(scan_id) AS ls FROM ${CAT}.ont_edges GROUP BY 1)`;
      const b = new Binds();
      const pType = b.bind(type);
      const relCond = rel ? ` AND e.rel = ${b.bind(rel)}` : '';
      const wsCond = w ? ` AND e.workspace_id = '${w}'` : '';
      const ids = `(SELECT x.entity_id FROM ${CAT}.ont_entities x WHERE x.entity_type = ${pType}
        AND (x.entity_id = ${b.bind(ref)} OR LOWER(x.name) = ${b.bind(ref.toLowerCase())}))`;
      return runSql(`
        SELECT 'out' AS direction, e.rel, e.dst_type AS other_type, e.dst_id AS other_id, n.name AS other_name, e.weight, e.workspace_id
        FROM ${CAT}.ont_edges e JOIN ${L} l ON e.workspace_id = l.lw AND e.scan_id = l.ls
        LEFT JOIN ${CAT}.ont_entities n ON n.scan_id = e.scan_id AND n.workspace_id = e.workspace_id AND n.entity_type = e.dst_type AND n.entity_id = e.dst_id
        WHERE e.src_type = ${pType} AND e.src_id IN ${ids}${relCond}${wsCond}
        UNION ALL
        SELECT 'in' AS direction, e.rel, e.src_type, e.src_id, n.name, e.weight, e.workspace_id
        FROM ${CAT}.ont_edges e JOIN ${L} l ON e.workspace_id = l.lw AND e.scan_id = l.ls
        LEFT JOIN ${CAT}.ont_entities n ON n.scan_id = e.scan_id AND n.workspace_id = e.workspace_id AND n.entity_type = e.src_type AND n.entity_id = e.src_id
        WHERE e.dst_type = ${pType} AND e.dst_id IN ${ids}${relCond}${wsCond}
        ORDER BY weight DESC NULLS LAST LIMIT 60`, b.list);
    }
    case 'metric': {
      const q = metricSql(String(args.name || ''), w, typeof args.group_by === 'string' ? args.group_by : '');
      if ('error' in q) return q;
      return runSql(q.sql);
    }
    case 'compare': {
      const name = String(args.name || '');
      const g = typeof args.group_by === 'string' ? args.group_by : '';
      const ra = await resolveWorkspace(String(args.workspace_a || ''));
      const rb = await resolveWorkspace(String(args.workspace_b || ''));
      if ('error' in ra) return ra;
      if ('error' in rb) return rb;
      if (!ra.id || !rb.id) return { error: 'compare needs two specific workspaces (ids, names or environments such as dev and prod)' };
      const qa = metricSql(name, ra.id, g);
      const qb = metricSql(name, rb.id, g);
      if ('error' in qa) return qa;
      if ('error' in qb) return qb;
      const [a, b] = await Promise.all([runSql(qa.sql), runSql(qb.sql)]);
      return { metric: name, workspace_a: ra.id, workspace_b: rb.id, group_by: g || null, rows: compareRows(a, b, g) };
    }
    case 'list_rules': {
      const cat = await loadRuleCatalog();
      const d = typeof args.domain === 'string' ? args.domain : '';
      return Object.entries(cat)
        .filter(([, r]) => !d || r.domain === d)
        .map(([id, r]) => ({ rule_id: id, domain: r.domain, severity: r.severity, title: r.title }));
    }
    case 'describe_ontology': {
      const o = await loadOntologySummary();
      return o.summary ? { version: o.version, ontology: o.summary } : { error: 'ontology not materialized yet — run a scan' };
    }
    case 'get_scores':
      return runSql(`SELECT t.domain, t.weight, t.score, t.findings, t.critical_findings, t.is_overall, t.coverage_pct FROM ${CAT}.scores t WHERE t.scan_id=${latest('scores', ws)} ${w ? `AND t.workspace_id='${w}'` : ''}`);
    case 'get_capabilities':
      return runSql(`SELECT t.capability_id, t.source, t.availability FROM ${CAT}.capabilities t WHERE t.scan_id=${latest('capabilities', ws)} ${w ? `AND t.workspace_id='${w}'` : ''}`);
    case 'get_cost_summary':
      return runSql(`SELECT t.product, ROUND(SUM(t.cost_usd),2) AS cost_usd, MAX(CASE WHEN t.identity='(unattributed)' THEN 1 ELSE 0 END) AS has_unattributed FROM ${CAT}.cost_summary t WHERE t.scan_id=${latest('cost_summary', ws)} ${w ? `AND t.workspace_id='${w}'` : ''} GROUP BY t.product ORDER BY cost_usd DESC`);
    case 'get_compliance':
      return runSql(`SELECT t.control_id, t.title, t.category, t.status FROM ${CAT}.compliance_results t WHERE t.scan_id=${latest('compliance_results', ws)} ${w ? `AND t.workspace_id='${w}'` : ''}`);
    case 'get_finops_recommendations': {
      const b = new Binds();
      const conds = [`t.scan_id=${latest('finops_recommendations', ws)}`];
      if (w) conds.push(`t.workspace_id='${w}'`);
      if (typeof args.status === 'string') conds.push(`t.savings_status=${b.bind(args.status)}`);
      return runSql(`SELECT t.recommendation_id, t.rule_id, t.rule_title, t.category, t.resource_type, t.resource_name, t.why, t.how, t.monthly_spend_usd, t.savings_point_usd, t.savings_low_usd, t.savings_high_usd, t.savings_status, t.confidence, t.effort_band, t.priority, t.nba_score FROM ${CAT}.finops_recommendations t WHERE ${conds.join(' AND ')} ORDER BY t.nba_score DESC LIMIT 50`, b.list);
    }
    case 'get_maintenance':
      return [{ note: 'Maintenance tasks are not yet materialized to Delta in this phase.' }];
    case 'run_named_query': {
      const id = String(args.query_id);
      if (!NAMED_QUERIES.has(id)) return { error: 'query not whitelisted' };
      let sqlText: string;
      try {
        sqlText = readFileSync(path.join(process.cwd(), 'config', 'queries', `${id}.sql`), 'utf-8');
      } catch {
        return { error: 'query file not found' };
      }
      // Only :p_ws is substituted, with a validated numeric workspace id.
      sqlText = sqlText.replace(/:p_ws/g, `'${w}'`);
      const rows = await runSql(sqlText);
      return rows.slice(0, 50);
    }
    case 'propose_remediation_plan':
      return (await buildRemediationPlan(ws)).slice(0, 25);
    case 'draft_proposed_change':
      return draftChange(String(args.finding_id), user, ws);
    case 'get_waf_control':
      return runSql(`SELECT t.control_id, t.pillar, t.principle, t.title, t.severity, t.status, t.remediation, t.doc_url, t.rule_id FROM ${CAT}.waf_controls t WHERE t.scan_id=${latest('waf_controls', ws)} ${w ? `AND t.workspace_id='${w}'` : ''} AND t.control_id = :cid LIMIT 1`, [{ name: 'cid', value: String(args.control_id ?? '') }]);
    case 'get_waf_controls': {
      const b = new Binds();
      const conds = [`t.scan_id=${latest('waf_controls', ws)}`];
      if (w) conds.push(`t.workspace_id='${w}'`);
      if (typeof args.pillar === 'string') conds.push(`t.pillar=${b.bind(args.pillar)}`);
      if (typeof args.status === 'string') conds.push(`t.status=${b.bind(args.status)}`);
      return runSql(`SELECT t.control_id, t.pillar, t.principle, t.title, t.severity, t.status, t.remediation, t.doc_url, t.rule_id FROM ${CAT}.waf_controls t WHERE ${conds.join(' AND ')} ORDER BY t.pillar, t.control_id LIMIT 60`, b.list);
    }
    case 'get_waf_pillars':
      return runSql(`SELECT t.pillar, t.score, t.controls_total, t.controls_measured, t.controls_passed, t.low, t.high FROM ${CAT}.waf_scores t WHERE t.scan_id=${latest('waf_scores', ws)} ${w ? `AND t.workspace_id='${w}'` : ''} ORDER BY t.pillar`);
    case 'search_docs': {
      const topic = String(args.topic || '').toLowerCase();
      const ruleHits = Object.entries(await loadRuleCatalog())
        .filter(([id, r]) => (id + ' ' + r.title + ' ' + r.domain + ' ' + (r.description || '')).toLowerCase().includes(topic))
        .flatMap(([id, r]) => r.docs.map((u) => ({ rule_id: id, url: u })));
      let wafHits: { control_id: string; url: string }[] = [];
      if (topic) {
        const rows = await runSql(
          `SELECT t.control_id, t.doc_url FROM ${CAT}.waf_controls t WHERE t.scan_id=${latest('waf_controls', ws)} ${w ? `AND t.workspace_id='${w}'` : ''} AND t.doc_url IS NOT NULL AND t.doc_url<>'' AND (LOWER(t.control_id) LIKE :like OR LOWER(t.title) LIKE :like OR LOWER(t.pillar) LIKE :like OR LOWER(t.principle) LIKE :like) ORDER BY t.pillar, t.control_id LIMIT 8`,
          [{ name: 'like', value: `%${topic}%` }]
        );
        wafHits = (rows as Record<string, unknown>[]).map((r) => ({ control_id: String(r.control_id), url: String(r.doc_url) }));
      }
      const seen = new Set<string>();
      const out: ({ rule_id: string; url: string } | { control_id: string; url: string })[] = [];
      for (const h of [...ruleHits, ...wafHits]) {
        if (seen.has(h.url)) continue;
        seen.add(h.url);
        out.push(h);
        if (out.length >= 8) break;
      }
      return out;
    }
    default:
      return { error: `unknown tool ${name}` };
  }
}

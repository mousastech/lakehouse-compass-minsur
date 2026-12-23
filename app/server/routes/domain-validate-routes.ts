import type { Application, Request, Response } from 'express';
import { runSql, invokeLlm, normHost, type SqlParam } from '../lib/dbx';
import { CAT } from '../catalog';
import { userEmail } from '../agent/agent-routes';
import { isAdmin } from '../lib/admins';

// Domain Readiness · increment 3
//   1. A business question set per domain (expected assets + optional expected SQL).
//   2. Validation in Genie One (or a Genie Agent) AS THE SIGNED-IN USER (OBO): did Genie use
//      the expected / official asset, avoid raw, and return the expected value?
//   3. An AI pilot plan (domain + KPI + 30/60/90 actions by layer).
// Genie and the expected SQL run with the user's forwarded token — the app SP cannot read
// customer data; Compass tables are read/written with the app SP as everywhere else.

interface AppKitServer {
  server: { extend(fn: (app: Application) => void): void };
}
interface Node { id: string; name: string; kind: string; role: string; certified?: boolean; deprecated?: boolean; comment?: string; cols?: { n: string; t: string }[] }
interface Question { qid: string; question: string; expected_assets: string[]; expected_sql: string }
interface Answer { sqls: string[]; assets: string[]; value: string | null; text: string; url: string; error?: string }

const MAX_QUESTIONS = 10;
const GENIE_TIMEOUT_MS = 150_000;

const wsParam = (v: unknown) => (typeof v === 'string' && /^[0-9]+$/.test(v) ? v : '');
const str = (v: unknown, n = 500) => (typeof v === 'string' ? v.slice(0, n) : '');
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const norm = (fq: string) => fq.replace(/`/g, '').trim().toLowerCase();
function parseJson<T>(v: unknown, fb: T): T {
  if (v && typeof v === 'object') return v as T;
  try {
    return typeof v === 'string' && v.trim() ? (JSON.parse(v) as T) : fb;
  } catch {
    return fb;
  }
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
const llmText = (resp: any) => {
  const c = resp?.choices?.[0]?.message?.content;
  return Array.isArray(c) ? c.map((x: { text?: string }) => x?.text ?? '').join('') : String(c ?? '');
};
const LANG: Record<string, string> = { en: 'English', 'pt-BR': 'Brazilian Portuguese', es: 'Spanish' };

function userToken(req: Request): string {
  const t = req.headers['x-forwarded-access-token'];
  return typeof t === 'string' ? t : '';
}

/** Fully-qualified table refs in a SQL text (backticked or bare a.b.c after FROM/JOIN). */
export function tablesInSql(sql: string): string[] {
  const out = new Set<string>();
  const re = /(?:from|join)\s+((?:`[^`]+`|[a-zA-Z0-9_]+)\.(?:`[^`]+`|[a-zA-Z0-9_]+)\.(?:`[^`]+`|[a-zA-Z0-9_]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) out.add(norm(m[1]));
  return [...out];
}

function firstCell(rows: unknown): string | null {
  const r = Array.isArray(rows) ? rows : [];
  const v = Array.isArray(r[0]) ? r[0][0] : null;
  return v == null ? null : String(v);
}

export function valuesMatch(a: string | null, b: string | null): boolean | null {
  if (a == null || b == null) return null;
  const x = Number(String(a).replace(/[, ]/g, ''));
  const y = Number(String(b).replace(/[, ]/g, ''));
  if (Number.isFinite(x) && Number.isFinite(y)) return Math.abs(x - y) <= Math.max(1e-9, Math.abs(y) * 0.01);
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

// ---- Genie One (data-rooms onechat, SSE) --------------------------------------------
async function askGenieOne(token: string, question: string): Promise<Answer> {
  const host = normHost();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), GENIE_TIMEOUT_MS);
  try {
    const r = await fetch(`${host}/api/2.0/data-rooms/tools/onechat/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ input: [{ type: 'message', role: 'user', content: question }], enable_viz: false, source: 'lakehouse_compass' }),
      signal: ctl.signal,
    });
    if (!r.ok) {
      const body = (await r.text()).slice(0, 200);
      if (r.status === 403 && /required scopes/i.test(body)) {
        throw new Error('Genie One does not accept app user tokens in this workspace yet (OAuth scope "genie"). Validate against a Genie Agent instead.');
      }
      throw new Error(`Genie One ${r.status}: ${body}`);
    }
    const raw = await r.text();
    let done: any = null;
    const items: any[] = [];
    for (let line of raw.split('\n')) {
      line = line.trim();
      if (line.startsWith('data:')) line = line.slice(5).trim();
      if (!line.startsWith('{')) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === 'response.done') done = e.response;
        else if (e.item) items.push(e.item);
      } catch {
        /* partial line */
      }
    }
    const output: any[] = done?.output?.length ? done.output : items;
    const sqls: string[] = [];
    const assets = new Set<string>();
    let value: string | null = null;
    let text = '';
    for (const it of output) {
      if (it?.type === 'function_call' && it.name === 'execute_sql_query') {
        const q = it.metadata?.query || parseJson<{ query?: string }>(it.arguments, {}).query || '';
        if (q) {
          sqls.push(q);
          tablesInSql(q).forEach((t) => assets.add(t));
        }
      }
      if (it?.type === 'function_call_output' && it.metadata?.result_data?.preview_rows) {
        value = firstCell(it.metadata.result_data.preview_rows) ?? value;
      }
      if (it?.type === 'message') {
        for (const c of it.content || []) {
          if (c?.type === 'output_text') text = c.text || text;
          for (const a of c?.annotations || []) {
            if (a?.type === 'databricks_asset_citation' && /TABLE|VIEW|METRIC/i.test(String(a.asset_type)) && a.identifier) assets.add(norm(a.identifier));
          }
        }
      }
    }
    const conv = done?.conversation_id || '';
    return { sqls, assets: [...assets], value, text: text.slice(0, 1500), url: conv ? `${host}/one/chat/threads/${conv}` : '' };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Genie Agent (space conversation API) ---------------------------------------------
async function askGenieSpace(token: string, spaceId: string, question: string): Promise<Answer> {
  const host = normHost();
  const h = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const base = `${host}/api/2.0/genie/spaces/${encodeURIComponent(spaceId)}`;
  const st = await fetch(`${base}/start-conversation`, { method: 'POST', headers: h, body: JSON.stringify({ content: question }) });
  if (!st.ok) throw new Error(`Genie Agent ${st.status}: ${(await st.text()).slice(0, 200)}`);
  const { conversation_id: c, message_id: m } = (await st.json()) as any;
  const t0 = Date.now();
  let msg: any = null;
  while (Date.now() - t0 < GENIE_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 2500));
    msg = await (await fetch(`${base}/conversations/${c}/messages/${m}`, { headers: h })).json();
    if (['COMPLETED', 'FAILED', 'CANCELLED', 'QUERY_RESULT_EXPIRED'].includes(msg?.status)) break;
  }
  if (msg?.status !== 'COMPLETED') throw new Error(`Genie Agent status ${msg?.status || 'timeout'}`);
  const sqls: string[] = [];
  let value: string | null = null;
  let text = '';
  for (const a of msg.attachments || []) {
    if (a.query?.query) {
      sqls.push(a.query.query);
      if (value == null && a.attachment_id) {
        const qr = (await (await fetch(`${base}/conversations/${c}/messages/${m}/attachments/${a.attachment_id}/query-result`, { headers: h })).json()) as any;
        value = firstCell(qr?.statement_response?.result?.data_array);
      }
    }
    if (a.text?.content) text = a.text.content;
  }
  return { sqls, assets: [...new Set(sqls.flatMap(tablesInSql))], value, text: text.slice(0, 1500), url: `${host}/genie/rooms/${spaceId}/chats/${c}` };
}

/** Run the question's expected SQL as the user (read-only guard) and return the first cell. */
async function runExpected(token: string, sql: string): Promise<string | null> {
  const s = sql.trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(s) || s.includes(';')) throw new Error('expected SQL must be a single SELECT');
  const host = normHost();
  const r = await fetch(`${host}/api/2.0/sql/statements`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ warehouse_id: process.env.DATABRICKS_WAREHOUSE_ID || '', statement: s, wait_timeout: '50s', row_limit: 5 }),
  });
  const b = (await r.json()) as any;
  if (b?.status?.state !== 'SUCCEEDED') throw new Error(`expected SQL: ${b?.status?.error?.message || b?.message || b?.status?.state}`.slice(0, 200));
  return firstCell(b.result?.data_array);
}

// ---- data access ----------------------------------------------------------------------
async function loadNodes(ws: string, domain: string): Promise<Node[]> {
  const g = await runSql(
    `WITH latest AS (SELECT MAX(scan_id) AS scan_id FROM ${CAT}.domain_readiness_graph WHERE workspace_id = :ws AND domain = :d)
     SELECT t.nodes_json FROM ${CAT}.domain_readiness_graph t JOIN latest l ON t.scan_id = l.scan_id
     WHERE t.workspace_id = :ws AND t.domain = :d`,
    [{ name: 'ws', value: ws }, { name: 'd', value: domain }]
  );
  return parseJson<Node[]>(g[0]?.nodes_json, []);
}

async function loadQuestions(ws: string, domain: string): Promise<Question[]> {
  const rows = await runSql(
    `SELECT qid, question, expected_assets_json, expected_sql FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY qid ORDER BY at DESC) rk FROM ${CAT}.domain_readiness_questions
       WHERE workspace_id = :ws AND domain = :d) WHERE rk = 1 AND NOT coalesce(deleted, false) ORDER BY qid`,
    [{ name: 'ws', value: ws }, { name: 'd', value: domain }]
  );
  return rows.map((r) => ({
    qid: String(r.qid), question: String(r.question ?? ''),
    expected_assets: parseJson<string[]>(r.expected_assets_json, []), expected_sql: String(r.expected_sql ?? ''),
  }));
}

type ColType = 'STRING' | 'INT' | 'DOUBLE' | 'BOOLEAN';
async function insertRows(table: string, cols: string[], rows: Record<string, string | null>[], types: Record<string, ColType> = {}): Promise<void> {
  for (let i = 0; i < rows.length; i += 10) {
    const chunk = rows.slice(i, i + 10);
    const params: SqlParam[] = [];
    const tuples = chunk.map((r, k) =>
      '(' + cols.map((c) => {
        const name = `p${i + k}_${c}`;
        const ty = types[c];
        params.push({ name, value: r[c] ?? null, type: ty === 'BOOLEAN' || !ty ? 'STRING' : ty });
        return types[c] === 'BOOLEAN' ? `CAST(:${name} AS BOOLEAN)` : `:${name}`;
      }).join(', ') + ')'
    );
    await runSql(`INSERT INTO ${CAT}.${table} (${cols.join(', ')}) VALUES ${tuples.join(', ')}`, params);
  }
}

async function requireAdmin(req: Request, res: Response, what: string): Promise<boolean> {
  const who = userEmail(req);
  if (await isAdmin(who)) return true;
  res.status(403).json({ error: `${what} is limited to Compass administrators. ${who} is not one — ask an administrator to add you in Settings.` });
  return false;
}

// ---- validation job (runs after the HTTP response) --------------------------------------
async function runValidation(o: { runId: string; ws: string; domain: string; target: string; spaceId: string; token: string; who: string; questions: Question[]; nodes: Node[] }) {
  const byId = new Map(o.nodes.map((n) => [norm(n.id), n]));
  const COLS = ['run_id', 'workspace_id', 'domain', 'target', 'space_id', 'qid', 'question', 'status', 'used_assets_json', 'sql_text', 'answer',
    'genie_value', 'expected_value', 'used_expected', 'official', 'used_raw', 'value_match', 'passed', 'error', 'conversation_url', 'actor', 'at'];
  const BOOL: Record<string, ColType> = {};
  for (const c of ['used_expected', 'official', 'used_raw', 'value_match', 'passed']) BOOL[c] = 'BOOLEAN';
  let next = 0;
  const worker = async () => {
    while (next < o.questions.length) {
      const q = o.questions[next++];
      const base: Record<string, string | null> = {
        run_id: o.runId, workspace_id: o.ws, domain: o.domain, target: o.target, space_id: o.spaceId || null, qid: q.qid,
        question: q.question, actor: o.who, at: new Date().toISOString(),
      };
      try {
        const a = o.target === 'space' ? await askGenieSpace(o.token, o.spaceId, q.question) : await askGenieOne(o.token, q.question);
        const expected = new Set(q.expected_assets.map(norm));
        const used = a.assets;
        const usedExpected = expected.size ? used.some((u) => expected.has(u)) : null;
        const usedRaw = used.some((u) => byId.get(u)?.kind === 'raw' || byId.get(u)?.deprecated);
        const official = used.length ? used.every((u) => expected.has(u) || byId.get(u)?.certified) : false;
        let expVal: string | null = null;
        let vm: boolean | null = null;
        if (q.expected_sql.trim()) {
          expVal = await runExpected(o.token, q.expected_sql);
          vm = valuesMatch(a.value, expVal);
        }
        const passed = (usedExpected ?? used.length > 0) && !usedRaw && vm !== false;
        await insertRows('domain_readiness_validations', COLS, [{
          ...base, status: 'DONE', used_assets_json: JSON.stringify(used), sql_text: a.sqls.join('\n;\n').slice(0, 8000), answer: a.text,
          genie_value: a.value, expected_value: expVal, used_expected: usedExpected == null ? null : String(usedExpected),
          official: String(official), used_raw: String(usedRaw), value_match: vm == null ? null : String(vm), passed: String(passed),
          error: null, conversation_url: a.url,
        }], BOOL);
      } catch (e) {
        await insertRows('domain_readiness_validations', COLS, [{
          ...base, status: 'ERROR', used_assets_json: '[]', sql_text: null, answer: null, genie_value: null, expected_value: null,
          used_expected: null, official: null, used_raw: null, value_match: null, passed: 'false', error: errMsg(e), conversation_url: null,
        }], BOOL).catch(() => undefined);
      }
    }
  };
  await Promise.all([worker(), worker()]);
}

// ---- AI ------------------------------------------------------------------------------
const SUGGEST_SYSTEM = `You write the benchmark question set a business team would use to check Genie on one data domain.
Write 5 short questions an executive or analyst would really ask (KPIs, trends, rankings, counts), each answerable from the
listed assets. For each, list 1–2 expected assets — ONLY ids from the list, preferring certified tables, metric views and
gold facts/dimensions over raw. Return ONLY JSON: {"questions":[{"question":"...","expected_assets":["cat.sch.table"]}]}.`;

const PLAN_SYSTEM = `You are a Databricks field architect writing a Genie Ontology pilot plan for ONE business domain.
Inputs: six layer scores (0 foundation, 1 metadata, 2 semantic, 3 assets, 4 governance, 5 evaluation; gate 60), failing checks,
Genie validation pass rate and the manual checklist. Rules: fix lower layers first; pick ONE pilot KPI and ONE pilot question
the business cares about; 30/60/90-day actions that each name the layer, an owner ROLE (not a person) and a "done when" test;
keep it to 3–5 actions per phase; no generic advice; name ONLY assets from inputs.assets (never invent table names). Return ONLY JSON:
{"pilot_kpi":"...","pilot_question":"...","why":"...","phases":[{"horizon":"30d|60d|90d","goal":"...","actions":[{"layer":0,"check_id":"L1.2","action":"...","owner_role":"...","done_when":"..."}]}],"risks":["..."],"success_metrics":["..."]}`;

export function setupDomainValidateRoutes(appkit: AppKitServer): void {
  appkit.server.extend((app) => {
    app.get('/api/domain/questions', async (req: Request, res: Response) => {
      try {
        const ws = wsParam(req.query.ws);
        const domain = str(req.query.domain, 200);
        res.json(ws && domain ? await loadQuestions(ws, domain) : []);
      } catch (e) {
        res.json([]);
      }
    });

    app.post('/api/domain/questions', async (req: Request, res: Response) => {
      try {
        const b = (req.body || {}) as { ws?: string; domain?: string; items?: unknown; delete_qids?: unknown };
        const ws = wsParam(b.ws);
        const domain = str(b.domain, 200);
        if (!ws || !domain) return void res.status(400).json({ error: 'ws and domain required' });
        if (!(await requireAdmin(req, res, 'Editing the question set'))) return;
        const who = userEmail(req);
        const now = new Date().toISOString();
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30) as any[];
        const rows: Record<string, string | null>[] = items
          .filter((i) => str(i?.question, 400).trim())
          .map((i, k) => ({
            qid: /^q-[0-9a-z-]+$/.test(String(i.qid || '')) ? String(i.qid) : `q-${Date.now().toString(36)}-${k}`,
            workspace_id: ws, domain, question: str(i.question, 400).trim(),
            expected_assets_json: JSON.stringify((Array.isArray(i.expected_assets) ? i.expected_assets : []).map((x: unknown) => norm(String(x))).filter(Boolean).slice(0, 6)),
            expected_sql: str(i.expected_sql, 4000) || null, deleted: 'false', actor: who, at: now,
          }));
        for (const qid of (Array.isArray(b.delete_qids) ? b.delete_qids : []).map(String).slice(0, 30)) {
          rows.push({ qid, workspace_id: ws, domain, question: '', expected_assets_json: '[]', expected_sql: null, deleted: 'true', actor: who, at: now });
        }
        if (rows.length) {
          await insertRows('domain_readiness_questions', ['qid', 'workspace_id', 'domain', 'question', 'expected_assets_json', 'expected_sql', 'deleted', 'actor', 'at'],
            rows, { deleted: 'BOOLEAN' });
        }
        res.json({ saved: rows.length, questions: await loadQuestions(ws, domain) });
      } catch (e) {
        res.status(500).json({ error: errMsg(e) });
      }
    });

    app.post('/api/domain/questions/suggest', async (req: Request, res: Response) => {
      try {
        const b = (req.body || {}) as { ws?: string; domain?: string; lang?: string };
        const ws = wsParam(b.ws);
        const domain = str(b.domain, 200);
        if (!ws || !domain) return void res.status(400).json({ error: 'ws and domain required' });
        if (!(await requireAdmin(req, res, 'AI question suggestions'))) return;
        const nodes = (await loadNodes(ws, domain)).filter((n) => n.kind === 'curated').slice(0, 40);
        const resp = await invokeLlm({
          messages: [
            { role: 'system', content: SUGGEST_SYSTEM },
            {
              role: 'user',
              content: `Language: ${LANG[String(b.lang)] || 'English'}. Domain: ${domain}.\nAssets:\n` +
                JSON.stringify(nodes.map((n) => ({ id: n.id, role: n.role, certified: !!n.certified, comment: (n.comment || '').slice(0, 160), cols: (n.cols || []).slice(0, 25).map((c) => c.n) }))),
            },
          ],
          max_tokens: 1500,
          temperature: 0.2,
        });
        const j = firstJson<{ questions?: { question: string; expected_assets: string[] }[] }>(llmText(resp));
        const ids = new Set(nodes.map((n) => norm(n.id)));
        const qs = (j?.questions || [])
          .filter((q) => q?.question)
          .map((q) => ({ question: str(q.question, 400), expected_assets: (q.expected_assets || []).map(norm).filter((a) => ids.has(a)).slice(0, 2), expected_sql: '' }))
          .slice(0, 8);
        res.json({ suggestions: qs });
      } catch (e) {
        res.status(500).json({ error: errMsg(e) });
      }
    });

    // Genie Agents the signed-in user can see (for the target picker).
    app.get('/api/domain/spaces', async (req: Request, res: Response) => {
      try {
        const token = userToken(req);
        if (!token) return void res.json({ spaces: [], obo: false });
        const r = await fetch(`${normHost()}/api/2.0/genie/spaces?page_size=100`, { headers: { Authorization: `Bearer ${token}` } });
        const b = (await r.json()) as any;
        res.json({ spaces: (b.spaces || []).map((s: any) => ({ id: s.space_id, title: s.title })), obo: true });
      } catch (e) {
        res.json({ spaces: [], obo: !!userToken(req), error: errMsg(e) });
      }
    });

    app.post('/api/domain/validate', async (req: Request, res: Response) => {
      try {
        const b = (req.body || {}) as { ws?: string; domain?: string; target?: string; space_id?: string; qids?: unknown };
        const ws = wsParam(b.ws);
        const domain = str(b.domain, 200);
        const target = b.target === 'space' ? 'space' : 'genie_one';
        const spaceId = target === 'space' && /^[0-9a-f]{16,40}$/i.test(String(b.space_id || '')) ? String(b.space_id) : '';
        if (!ws || !domain || (target === 'space' && !spaceId)) return void res.status(400).json({ error: 'ws, domain (and space_id for a Genie Agent) required' });
        const token = userToken(req);
        if (!token) {
          return void res.status(400).json({ error: 'No user token: enable user authorization (scopes sql, dashboards.genie) on the app so Genie answers with YOUR permissions.' });
        }
        let questions = await loadQuestions(ws, domain);
        const only = new Set((Array.isArray(b.qids) ? b.qids : []).map(String));
        if (only.size) questions = questions.filter((q) => only.has(q.qid));
        questions = questions.slice(0, MAX_QUESTIONS);
        if (!questions.length) return void res.status(400).json({ error: 'No questions saved for this domain yet.' });
        const nodes = await loadNodes(ws, domain);
        const runId = `run-${Date.now().toString(36)}`;
        const who = userEmail(req);
        // Fire and forget: the UI polls /api/domain/validations?run_id=…
        runValidation({ runId, ws, domain, target, spaceId, token, who, questions, nodes }).catch((e) => console.error('[compass] validation', errMsg(e)));
        res.json({ run_id: runId, questions: questions.length, note: 'Running in the background as you; results appear as each answer completes.' });
      } catch (e) {
        res.status(500).json({ error: errMsg(e) });
      }
    });

    app.get('/api/domain/validations', async (req: Request, res: Response) => {
      try {
        const ws = wsParam(req.query.ws);
        const domain = str(req.query.domain, 200);
        if (!ws || !domain) return void res.json({ run_id: null, results: [] });
        const wanted = str(req.query.run_id, 40);
        const p: SqlParam[] = [{ name: 'ws', value: ws }, { name: 'd', value: domain }];
        let runId = wanted;
        if (!runId) {
          const r = await runSql(`SELECT run_id FROM ${CAT}.domain_readiness_validations WHERE workspace_id = :ws AND domain = :d ORDER BY at DESC LIMIT 1`, p);
          runId = r[0] ? String(r[0].run_id) : '';
        }
        if (!runId) return void res.json({ run_id: null, results: [] });
        const rows = await runSql(
          `SELECT qid, question, target, space_id, status, used_assets_json, sql_text, answer, genie_value, expected_value,
                  used_expected, official, used_raw, value_match, passed, error, conversation_url, actor, at
           FROM ${CAT}.domain_readiness_validations WHERE workspace_id = :ws AND domain = :d AND run_id = :r ORDER BY at`,
          [...p, { name: 'r', value: runId }]
        );
        res.json({ run_id: runId, results: rows });
      } catch (e) {
        res.json({ run_id: null, results: [], error: errMsg(e) });
      }
    });

    app.get('/api/domain/plan', async (req: Request, res: Response) => {
      try {
        const ws = wsParam(req.query.ws);
        const domain = str(req.query.domain, 200);
        if (!ws || !domain) return void res.json(null);
        const r = await runSql(
          `SELECT plan_json, model, actor, at FROM ${CAT}.domain_readiness_plans WHERE workspace_id = :ws AND domain = :d ORDER BY at DESC LIMIT 1`,
          [{ name: 'ws', value: ws }, { name: 'd', value: domain }]
        );
        res.json(r[0] ? { plan: parseJson(r[0].plan_json, null), model: r[0].model, actor: r[0].actor, at: r[0].at } : null);
      } catch (e) {
        res.json(null);
      }
    });

    app.post('/api/domain/plan', async (req: Request, res: Response) => {
      try {
        const b = (req.body || {}) as { ws?: string; domain?: string; manual?: Record<string, boolean>; lang?: string };
        const ws = wsParam(b.ws);
        const domain = str(b.domain, 200);
        if (!ws || !domain) return void res.status(400).json({ error: 'ws and domain required' });
        if (!(await requireAdmin(req, res, 'Generating the AI pilot plan'))) return;
        const p: SqlParam[] = [{ name: 'ws', value: ws }, { name: 'd', value: domain }];
        const summ = await runSql(
          `SELECT overall_score, reached_layer, layers_json, inventory_json, manual_json FROM ${CAT}.domain_readiness
           WHERE workspace_id = :ws AND domain = :d ORDER BY scan_id DESC LIMIT 1`, p);
        if (!summ.length) return void res.status(404).json({ error: 'No scan for this domain yet.' });
        const checks = await runSql(
          `WITH latest AS (SELECT MAX(scan_id) AS scan_id FROM ${CAT}.domain_readiness_checks WHERE workspace_id = :ws AND domain = :d)
           SELECT check_id, layer, title, status, score, summary FROM ${CAT}.domain_readiness_checks t JOIN latest l ON t.scan_id = l.scan_id
           WHERE t.workspace_id = :ws AND t.domain = :d AND status IN ('fail', 'partial') ORDER BY layer, check_id`, p);
        const val = await runSql(
          `WITH last AS (SELECT run_id FROM ${CAT}.domain_readiness_validations WHERE workspace_id = :ws AND domain = :d ORDER BY at DESC LIMIT 1)
           SELECT COUNT(*) n, SUM(CASE WHEN passed THEN 1 ELSE 0 END) ok, SUM(CASE WHEN used_raw THEN 1 ELSE 0 END) raw
           FROM ${CAT}.domain_readiness_validations v JOIN last USING (run_id) WHERE v.workspace_id = :ws AND v.domain = :d`, p).catch(() => []);
        const questions = await loadQuestions(ws, domain).catch(() => []);
        const nodes = await loadNodes(ws, domain).catch(() => [] as Node[]);
        const byRole = (role: string) => nodes.filter((n) => n.kind === 'curated' && n.role === role).map((n) => n.name);
        const s = summ[0];
        const manualItems = parseJson<{ id: string; title: string }[]>(s.manual_json, []);
        const input = {
          domain, overall: Number(s.overall_score), reached_layer: Number(s.reached_layer),
          layers: parseJson<any[]>(s.layers_json, []).map((L) => ({ layer: L.layer, name: L.name, score: L.score })),
          inventory: parseJson(s.inventory_json, {}),
          failing_checks: checks.map((c) => ({ id: c.check_id, layer: Number(c.layer), title: c.title, status: c.status, summary: c.summary })),
          genie_validation: val[0] ? { questions: Number(val[0].n), passed: Number(val[0].ok || 0), used_raw: Number(val[0].raw || 0) } : null,
          question_set: questions.map((q) => q.question).slice(0, 10),
          // Real asset names so the plan never invents tables.
          assets: { facts: byRole('fact'), dimensions: byRole('dim'), metric_views: byRole('metric'), other_curated: byRole('other').slice(0, 25),
                    raw: nodes.filter((n) => n.kind === 'raw').map((n) => n.name).slice(0, 25) },
          manual_checklist: manualItems.map((m) => ({ id: m.id, title: m.title, done: !!(b.manual || {})[m.id] })),
        };
        const resp = await invokeLlm({
          messages: [
            { role: 'system', content: PLAN_SYSTEM },
            { role: 'user', content: `Language: ${LANG[String(b.lang)] || 'English'}.\n${JSON.stringify(input)}` },
          ],
          max_tokens: 3500,
          temperature: 0.2,
        });
        const plan = firstJson<Record<string, unknown>>(llmText(resp));
        if (!plan) throw new Error('The model returned no JSON plan — try again.');
        const model = String(resp?.model || process.env.COMPASS_LLM_ENDPOINT || '');
        const who = userEmail(req);
        const at = new Date().toISOString();
        await insertRows('domain_readiness_plans', ['plan_id', 'workspace_id', 'domain', 'plan_json', 'model', 'actor', 'at'],
          [{ plan_id: `plan-${Date.now().toString(36)}`, workspace_id: ws, domain, plan_json: JSON.stringify(plan), model, actor: who, at }]);
        res.json({ plan, model, actor: who, at });
      } catch (e) {
        res.status(500).json({ error: errMsg(e) });
      }
    });
  });
}

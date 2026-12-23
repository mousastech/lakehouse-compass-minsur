import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Lock, MinusCircle, Sparkles, Unlock, Wand2, XCircle } from 'lucide-react';
import { NavLink } from 'react-router';
import { useLiveRows } from '../lib/analytics';
import { useT, useI18n } from '../lib/i18n';
import { toNum, toStr, toBool } from '../lib/rows';
import { scoreColorVar } from '../lib/domains';
import { NotAvailable } from './SourceBadge';
import { DomainValidatePanel } from './DomainValidatePanel';
import { DomainPlanPanel } from './DomainPlanPanel';

// Six-layer, domain-scoped Genie Ontology readiness (DomainReadinessCollector).
// Data: domain_readiness (one row per domain), domain_readiness_checks, domain_readiness_graph.

const GATE = 60;

interface Layer { layer: number; key: string; name: string; description: string; score: number | null; checks: number; assessed: number; failing: number }
interface Evidence { object: string; detail: string }
interface Fix { target: string; title: string; code: string; rollback: string; blast_radius: string; confidence: string; note?: string }
const AI_KINDS = new Set(['comments', 'metric_view']);
interface Check {
  id: string; layer: number; title: string; status: string; score: number | null; summary: string; how: string;
  practice: string; fix: string; evidence: Evidence[]; evidenceTotal: number; fixes: Fix[];
}
interface GNode {
  id: string; name: string; schema: string; kind: 'raw' | 'curated'; role: string; columns: number; described: boolean;
  pk: boolean; certified: boolean; deprecated: boolean; pii: number; consumers: number | null;
}
interface GEdge { from: string; to: string; column: string; declared: boolean; kind: 'fk' | 'mv' }
interface Manual { id: string; layer: number; title: string; practice: string }

function parseJson<T>(v: unknown, fallback: T): T {
  if (v && typeof v === 'object') return v as T;
  if (typeof v === 'string' && v.trim()) {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

const STATUS_ICON: Record<string, { Icon: typeof CheckCircle2; color: string }> = {
  ok: { Icon: CheckCircle2, color: 'var(--domain-finops)' },
  partial: { Icon: AlertTriangle, color: 'var(--sev-medium)' },
  fail: { Icon: XCircle, color: 'var(--sev-high)' },
  na: { Icon: MinusCircle, color: 'var(--muted-foreground)' },
};

export function DomainReadinessView({ ws }: { ws: string }) {
  const t = useT();
  const summaryQ = useLiveRows('domain_readiness', '/api/rows/domain_readiness', ws);
  const checksQ = useLiveRows('domain_readiness_checks', '/api/rows/domain_readiness_checks', ws);
  const graphQ = useLiveRows('domain_readiness_graph', '/api/rows/domain_readiness_graph', ws);

  const domains = useMemo(() => summaryQ.rows.map((r) => toStr(r.domain)), [summaryQ.rows]);
  const [domain, setDomain] = useState('');
  useEffect(() => {
    if (domains.length && !domains.includes(domain)) setDomain(domains[0]);
  }, [domains, domain]);

  const row = summaryQ.rows.find((r) => toStr(r.domain) === domain) ?? {};
  const available = toBool(row.available);
  const layers = useMemo(() => parseJson<Layer[]>(row.layers_json, []), [row.layers_json]);
  const inventory = useMemo(() => parseJson<Record<string, number>>(row.inventory_json, {}), [row.inventory_json]);
  const kinds = useMemo(() => parseJson<Record<string, string>>(row.kinds_json, {}), [row.kinds_json]);
  const manual = useMemo(() => parseJson<Manual[]>(row.manual_json, []), [row.manual_json]);
  const errors = useMemo(() => parseJson<Record<string, string>>(row.errors_json, {}), [row.errors_json]);
  const reached = row.reached_layer == null ? -1 : toNum(row.reached_layer);
  const overall = toNum(row.overall_score);

  const checks = useMemo<Check[]>(
    () =>
      checksQ.rows
        .filter((r) => toStr(r.domain) === domain)
        .map((r) => ({
          id: toStr(r.check_id), layer: toNum(r.layer), title: toStr(r.title), status: toStr(r.status),
          score: r.score == null ? null : toNum(r.score), summary: toStr(r.summary), how: toStr(r.how),
          practice: toStr(r.practice), fix: toStr(r.fix_kind), evidence: parseJson<Evidence[]>(r.evidence_json, []),
          evidenceTotal: toNum(r.evidence_total), fixes: parseJson<Fix[]>(r.fix_json, []),
        })),
    [checksQ.rows, domain]
  );
  const graph = graphQ.rows.find((r) => toStr(r.domain) === domain) ?? {};
  const nodes = useMemo(() => parseJson<GNode[]>(graph.nodes_json, []), [graph.nodes_json]);
  const edges = useMemo(() => parseJson<GEdge[]>(graph.edges_json, []), [graph.edges_json]);

  const [layerFilter, setLayerFilter] = useState<number | null>(null);
  const [view, setView] = useState<'diagnosis' | 'validate' | 'plan'>('diagnosis');

  if (!summaryQ.loading && domains.length === 0) {
    return <NotAvailable title={t('domready.naTitle')} reason={t('domready.naReason')} />;
  }
  if (!domain) return null;

  const next = layers.find((L) => (L.score ?? 0) < GATE);

  return (
    <div className="space-y-5">
      {/* domain picker + scope */}
      <section className="rounded-2xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center gap-2">
          {domains.length > 1 &&
            domains.map((d) => (
              <button
                key={d}
                onClick={() => setDomain(d)}
                className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  d === domain ? 'border-primary bg-primary text-primary-foreground' : 'border-border text-foreground hover:bg-muted'
                }`}
              >
                {d}
              </button>
            ))}
          {domains.length === 1 && <span className="text-sm font-semibold text-card-foreground">{domain}</span>}
          <span className="mx-1 h-4 w-px bg-border" />
          {Object.entries(kinds).map(([s, k]) => (
            <span
              key={s}
              className="rounded-md border px-2 py-0.5 font-mono text-[11px]"
              style={{
                borderColor: k === 'raw' ? 'color-mix(in oklch, var(--sev-medium) 55%, transparent)' : 'color-mix(in oklch, var(--domain-finops) 55%, transparent)',
                color: k === 'raw' ? 'var(--sev-medium)' : 'var(--domain-finops)',
              }}
              title={t(k === 'raw' ? 'domready.kindRaw' : 'domready.kindCurated')}
            >
              {s.split('.').pop()} · {t(k === 'raw' ? 'domready.kindRaw' : 'domready.kindCurated')}
            </span>
          ))}
        </div>

        {!available && (
          <p className="mt-3 text-sm" style={{ color: 'var(--sev-medium)' }}>
            {t('domready.unreadable')} · {toStr(row.guidance)}
          </p>
        )}

        {available && (
          <div className="mt-5 flex flex-col gap-6 lg:flex-row lg:items-center">
            <div className="flex shrink-0 flex-col items-center px-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t('domready.overall')}</div>
              <div className="tnum text-5xl font-semibold" style={{ color: `var(${scoreColorVar(overall)})` }}>{Math.round(overall)}</div>
              <div className="text-xs text-muted-foreground">/ 100</div>
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold"
                  style={{
                    color: `var(${scoreColorVar(reached >= 0 ? 70 : 20)})`,
                    background: `color-mix(in oklch, var(${scoreColorVar(reached >= 0 ? 70 : 20)}) 15%, transparent)`,
                  }}
                >
                  {reached >= 0 ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                  {reached >= 0 ? `${t('domready.reached')} ${reached}` : t('domready.reachedNone')}
                </span>
                <span className="rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground">
                  {t('domready.gate')} {GATE}
                </span>
              </div>
              <p className="text-sm text-foreground">{toStr(row.guidance)}</p>
              <p className="text-xs text-muted-foreground">{t('domready.note')}</p>
            </div>
          </div>
        )}
      </section>

      {available && (
        <div className="flex gap-1 border-b border-border" role="tablist">
          {(['diagnosis', 'validate', 'plan'] as const).map((k) => (
            <button
              key={k}
              role="tab"
              aria-selected={view === k}
              onClick={() => setView(k)}
              className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                view === k ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              {t(`domready.view.${k}`)}
            </button>
          ))}
        </div>
      )}

      {available && view === 'validate' && <DomainValidatePanel ws={ws} domain={domain} nodes={nodes} />}
      {available && view === 'plan' && <DomainPlanPanel ws={ws} domain={domain} />}

      {available && view === 'diagnosis' && (
        <>
          {/* the gated ladder */}
          <section className="rounded-2xl border border-border bg-card p-5">
            <div className="mb-3 flex items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-card-foreground">{t('domready.ladder')}</h2>
              <span className="text-xs text-muted-foreground">{t('domready.ladderHint')}</span>
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
              {layers.map((L) => {
                const locked = L.layer > reached + 1;
                const isNext = next?.layer === L.layer;
                const active = layerFilter === L.layer;
                const sc = L.score ?? 0;
                return (
                  <button
                    key={L.layer}
                    onClick={() => setLayerFilter(active ? null : L.layer)}
                    className={`relative flex flex-col rounded-xl border p-3 text-left transition-colors hover:bg-muted/50 ${
                      active ? 'border-primary' : isNext ? 'border-[color:var(--sev-medium)]' : 'border-border'
                    }`}
                    style={{ opacity: locked && !active ? 0.62 : 1 }}
                  >
                    <div className="flex items-center justify-between">
                      <span className="flex h-6 w-6 items-center justify-center rounded-md bg-foreground text-xs font-bold text-background">{L.layer}</span>
                      {L.layer <= reached ? (
                        <CheckCircle2 className="h-4 w-4" style={{ color: 'var(--domain-finops)' }} />
                      ) : locked ? (
                        <Lock className="h-4 w-4 text-muted-foreground" />
                      ) : (
                        <AlertTriangle className="h-4 w-4" style={{ color: 'var(--sev-medium)' }} />
                      )}
                    </div>
                    <div className="mt-2 min-h-[2.5rem] text-[13px] font-semibold leading-tight text-card-foreground">{L.name}</div>
                    <div className="tnum mt-1 text-2xl font-semibold" style={{ color: `var(${scoreColorVar(sc)})` }}>
                      {L.score == null ? '—' : L.score}
                    </div>
                    <div className="relative mt-2 h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full" style={{ width: `${Math.max(2, sc)}%`, background: `var(${scoreColorVar(sc)})` }} />
                      <div className="absolute top-0 h-full w-px bg-foreground/50" style={{ left: `${GATE}%` }} />
                    </div>
                    <div className="mt-1.5 text-[11px] text-muted-foreground">
                      {L.failing} / {L.checks} {t('domready.toFix')}
                    </div>
                    {isNext && (
                      <span className="absolute -top-2 right-2 rounded-full px-2 py-0.5 text-[10px] font-semibold" style={{ background: 'var(--sev-medium)', color: '#111' }}>
                        {t('domready.startHere')}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          {/* inventory */}
          <section className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-7">
            {(
              [
                ['tables', 'domready.inv.tables'], ['curated', 'domready.inv.curated'], ['raw', 'domready.inv.raw'],
                ['columns', 'domready.inv.columns'], ['metric_views', 'domready.inv.mv'], ['certified', 'domready.inv.certified'],
                ['undeclared_relationships', 'domready.inv.noFk'],
              ] as const
            ).map(([k, label]) => (
              <div key={k} className="rounded-xl border border-border bg-card p-3">
                <div className="tnum text-xl font-semibold text-card-foreground">{inventory[k] ?? 0}</div>
                <div className="text-[11px] text-muted-foreground">{t(label)}</div>
              </div>
            ))}
          </section>

          <DomainMap nodes={nodes} edges={edges} kinds={kinds} />

          {/* checks */}
          <section className="rounded-2xl border border-border bg-card p-5">
            <div className="mb-3 flex items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-card-foreground">
                {t('domready.checks')}
                {layerFilter != null && ` · ${t('domready.layer')} ${layerFilter}`}
              </h2>
              {layerFilter != null && (
                <button onClick={() => setLayerFilter(null)} className="text-xs text-primary hover:underline">{t('domready.showAll')}</button>
              )}
            </div>
            <div className="space-y-2">
              {checks
                .filter((c) => layerFilter == null || c.layer === layerFilter)
                .map((c) => (
                  <CheckRow key={c.id} c={c} ws={ws} domain={domain} />
                ))}
            </div>
          </section>

          {Object.keys(errors).length > 0 && (
            <section className="rounded-2xl border border-border bg-card p-5">
              <h2 className="mb-2 text-sm font-semibold text-card-foreground">{t('domready.sources')}</h2>
              <ul className="space-y-1">
                {Object.entries(errors).map(([k, v]) => (
                  <li key={k} className="text-xs text-muted-foreground">
                    <span className="font-mono font-semibold text-foreground">{k}</span> · {v.slice(0, 200)}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <ManualChecklist domain={domain} items={manual} />
        </>
      )}
    </div>
  );
}

function CheckRow({ c, ws, domain }: { c: Check; ws: string; domain: string }) {
  const t = useT();
  const { lang } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'' | 'rule' | 'ai'>('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const failing = c.status === 'fail' || c.status === 'partial';
  const canAi = failing && AI_KINDS.has(c.fix);

  async function propose(mode: 'rule' | 'ai') {
    setBusy(mode);
    setMsg(null);
    try {
      const r = await fetch('/api/domain/propose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ws, domain, check_id: c.id, mode, lang }),
      });
      const b = await r.json();
      if (!r.ok) setMsg({ ok: false, text: b.error || `HTTP ${r.status}` });
      else
        setMsg({
          ok: b.proposed > 0,
          text:
            `${b.proposed} ${t('domready.fix.proposed')}` +
            (b.skipped ? ` · ${b.skipped} ${t('domready.fix.skipped')}` : '') +
            (b.errors?.length ? ` · ${b.errors.length} ${t('domready.fix.errors')}` : ''),
        });
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy('');
    }
  }
  const { Icon, color } = STATUS_ICON[c.status] ?? STATUS_ICON.na;
  return (
    <div className="rounded-lg border border-border/70">
      <button onClick={() => setOpen(!open)} className="flex w-full items-start gap-3 p-3 text-left hover:bg-muted/40">
        <Icon className="mt-0.5 h-4 w-4 shrink-0" style={{ color }} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] text-muted-foreground">{c.id}</span>
            <span className="text-sm font-medium text-card-foreground">{c.title}</span>
            {failing && c.fixes.length > 0 && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{c.fixes.length} {t('domready.fix.sqlDrafts')}</span>
            )}
            {canAi && (
              <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]" style={{ color: 'var(--primary)', background: 'color-mix(in oklch, var(--primary) 12%, transparent)' }}>
                <Sparkles className="h-3 w-3" /> {t('domready.fix.ai')}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{c.summary}</p>
        </div>
        <span className="tnum shrink-0 text-sm font-semibold" style={{ color: c.score == null ? 'var(--muted-foreground)' : `var(${scoreColorVar(c.score * 100)})` }}>
          {c.score == null ? 'N/A' : Math.round(c.score * 100)}
        </span>
        {open ? <ChevronDown className="mt-0.5 h-4 w-4 text-muted-foreground" /> : <ChevronRight className="mt-0.5 h-4 w-4 text-muted-foreground" />}
      </button>
      {open && (
        <div className="space-y-2 border-t border-border/60 px-10 py-3 text-xs">
          {c.practice && (
            <p className="text-muted-foreground"><span className="font-semibold text-foreground">{t('domready.practice')}:</span> {c.practice}</p>
          )}
          {c.how && (
            <p className="text-muted-foreground"><span className="font-semibold text-foreground">{t('domready.how')}:</span> {c.how}</p>
          )}
          {c.evidence.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {c.evidence.map((e, i) => (
                <li key={i} className="flex gap-2">
                  <span className="truncate font-mono text-foreground">{e.object}</span>
                  <span className="text-muted-foreground">· {e.detail}</span>
                </li>
              ))}
              {c.evidenceTotal > c.evidence.length && (
                <li className="text-muted-foreground">+{c.evidenceTotal - c.evidence.length} {t('domready.more')}</li>
              )}
            </ul>
          )}
          {failing && (c.fixes.length > 0 || canAi) && (
            <div className="mt-3 space-y-2 rounded-lg border border-border/70 bg-muted/30 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('domready.fix.title')}</span>
                <span className="text-[11px] text-muted-foreground">{t('domready.fix.never')}</span>
              </div>
              {c.fixes.slice(0, 2).map((f, i) => (
                <div key={i} className="space-y-1">
                  <div className="text-xs font-medium text-foreground">{f.title}</div>
                  <pre className="max-h-40 overflow-auto rounded-md bg-background p-2 font-mono text-[11px] leading-snug text-foreground">{f.code}</pre>
                  <div className="text-[11px] text-muted-foreground">{f.blast_radius}{f.note ? ` · ${f.note}` : ''}</div>
                </div>
              ))}
              {c.fixes.length > 2 && <div className="text-[11px] text-muted-foreground">+{c.fixes.length - 2} {t('domready.more')}</div>}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {c.fixes.length > 0 && (
                  <button
                    disabled={!!busy}
                    onClick={() => propose('rule')}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                  >
                    <Wand2 className="h-3.5 w-3.5" /> {busy === 'rule' ? t('domready.fix.working') : `${t('domready.fix.propose')} (${c.fixes.length})`}
                  </button>
                )}
                {canAi && (
                  <button
                    disabled={!!busy}
                    onClick={() => propose('ai')}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                  >
                    <Sparkles className="h-3.5 w-3.5" /> {busy === 'ai' ? t('domready.fix.working') : t(c.fix === 'metric_view' ? 'domready.fix.aiMv' : 'domready.fix.aiComments')}
                  </button>
                )}
                {msg && (
                  <span className="text-xs" style={{ color: msg.ok ? 'var(--domain-finops)' : 'var(--sev-high)' }}>
                    {msg.text}{' '}
                    {msg.ok && <NavLink to="/changes" className="font-semibold underline">{t('domready.fix.openChanges')}</NavLink>}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// --- domain map ------------------------------------------------------------
const NODE_W = 210;
const NODE_H = 46;
const COL_GAP = 70;
const ROW_GAP = 14;

function DomainMap({ nodes, edges, kinds }: { nodes: GNode[]; edges: GEdge[]; kinds: Record<string, string> }) {
  const t = useT();
  const cols = useMemo(() => {
    const rawSchemas = Object.keys(kinds).filter((s) => kinds[s] === 'raw');
    const out: { title: string; items: GNode[] }[] = rawSchemas.map((s) => ({
      title: s.split('.').pop() ?? s,
      items: nodes.filter((n) => n.schema === s),
    }));
    out.push({ title: t('domready.map.facts'), items: nodes.filter((n) => n.kind === 'curated' && n.role !== 'dim') });
    out.push({ title: t('domready.map.dims'), items: nodes.filter((n) => n.kind === 'curated' && n.role === 'dim') });
    return out.filter((c) => c.items.length > 0);
  }, [nodes, kinds, t]);

  const pos = useMemo(() => {
    const p: Record<string, { x: number; y: number }> = {};
    cols.forEach((c, ci) => c.items.forEach((n, ri) => { p[n.id] = { x: ci * (NODE_W + COL_GAP), y: 34 + ri * (NODE_H + ROW_GAP) }; }));
    return p;
  }, [cols]);

  if (!nodes.length) return null;
  const width = cols.length * (NODE_W + COL_GAP) - COL_GAP;
  const height = 34 + Math.max(...cols.map((c) => c.items.length)) * (NODE_H + ROW_GAP);
  const undeclared = edges.filter((e) => e.kind === 'fk' && !e.declared).length;

  return (
    <section className="rounded-2xl border border-border bg-card p-5">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-card-foreground">{t('domready.map.title')}</h2>
        {undeclared > 0 && (
          <span className="rounded-full px-2.5 py-0.5 text-xs font-semibold" style={{ color: 'var(--sev-high)', background: 'color-mix(in oklch, var(--sev-high) 12%, transparent)' }}>
            {undeclared} {t('domready.map.noFk')}
          </span>
        )}
      </div>
      <p className="mb-3 text-xs text-muted-foreground">{t('domready.map.sub')}</p>
      <div className="overflow-x-auto">
        <svg width={width} height={height} role="img" aria-label={t('domready.map.title')} style={{ minWidth: width }}>
          {cols.map((c, ci) => (
            <text key={c.title} x={ci * (NODE_W + COL_GAP)} y={14} fontSize={10} fontWeight={700} letterSpacing="0.08em" fill="var(--muted-foreground)">
              {c.title.toUpperCase()}
            </text>
          ))}
          {edges.map((e, i) => {
            const a = pos[e.from];
            const b = pos[e.to];
            if (!a || !b) return null;
            const fwd = b.x >= a.x;
            const x1 = fwd ? a.x + NODE_W : a.x;
            const x2 = fwd ? b.x : b.x + NODE_W;
            const y1 = a.y + NODE_H / 2;
            const y2 = b.y + NODE_H / 2;
            const same = a.x === b.x;
            const d = same
              ? `M${a.x + NODE_W},${y1} C${a.x + NODE_W + 40},${y1} ${b.x + NODE_W + 40},${y2} ${b.x + NODE_W},${y2}`
              : `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;
            const color = e.kind === 'mv' ? 'var(--domain-genie, #3b82f6)' : e.declared ? 'var(--foreground)' : 'var(--sev-high)';
            return (
              <path key={i} d={d} fill="none" stroke={color} strokeWidth={1.4} strokeDasharray={e.kind === 'fk' && !e.declared ? '5 4' : undefined} opacity={0.85}>
                <title>{`${e.from.split('.').pop()} → ${e.to.split('.').pop()} (${e.column})${e.kind === 'fk' && !e.declared ? ' · ' + t('domready.map.undeclared') : ''}`}</title>
              </path>
            );
          })}
          {cols.flatMap((c) =>
            c.items.map((n) => {
              const p = pos[n.id];
              const hot = n.kind === 'raw' && (n.consumers ?? 0) > 0;
              const stroke = hot ? 'var(--sev-high)' : n.kind === 'raw' ? 'var(--sev-medium)' : 'var(--border)';
              return (
                <g key={n.id} transform={`translate(${p.x},${p.y})`}>
                  <title>{`${n.id}\n${n.columns} col · ${n.consumers ?? '?'} ${t('domready.map.consumers')}`}</title>
                  <rect width={NODE_W} height={NODE_H} rx={8} fill="var(--card)" stroke={stroke} strokeWidth={hot ? 1.8 : 1} />
                  <text x={10} y={18} fontSize={12} fontWeight={600} fill="var(--card-foreground)">
                    {n.name.length > 26 ? n.name.slice(0, 25) + '…' : n.name}
                  </text>
                  <g transform="translate(10,28)" fontSize={9.5}>
                    <Badge x={0} ok={n.described} label="desc" />
                    <Badge x={34} ok={n.pk} label="PK" hide={n.role !== 'dim'} />
                    {n.certified && <Badge x={n.role === 'dim' ? 58 : 34} ok label="cert" />}
                    {n.pii > 0 && <Badge x={(n.role === 'dim' ? 58 : 34) + (n.certified ? 32 : 0)} ok={false} label={`PII ${n.pii}`} warn />}
                    <text x={NODE_W - 20} y={9} textAnchor="end" fill="var(--muted-foreground)">{n.columns} col</text>
                  </g>
                </g>
              );
            })
          )}
        </svg>
      </div>
      <div className="mt-3 flex flex-wrap gap-4 text-[11px] text-muted-foreground">
        <Legend color="var(--foreground)" label={t('domready.map.lgFk')} />
        <Legend color="var(--sev-high)" dashed label={t('domready.map.lgNoFk')} />
        <Legend color="var(--domain-genie, #3b82f6)" label={t('domready.map.lgMv')} />
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-3 w-5 rounded border-2" style={{ borderColor: 'var(--sev-high)' }} /> {t('domready.map.lgRawHot')}
        </span>
      </div>
    </section>
  );
}

function Badge({ x, ok, label, hide, warn }: { x: number; ok: boolean; label: string; hide?: boolean; warn?: boolean }) {
  if (hide) return null;
  const c = warn ? 'var(--sev-medium)' : ok ? 'var(--domain-finops)' : 'var(--sev-high)';
  const w = label.length * 5.6 + 8;
  return (
    <g transform={`translate(${x},0)`}>
      <rect width={w} height={12} rx={3} fill={`color-mix(in oklch, ${c} 16%, transparent)`} />
      <text x={4} y={9} fill={c} fontWeight={600}>{label}</text>
    </g>
  );
}

function Legend({ color, label, dashed }: { color: string; label: string; dashed?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width={22} height={6}><line x1={0} y1={3} x2={22} y2={3} stroke={color} strokeWidth={2} strokeDasharray={dashed ? '4 3' : undefined} /></svg>
      {label}
    </span>
  );
}

// --- manual checklist (attested by the customer; local to this browser for now) ---
function ManualChecklist({ domain, items }: { domain: string; items: Manual[] }) {
  const t = useT();
  const key = `compass_domready_manual:${domain}`;
  const [done, setDone] = useState<Record<string, boolean>>({});
  useEffect(() => {
    try {
      setDone(JSON.parse(localStorage.getItem(key) || '{}'));
    } catch {
      setDone({});
    }
  }, [key]);
  function toggle(id: string) {
    const nextState = { ...done, [id]: !done[id] };
    setDone(nextState);
    localStorage.setItem(key, JSON.stringify(nextState));
  }
  if (!items.length) return null;
  return (
    <section className="rounded-2xl border border-border bg-card p-5">
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-card-foreground">{t('domready.manual')}</h2>
        <span className="text-xs text-muted-foreground">{Object.values(done).filter(Boolean).length} / {items.length} · {t('domready.manualHint')}</span>
      </div>
      <ul className="grid gap-2 md:grid-cols-2">
        {items.map((m) => (
          <li key={m.id}>
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/70 p-3 hover:bg-muted/40">
              <input type="checkbox" className="mt-0.5" checked={!!done[m.id]} onChange={() => toggle(m.id)} />
              <span className="min-w-0">
                <span className="text-sm font-medium text-card-foreground">
                  <span className="mr-1.5 font-mono text-[11px] text-muted-foreground">{m.id}</span>{m.title}
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{m.practice}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}

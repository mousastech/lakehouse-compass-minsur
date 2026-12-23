import { useMemo, useState } from 'react';
import { Network, Search, X } from 'lucide-react';
import { useLiveRows } from '../lib/analytics';
import { useWorkspace } from '../lib/workspace';
import { toNum, toStr } from '../lib/rows';
import { useT } from '../lib/i18n';
import { EChart, useCssColors, CHROME_VARS, baseTooltip, type EChartsOption } from '../components/finops/EChart';
import { compactUsd } from '../components/finops/costModel';

// Entity type → colour token (same palette as the domain screens).
const TYPE_VAR: Record<string, string> = {
  Workspace: '--primary', Finding: '--sev-high', Rule: '--sev-medium', Identity: '--domain-usage',
  Cluster: '--domain-performance', Warehouse: '--domain-performance', ClusterPolicy: '--domain-governance',
  GenieSpace: '--domain-genie', ServingEndpoint: '--domain-ai_estate', Table: '--domain-storage', Catalog: '--domain-storage',
  Job: '--domain-reliability', Pipeline: '--domain-reliability', Notebook: '--domain-reliability', App: '--domain-lakebase',
  Product: '--domain-finops', Recommendation: '--domain-finops', Resource: '--muted-foreground',
};
// Types hidden by default: they are numerous and better explored on their own.
const DEFAULT_HIDDEN = new Set(['Table', 'Notebook', 'Product']);
const MAX_NODES = 260;

interface Node { id: string; type: string; eid: string; name: string; attrs: Record<string, unknown>; degree: number }
interface Edge { s: string; t: string; rel: string; w: number | null }

/** Platform ontology graph (O3): entities and relations materialised by each scan
 * (ont_entities / ont_edges). Filter by type, search, click a node to see its
 * neighbours — the same graph Ask Compass walks with find / neighbors. */
export function Ontology() {
  const t = useT();
  const { ws } = useWorkspace();
  const ents = useLiveRows('ont_entities', '/api/rows/ont_entities', ws);
  const rels = useLiveRows('ont_edges', '/api/rows/ont_edges', ws);
  const [hidden, setHidden] = useState<Set<string>>(DEFAULT_HIDDEN);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string>('');
  const vars = useMemo(() => [...CHROME_VARS, ...new Set(Object.values(TYPE_VAR))], []);
  const c = useCssColors(vars);

  const graph = useMemo(() => {
    const key = (type: string, id: string, w: string) => `${w}|${type}|${id}`;
    const nodes = new Map<string, Node>();
    for (const r of ents.rows) {
      let attrs: Record<string, unknown> = {};
      try { attrs = JSON.parse(toStr(r.attrs_json) || '{}'); } catch { attrs = {}; }
      const k = key(toStr(r.entity_type), toStr(r.entity_id), toStr(r.workspace_id));
      nodes.set(k, { id: k, type: toStr(r.entity_type), eid: toStr(r.entity_id), name: toStr(r.name), attrs, degree: 0 });
    }
    const edges: Edge[] = [];
    for (const r of rels.rows) {
      const w = toStr(r.workspace_id);
      const s = key(toStr(r.src_type), toStr(r.src_id), w);
      const d = key(toStr(r.dst_type), toStr(r.dst_id), w);
      if (!nodes.has(s) || !nodes.has(d)) continue;
      edges.push({ s, t: d, rel: toStr(r.rel), w: r.weight === null || r.weight === undefined ? null : toNum(r.weight) });
      nodes.get(s)!.degree++;
      nodes.get(d)!.degree++;
    }
    return { nodes, edges };
  }, [ents.rows, rels.rows]);

  const types = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of graph.nodes.values()) m.set(n.type, (m.get(n.type) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [graph]);

  const visible = useMemo(() => {
    const ql = q.trim().toLowerCase();
    let list = [...graph.nodes.values()].filter((n) => !hidden.has(n.type));
    if (ql) {
      const hits = new Set(list.filter((n) => n.name.toLowerCase().includes(ql) || n.eid.toLowerCase().includes(ql)).map((n) => n.id));
      // keep matches + their direct neighbours
      for (const e of graph.edges) {
        if (hits.has(e.s)) hits.add(e.t);
        if (hits.has(e.t)) hits.add(e.s);
      }
      list = list.filter((n) => hits.has(n.id));
    }
    list.sort((a, b) => b.degree - a.degree);
    return new Set(list.slice(0, MAX_NODES).map((n) => n.id));
  }, [graph, hidden, q]);

  const option = useMemo<EChartsOption>(() => {
    const cats = types.map(([ty]) => ty);
    const nodes = [...visible].map((id) => {
      const n = graph.nodes.get(id)!;
      return {
        id, name: n.name, category: cats.indexOf(n.type), value: n.degree,
        symbolSize: Math.min(42, 8 + Math.sqrt(n.degree) * 5),
        itemStyle: { color: c[TYPE_VAR[n.type] || '--muted-foreground'], borderColor: id === sel ? c['--foreground'] : c['--card'], borderWidth: id === sel ? 3 : 1 },
        label: { show: n.degree >= 6 || id === sel, color: c['--card-foreground'], fontSize: 10, formatter: n.name.length > 28 ? n.name.slice(0, 26) + '…' : n.name },
      };
    });
    const links = graph.edges.filter((e) => visible.has(e.s) && visible.has(e.t)).map((e) => ({
      source: e.s, target: e.t, rel: e.rel, w: e.w,
      lineStyle: { color: c['--border'], width: e.rel === 'spendsOn' && e.w ? Math.min(5, 1 + Math.log10(1 + e.w)) : 1, opacity: 0.6, curveness: 0.08 },
    }));
    return {
      tooltip: {
        ...baseTooltip(c),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        formatter: (p: any) => p.dataType === 'edge'
          ? `${p.data.rel}${p.data.w ? ` · ${compactUsd(p.data.w)}` : ''}`
          : `<b>${p.data.name}</b><br/>${cats[p.data.category]} · ${p.data.value} ${t('onto.links')}`,
      },
      legend: { type: 'scroll', top: 0, data: cats, textStyle: { color: c['--muted-foreground'], fontSize: 11 } },
      series: [{
        type: 'graph', layout: 'force', roam: true, draggable: true,
        categories: cats.map((name) => ({ name, itemStyle: { color: c[TYPE_VAR[name] || '--muted-foreground'] } })),
        force: { repulsion: 140, edgeLength: [40, 120], gravity: 0.08, friction: 0.25 },
        emphasis: { focus: 'adjacency', lineStyle: { width: 2 } },
        data: nodes, links, edgeSymbol: ['none', 'arrow'], edgeSymbolSize: 5,
      }],
    };
  }, [graph, visible, types, sel, c, t]);

  const selNode = sel ? graph.nodes.get(sel) : undefined;
  const neighbours = useMemo(() => {
    if (!selNode) return [];
    return graph.edges
      .filter((e) => e.s === sel || e.t === sel)
      .map((e) => {
        const other = graph.nodes.get(e.s === sel ? e.t : e.s)!;
        return { dir: e.s === sel ? '→' : '←', rel: e.rel, w: e.w, other };
      })
      .sort((a, b) => (b.w || 0) - (a.w || 0));
  }, [graph, sel, selNode]);

  const toggle = (ty: string) => setHidden((h) => { const n = new Set(h); if (n.has(ty)) n.delete(ty); else n.add(ty); return n; });
  const empty = !ents.loading && ents.rows.length === 0;

  return (
    <div className="mx-auto max-w-[1400px] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-foreground">
            <Network className="h-5 w-5" style={{ color: 'var(--primary)' }} /> {t('onto.title')}
          </h1>
          <p className="max-w-3xl text-xs text-muted-foreground">{t('onto.help')}</p>
        </div>
        <div className="tnum flex gap-4 text-xs text-muted-foreground">
          <span><b className="text-foreground">{graph.nodes.size}</b> {t('onto.entities')}</span>
          <span><b className="text-foreground">{graph.edges.length}</b> {t('onto.relations')}</span>
          <span><b className="text-foreground">{types.length}</b> {t('onto.types')}</span>
        </div>
      </div>

      {empty ? (
        <p className="rounded-xl border border-border bg-card p-6 text-center text-sm text-muted-foreground">{t('onto.empty')}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('onto.search')}
                className="w-64 rounded-md border border-border bg-card py-1.5 pl-7 pr-2 text-xs text-foreground outline-none focus:border-[var(--primary)]" />
            </label>
            {types.map(([ty, n]) => (
              <button key={ty} type="button" onClick={() => toggle(ty)} aria-pressed={!hidden.has(ty)}
                className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px]"
                style={{ borderColor: hidden.has(ty) ? 'var(--border)' : `var(${TYPE_VAR[ty] || '--muted-foreground'})`, opacity: hidden.has(ty) ? 0.5 : 1 }}>
                <span className="h-2 w-2 rounded-full" style={{ background: `var(${TYPE_VAR[ty] || '--muted-foreground'})` }} />
                {ty} <span className="tnum text-muted-foreground">{n}</span>
              </button>
            ))}
          </div>

          <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
            <section className="rounded-xl border border-border bg-card p-2">
              <EChart option={option} height={640} ariaLabel={t('onto.title')}
                onEvents={{ click: (p) => p?.dataType === 'node' && setSel(p.data.id === sel ? '' : p.data.id) }} />
              <p className="px-2 pb-1 text-[11px] text-muted-foreground">
                {visible.size < graph.nodes.size ? t('onto.capped').replace('{n}', String(visible.size)) : ''} {t('onto.hint')}
              </p>
            </section>

            <aside className="max-h-[680px] overflow-auto rounded-xl border border-border bg-card p-4">
              {!selNode ? (
                <p className="text-xs text-muted-foreground">{t('onto.pick')}</p>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{ color: `var(${TYPE_VAR[selNode.type] || '--muted-foreground'})`, background: `color-mix(in oklch, var(${TYPE_VAR[selNode.type] || '--muted-foreground'}) 15%, transparent)` }}>
                        {selNode.type}
                      </span>
                      <p className="mt-1 break-words text-sm font-semibold text-card-foreground">{selNode.name}</p>
                      {selNode.eid !== selNode.name && <p className="tnum break-all text-[11px] text-muted-foreground">{selNode.eid}</p>}
                    </div>
                    <button type="button" onClick={() => setSel('')} aria-label="close" className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
                  </div>
                  {Object.keys(selNode.attrs).length > 0 && (
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
                      {Object.entries(selNode.attrs).slice(0, 12).map(([k, v]) => (
                        <div key={k} className="contents">
                          <dt className="text-muted-foreground">{k}</dt>
                          <dd className="tnum truncate text-foreground" title={String(v)}>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <div>
                    <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('onto.neighbours')} ({neighbours.length})</h3>
                    <ul className="space-y-1">
                      {neighbours.slice(0, 40).map((n, i) => (
                        <li key={i}>
                          <button type="button" onClick={() => setSel(n.other.id)}
                            className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-muted">
                            <span className="tnum w-24 shrink-0 text-muted-foreground">{n.dir} {n.rel}</span>
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: `var(${TYPE_VAR[n.other.type] || '--muted-foreground'})` }} />
                            <span className="min-w-0 flex-1 truncate text-foreground" title={n.other.name}>{n.other.name}</span>
                            {n.w ? <span className="tnum shrink-0 text-muted-foreground">{compactUsd(n.w)}</span> : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
            </aside>
          </div>
        </>
      )}
    </div>
  );
}

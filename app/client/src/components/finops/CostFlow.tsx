import { useMemo } from 'react';
import { useT } from '../../lib/i18n';
import { EChart, useCssColors, CHROME_VARS, SERIES_VARS, baseTooltip, type EChartsOption } from './EChart';
import { compactUsd } from './costModel';

export interface FlowRow {
  product: string;
  attributedTo: string;
  costUsd: number;
}

const TOP_IDENTITIES = 8;

/** Where each dollar goes: product → who it is attributed to (run-as, else owner).
 * Identities beyond the top N collapse into "others"; unattributed stays visible.
 * Clicking a product node selects it for the drill-down. */
export function CostFlow({ rows, selected, onSelect }: { rows: FlowRow[]; selected: string; onSelect: (p: string) => void }) {
  const t = useT();
  const c = useCssColors([...CHROME_VARS, ...SERIES_VARS, '--sev-critical']);
  const others = t('finops.v2.others');
  const unattr = t('finops.v2.unattributed');

  const option = useMemo<EChartsOption>(() => {
    const byId = new Map<string, number>();
    for (const r of rows) byId.set(r.attributedTo, (byId.get(r.attributedTo) || 0) + r.costUsd);
    const top = new Set(
      [...byId.entries()].filter(([k]) => k !== '(unattributed)').sort((a, b) => b[1] - a[1]).slice(0, TOP_IDENTITIES).map(([k]) => k),
    );
    const idLabel = (k: string) => (k === '(unattributed)' ? unattr : top.has(k) ? k : others);
    const links = new Map<string, number>();
    const prodTotals = new Map<string, number>();
    for (const r of rows) {
      if (r.costUsd <= 0) continue;
      const key = `${r.product}\u0000${idLabel(r.attributedTo)}`;
      links.set(key, (links.get(key) || 0) + r.costUsd);
      prodTotals.set(r.product, (prodTotals.get(r.product) || 0) + r.costUsd);
    }
    const products = [...prodTotals.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
    const idNodes = [...new Set([...links.keys()].map((k) => k.split('\u0000')[1]))];
    // Product and identity names can collide (e.g. "SQL") → prefix identity node ids.
    const nodes = [
      ...products.map((p, i) => ({
        name: p,
        itemStyle: { color: c[SERIES_VARS[i % SERIES_VARS.length]], opacity: selected && selected !== p ? 0.35 : 1 },
      })),
      ...idNodes.map((n) => ({
        name: `→ ${n}`,
        itemStyle: { color: n === unattr ? c['--sev-critical'] : c['--muted-foreground'] },
      })),
    ];
    const data = [...links.entries()].map(([k, v]) => {
      const [p, id] = k.split('\u0000');
      return { source: p, target: `→ ${id}`, value: +v.toFixed(2) };
    });
    return {
      tooltip: {
        trigger: 'item',
        ...baseTooltip(c),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        formatter: (p: any) =>
          p.dataType === 'edge'
            ? `${p.data.source} ${p.data.target}<br/><b>${compactUsd(p.data.value)}</b>`
            : `<b>${String(p.name).replace(/^→ /, '')}</b><br/>${compactUsd(p.value)}`,
      },
      series: [
        {
          type: 'sankey',
          left: 8,
          right: 140,
          top: 8,
          bottom: 8,
          nodeGap: 10,
          nodeWidth: 12,
          emphasis: { focus: 'adjacency' },
          lineStyle: { color: 'gradient', opacity: 0.35, curveness: 0.5 },
          label: { color: c['--card-foreground'], fontSize: 11, formatter: (p: { name: string }) => p.name.replace(/^→ /, '') },
          data: nodes,
          links: data,
        },
      ],
    };
  }, [rows, selected, c, others, unattr]);

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-card-foreground">{t('finops.v2.flowTitle')}</h2>
      <p className="mb-2 text-[11px] text-muted-foreground">{t('finops.v2.flowHelp')}</p>
      {rows.length === 0 ? (
        <p className="p-6 text-center text-sm text-muted-foreground">{t('finops.noData')}</p>
      ) : (
        <EChart
          option={option}
          height={340}
          ariaLabel={t('finops.v2.flowTitle')}
          onEvents={{
            click: (p) => {
              if (p?.dataType === 'node' && !String(p.name).startsWith('→ ')) onSelect(p.name === selected ? '' : p.name);
            },
          }}
        />
      )}
    </section>
  );
}

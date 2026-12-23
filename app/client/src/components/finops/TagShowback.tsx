import { useMemo, useState } from 'react';
import { useT } from '../../lib/i18n';
import { EChart, useCssColors, CHROME_VARS, baseTooltip, axisStyle, type EChartsOption } from './EChart';
import { compactUsd } from './costModel';

export interface TagRow {
  tags: Record<string, string>;
  costUsd: number;
}

const MAX_BARS = 12;

/** Showback by tag: pick a tag key, see cost per value with the untagged share
 * always shown — the input for chargeback by cost center / project / team. */
export function TagShowback({ rows }: { rows: TagRow[] }) {
  const t = useT();
  const c = useCssColors([...CHROME_VARS, '--domain-finops', '--sev-medium']);
  const total = useMemo(() => rows.reduce((a, r) => a + r.costUsd, 0), [rows]);

  // Tag keys ranked by how much spend they cover (best allocation keys first).
  const keys = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) for (const k of Object.keys(r.tags)) m.set(k, (m.get(k) || 0) + r.costUsd);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [rows]);
  const [key, setKey] = useState('');
  const active = key && keys.some(([k]) => k === key) ? key : keys[0]?.[0] || '';
  const covered = keys.find(([k]) => k === active)?.[1] || 0;
  const coveragePct = total > 0 ? Math.round((100 * covered) / total) : 0;
  const untaggedLabel = t('finops.v2.untagged');

  const option = useMemo<EChartsOption>(() => {
    const m = new Map<string, number>();
    let untagged = 0;
    for (const r of rows) {
      const v = r.tags[active];
      if (v) m.set(v, (m.get(v) || 0) + r.costUsd);
      else untagged += r.costUsd;
    }
    const sorted = [...m.entries()].sort((a, b) => b[1] - a[1]);
    const head = sorted.slice(0, MAX_BARS);
    const rest = sorted.slice(MAX_BARS).reduce((a, [, v]) => a + v, 0);
    const bars: { name: string; value: number; untagged?: boolean }[] = head.map(([name, value]) => ({ name, value }));
    if (rest > 0) bars.push({ name: t('finops.v2.others'), value: rest });
    if (untagged > 0) bars.push({ name: untaggedLabel, value: untagged, untagged: true });
    bars.reverse(); // largest on top in a horizontal bar chart
    const ax = axisStyle(c);
    return {
      grid: { left: 8, right: 64, top: 4, bottom: 4, containLabel: true },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        ...baseTooltip(c),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        formatter: (ps: any[]) => `<b>${ps[0].name}</b><br/>${compactUsd(ps[0].value)} · ${total ? Math.round((100 * ps[0].value) / total) : 0}%`,
      },
      xAxis: { type: 'value', ...ax, axisLabel: { ...ax.axisLabel, formatter: (v: number) => compactUsd(v) } },
      yAxis: {
        type: 'category',
        data: bars.map((b) => b.name),
        ...ax,
        splitLine: { show: false },
        axisLabel: { ...ax.axisLabel, width: 150, overflow: 'truncate' },
      },
      series: [
        {
          type: 'bar',
          barMaxWidth: 16,
          data: bars.map((b) => ({
            value: +b.value.toFixed(2),
            itemStyle: { color: b.untagged ? c['--sev-medium'] : c['--domain-finops'], borderRadius: [0, 4, 4, 0] },
          })),
          label: { show: true, position: 'right', color: c['--muted-foreground'], fontSize: 10, formatter: (p: { value: number }) => compactUsd(p.value) },
        },
      ],
    };
  }, [rows, active, total, c, t, untaggedLabel]);

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-card-foreground">{t('finops.v2.showbackTitle')}</h2>
          <p className="text-[11px] text-muted-foreground">
            {t('finops.v2.showbackCoverage')}: <span className="tnum font-medium text-foreground">{coveragePct}%</span>
          </p>
        </div>
        {keys.length > 0 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {t('finops.v2.tagKey')}
            <select
              value={active}
              onChange={(e) => setKey(e.target.value)}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              {keys.map(([k, v]) => (
                <option key={k} value={k}>
                  {k} · {total > 0 ? Math.round((100 * v) / total) : 0}%
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {keys.length === 0 ? (
        <p className="p-6 text-center text-sm text-muted-foreground">{t('finops.v2.noTags')}</p>
      ) : (
        <EChart option={option} height={300} ariaLabel={t('finops.v2.showbackTitle')} />
      )}
    </section>
  );
}

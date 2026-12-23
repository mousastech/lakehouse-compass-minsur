import { useMemo, useState } from 'react';
import { useT } from '../../lib/i18n';
import { EChart, useCssColors, CHROME_VARS, SERIES_VARS, baseTooltip, axisStyle, type EChartsOption } from './EChart';
import { rollup, compactUsd, type DailyCost, type Grain } from './costModel';

/** Stacked cost by product over time, with a brush (dataZoom) and click-to-focus.
 * Clicking a series selects that product for the page-wide drill-down. */
export function CostStackedTrend({
  days,
  products,
  selected,
  onSelect,
}: {
  days: DailyCost[];
  products: string[];
  selected: string;
  onSelect: (p: string) => void;
}) {
  const t = useT();
  const [grain, setGrain] = useState<Grain>('month');
  const c = useCssColors([...CHROME_VARS, ...SERIES_VARS]);

  const option = useMemo<EChartsOption>(() => {
    const { keys, byProduct } = rollup(days, grain);
    const series = products.map((p, i) => {
      const color = c[SERIES_VARS[i % SERIES_VARS.length]];
      const dim = selected && selected !== p;
      return {
        name: p,
        type: 'line',
        stack: 'cost',
        smooth: grain !== 'day',
        symbol: 'none',
        lineStyle: { width: 1.2, color, opacity: dim ? 0.25 : 1 },
        areaStyle: { color, opacity: dim ? 0.08 : 0.55 },
        emphasis: { focus: 'series' },
        data: byProduct.map((m) => +(m.get(p) || 0).toFixed(2)),
      };
    });
    const ax = axisStyle(c);
    return {
      animationDuration: 500,
      grid: { left: 8, right: 16, top: 40, bottom: 56, containLabel: true },
      legend: {
        type: 'scroll',
        top: 0,
        textStyle: { color: c['--muted-foreground'], fontSize: 11 },
        pageTextStyle: { color: c['--muted-foreground'] },
        itemWidth: 12,
        itemHeight: 8,
      },
      tooltip: {
        trigger: 'axis',
        ...baseTooltip(c),
        order: 'valueDesc',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        formatter: (ps: any[]) => {
          const rows = ps.filter((p) => p.value > 0);
          const total = rows.reduce((a, p) => a + p.value, 0);
          const lines = rows
            .sort((a, b) => b.value - a.value)
            .slice(0, 8)
            .map((p) => `${p.marker} ${p.seriesName}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${compactUsd(p.value)} · ${total ? Math.round((100 * p.value) / total) : 0}%</span>`)
            .join('<br/>');
          return `<b>${ps[0]?.axisValue}</b> — ${compactUsd(total)}<br/>${lines}`;
        },
      },
      xAxis: { type: 'category', boundaryGap: false, data: keys, ...ax, splitLine: { show: false } },
      yAxis: { type: 'value', ...ax, axisLabel: { ...ax.axisLabel, formatter: (v: number) => compactUsd(v) } },
      dataZoom: [
        { type: 'inside', throttle: 50 },
        {
          type: 'slider',
          height: 18,
          bottom: 8,
          borderColor: c['--border'],
          textStyle: { color: c['--muted-foreground'], fontSize: 10 },
          fillerColor: 'rgba(120,140,160,0.15)',
          dataBackground: { lineStyle: { color: c['--muted-foreground'] }, areaStyle: { color: c['--border'] } },
        },
      ],
      series,
    };
  }, [days, products, grain, selected, c]);

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-card-foreground">{t('finops.v2.trendTitle')}</h2>
          <p className="text-[11px] text-muted-foreground">{t('finops.v2.trendHelp')}</p>
        </div>
        <div className="inline-flex rounded-lg border border-border p-0.5 text-xs" role="group" aria-label={t('finops.v2.grain')}>
          {(['day', 'week', 'month'] as Grain[]).map((g) => (
            <button
              key={g}
              type="button"
              onClick={() => setGrain(g)}
              aria-pressed={grain === g}
              className={`rounded-md px-2.5 py-1 ${grain === g ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {t(`finops.v2.grain.${g}`)}
            </button>
          ))}
        </div>
      </div>
      {days.length === 0 ? (
        <p className="p-6 text-center text-sm text-muted-foreground">{t('finops.noData')}</p>
      ) : (
        <EChart
          option={option}
          height={320}
          ariaLabel={t('finops.v2.trendTitle')}
          onEvents={{ click: (p) => p?.seriesName && onSelect(p.seriesName === selected ? '' : p.seriesName) }}
        />
      )}
    </section>
  );
}

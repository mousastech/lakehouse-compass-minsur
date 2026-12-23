import { useMemo, useState } from 'react';
import { useT } from '../../lib/i18n';
import { toNum, toStr } from '../../lib/rows';
import { EChart, useCssColors, CHROME_VARS, baseTooltip, axisStyle, type EChartsOption } from '../finops/EChart';

type Kind = 'dow' | 'dom';
type Source = 'sql' | 'classic';
type Metric = 'n' | 'p95_ms';

const fmtMs = (ms: number) => (ms >= 60000 ? `${(ms / 60000).toFixed(1)} min` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

/** Usage rhythm heatmap: hour × day-of-week or hour × day-of-month, from SQL
 * (query.history: volume or p95 duration per slot — the per-slot "SLA") or
 * classic compute (audit notebook events, which query.history does not see). */
export function UsageRhythm({ rows }: { rows: Record<string, unknown>[] }) {
  const t = useT();
  const [kind, setKind] = useState<Kind>('dow');
  const [source, setSource] = useState<Source>('sql');
  const [metric, setMetric] = useState<Metric>('n');
  const c = useCssColors([...CHROME_VARS, '--muted', '--domain-usage', '--sev-high']);
  const effMetric: Metric = source === 'classic' ? 'n' : metric;
  const hasClassic = rows.some((r) => toStr(r.source) === 'classic');

  const option = useMemo<EChartsOption>(() => {
    const dowNames = [1, 2, 3, 4, 5, 6, 7].map((d) => t(`usage.v2.dow.${d}`));
    const xs = kind === 'dow' ? [2, 3, 4, 5, 6, 7, 1] : Array.from({ length: 31 }, (_, i) => i + 1); // Monday-first
    const xLabel = (x: number) => (kind === 'dow' ? dowNames[x - 1] : String(x));
    const data: [number, number, number, number][] = [];
    let max = 0;
    for (const r of rows) {
      if (toStr(r.kind) !== kind || toStr(r.source) !== source) continue;
      const xi = xs.indexOf(toNum(r.x));
      if (xi < 0) continue;
      const v = toNum(r[effMetric]);
      max = Math.max(max, v);
      data.push([toNum(r.hour), xi, v, toNum(r.n)]);
    }
    const ax = axisStyle(c);
    return {
      grid: { left: 8, right: 16, top: 8, bottom: 40, containLabel: true },
      tooltip: {
        ...baseTooltip(c),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        formatter: (p: any) => {
          const [h, xi, v, n] = p.value;
          const label = `${xLabel(xs[xi])} · ${String(h).padStart(2, '0')}:00`;
          return effMetric === 'p95_ms'
            ? `<b>${label}</b><br/>p95 ${fmtMs(v)} · ${n} ${t('usage.v2.queries')}`
            : `<b>${label}</b><br/>${v} ${source === 'sql' ? t('usage.v2.queries') : t('usage.v2.events')}`;
        },
      },
      xAxis: { type: 'category', data: Array.from({ length: 24 }, (_, h) => `${h}h`), ...ax, splitLine: { show: false } },
      yAxis: { type: 'category', data: xs.map(xLabel), inverse: true, ...ax, splitLine: { show: false } },
      visualMap: {
        min: 0,
        max: max || 1,
        calculable: false,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        itemHeight: 120,
        itemWidth: 10,
        textStyle: { color: c['--muted-foreground'], fontSize: 10 },
        formatter: (v: number) => (effMetric === 'p95_ms' ? fmtMs(v) : String(Math.round(v))),
        inRange: { color: [c['--muted'], effMetric === 'p95_ms' ? c['--sev-high'] : c['--domain-usage']] },
      },
      series: [{ type: 'heatmap', data, itemStyle: { borderColor: c['--card'], borderWidth: 2, borderRadius: 3 }, emphasis: { itemStyle: { borderColor: c['--foreground'] } } }],
    };
  }, [rows, kind, source, effMetric, c, t]);

  const Toggle = <T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) => (
    <div className="inline-flex rounded-lg border border-border p-0.5 text-xs" role="group" aria-label={label}>
      {options.map(([v, l]) => (
        <button key={v} type="button" onClick={() => onChange(v)} aria-pressed={value === v}
          className={`rounded-md px-2.5 py-1 ${value === v ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
          {l}
        </button>
      ))}
    </div>
  );

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-card-foreground">{t('usage.v2.rhythmTitle')}</h2>
          <p className="text-[11px] text-muted-foreground">{t(`usage.v2.rhythmHelp.${source}`)}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Toggle value={kind} onChange={setKind} label={t('usage.v2.view')} options={[['dow', t('usage.v2.week')], ['dom', t('usage.v2.month')]]} />
          <Toggle value={source} onChange={setSource} label={t('usage.v2.source')}
            options={hasClassic ? [['sql', 'SQL'], ['classic', t('usage.v2.classic')]] : [['sql', 'SQL']]} />
          {source === 'sql' && (
            <Toggle value={metric} onChange={setMetric} label={t('usage.v2.metric')} options={[['n', t('usage.v2.volume')], ['p95_ms', 'p95']]} />
          )}
        </div>
      </div>
      <EChart option={option} height={kind === 'dow' ? 260 : 620} ariaLabel={t('usage.v2.rhythmTitle')} />
    </section>
  );
}

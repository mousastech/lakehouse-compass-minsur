import { useMemo } from 'react';
import { useT } from '../../lib/i18n';
import { EChart, useCssColors, CHROME_VARS, baseTooltip, type EChartsOption } from './EChart';
import { anomalies, compactUsd, type DailyCost } from './costModel';

/** Daily spend as a calendar heatmap (last ~6 months) with anomaly days marked:
 * total above the trailing-28-day mean by more than 2σ. */
export function CostCalendar({ days }: { days: DailyCost[] }) {
  const t = useT();
  const c = useCssColors([...CHROME_VARS, '--domain-finops', '--sev-critical', '--muted']);

  const { option, nAnom } = useMemo(() => {
    const recent = days.slice(-182);
    const anom = anomalies(days);
    const data = recent.map((d) => [d.date, +d.total.toFixed(2)]);
    const marks = recent.filter((d) => anom.has(d.date)).map((d) => [d.date, +d.total.toFixed(2)]);
    const max = Math.max(1, ...recent.map((d) => d.total));
    const range = recent.length ? [recent[0].date, recent[recent.length - 1].date] : ['2026-01-01', '2026-01-31'];
    const opt: EChartsOption = {
      tooltip: {
        ...baseTooltip(c),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        formatter: (p: any) =>
          `<b>${p.value[0]}</b><br/>${compactUsd(p.value[1])}${anom.has(p.value[0]) ? ` · <b style="color:${c['--sev-critical']}">${t('finops.v2.anomaly')}</b>` : ''}`,
      },
      visualMap: {
        min: 0,
        max,
        show: false,
        inRange: { color: [c['--muted'], c['--domain-finops']] },
      },
      calendar: {
        range,
        top: 28,
        left: 36,
        right: 12,
        cellSize: ['auto', 14],
        splitLine: { show: false },
        itemStyle: { borderColor: c['--card'], borderWidth: 3, color: 'transparent' },
        yearLabel: { show: false },
        monthLabel: { color: c['--muted-foreground'], fontSize: 11 },
        dayLabel: { color: c['--muted-foreground'], fontSize: 10, firstDay: 1, nameMap: ['D', 'L', 'M', 'M', 'J', 'V', 'S'] },
      },
      series: [
        { type: 'heatmap', coordinateSystem: 'calendar', data },
        {
          type: 'scatter',
          coordinateSystem: 'calendar',
          data: marks,
          symbolSize: 6,
          itemStyle: { color: c['--sev-critical'] },
          silent: true,
          z: 3,
        },
      ],
    };
    return { option: opt, nAnom: marks.length };
  }, [days, c, t]);

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-card-foreground">{t('finops.v2.calendarTitle')}</h2>
        <span
          className="tnum rounded-full px-2 py-0.5 text-[11px] font-medium"
          style={{ color: 'var(--sev-critical)', background: 'color-mix(in oklch, var(--sev-critical) 14%, transparent)' }}
        >
          {nAnom} {t('finops.v2.anomalies')}
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">{t('finops.v2.calendarHelp')}</p>
      {days.length === 0 ? (
        <p className="p-6 text-center text-sm text-muted-foreground">{t('finops.noData')}</p>
      ) : (
        <EChart option={option} height={170} ariaLabel={t('finops.v2.calendarTitle')} />
      )}
    </section>
  );
}

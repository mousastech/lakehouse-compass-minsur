import { useMemo } from 'react';
import { useT } from '../../lib/i18n';
import { useLiveRows } from '../../lib/analytics';
import { toNum, toStr } from '../../lib/rows';
import { EChart, useCssColors, CHROME_VARS, baseTooltip, axisStyle, type EChartsOption } from './EChart';
import { compactUsd } from './costModel';

const CONF_VAR: Record<string, string> = { high: '--domain-finops', medium: '--sev-medium', low: '--sev-low' };

/** Effort × monthly savings for the FinOps recommendations: bubble size = monthly
 * spend of the resource, colour = confidence. Top-left quadrant = quick wins. */
export function SavingsMatrix({ ws }: { ws: string }) {
  const t = useT();
  const { rows } = useLiveRows('finops_recommendations', '/api/rows/finops_recommendations', ws);
  const c = useCssColors([...CHROME_VARS, ...Object.values(CONF_VAR), '--domain-finops']);

  const recs = useMemo(
    () =>
      rows
        .map((r) => ({
          title: toStr(r.rule_title),
          resource: toStr(r.resource_name) || '—',
          effort: toNum(r.effort_score),
          savings: toNum(r.savings_point_usd),
          low: toNum(r.savings_low_usd),
          high: toNum(r.savings_high_usd),
          spend: toNum(r.monthly_spend_usd),
          confidence: toStr(r.confidence) || 'low',
        }))
        .filter((r) => r.savings > 0),
    [rows],
  );

  const option = useMemo<EChartsOption>(() => {
    const maxSpend = Math.max(1, ...recs.map((r) => r.spend));
    const maxEffort = Math.max(1, ...recs.map((r) => r.effort));
    const midX = maxEffort / 2;
    const midY = Math.max(...recs.map((r) => r.savings), 1) / 2;
    const ax = axisStyle(c);
    return {
      grid: { left: 8, right: 16, top: 16, bottom: 28, containLabel: true },
      tooltip: {
        trigger: 'item',
        ...baseTooltip(c),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        formatter: (p: any) => {
          const r = recs[p.dataIndex];
          return `<b>${r.title}</b><br/>${r.resource}<br/>${t('finops.v2.savings')}: <b>${compactUsd(r.savings)}</b>/${t('finops.v2.month')} (${compactUsd(r.low)}–${compactUsd(r.high)})<br/>${t('finops.rec.confidence')}: ${t('finops.rec.conf.' + r.confidence)}`;
        },
      },
      xAxis: { type: 'value', name: t('finops.v2.effort'), nameLocation: 'middle', nameGap: 22, min: 0, ...ax, nameTextStyle: { color: c['--muted-foreground'], fontSize: 11 } },
      yAxis: {
        type: 'value',
        min: 0,
        ...ax,
        axisLabel: { ...ax.axisLabel, formatter: (v: number) => compactUsd(v) },
      },
      series: [
        {
          type: 'scatter',
          data: recs.map((r) => ({
            value: [r.effort, r.savings],
            symbolSize: 10 + 26 * Math.sqrt(r.spend / maxSpend),
            itemStyle: { color: c[CONF_VAR[r.confidence] || '--sev-low'], opacity: 0.8, borderColor: c['--card'], borderWidth: 1 },
          })),
          markArea: {
            silent: true,
            itemStyle: { color: c['--domain-finops'], opacity: 0.07 },
            label: { show: true, position: 'insideTopLeft', color: c['--domain-finops'], fontSize: 11, fontWeight: 600 },
            data: [[{ name: t('finops.v2.quickWins'), xAxis: 0, yAxis: midY }, { xAxis: midX, yAxis: 'max' }]],
          },
        },
      ],
    };
  }, [recs, c, t]);

  if (recs.length === 0) return null;
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-card-foreground">{t('finops.v2.matrixTitle')}</h2>
      <p className="mb-2 text-[11px] text-muted-foreground">{t('finops.v2.matrixHelp')}</p>
      <EChart option={option} height={280} ariaLabel={t('finops.v2.matrixTitle')} />
    </section>
  );
}

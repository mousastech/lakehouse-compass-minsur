import { useMemo, useState } from 'react';
import { useT } from '../../lib/i18n';
import { toNum, toStr } from '../../lib/rows';
import { EChart, useCssColors, CHROME_VARS, baseTooltip, type EChartsOption } from '../finops/EChart';

const SEGMENTS = ['SQL_ONLY', 'LIGHT', 'HEAVY', 'POWER'] as const;
const SEG_VAR: Record<string, string> = {
  SQL_ONLY: '--domain-usage',
  LIGHT: '--domain-finops',
  HEAVY: '--sev-high',
  POWER: '--domain-ai_estate',
};

/** Behavioural user segments (SQL-only / Light / Heavy / Power) with the compute
 * each should run on — the input for policies and shared vs dedicated clusters. */
export function UserSegments({ rows }: { rows: Record<string, unknown>[] }) {
  const t = useT();
  const [seg, setSeg] = useState<string>('');
  const c = useCssColors([...CHROME_VARS, ...Object.values(SEG_VAR)]);
  const users = useMemo(
    () =>
      rows
        .map((r) => ({
          user: toStr(r.user),
          segment: toStr(r.segment),
          recommended: toStr(r.recommended),
          sql: toNum(r.sql_queries),
          p95: toNum(r.sql_p95_ms),
          dbus: toNum(r.classic_dbus),
          nb: toNum(r.notebook_events),
        }))
        .sort((a, b) => b.dbus - a.dbus || b.sql - a.sql),
    [rows],
  );
  const counts = useMemo(() => SEGMENTS.map((s) => users.filter((u) => u.segment === s).length), [users]);
  const threshold = toNum(rows[0]?.heavy_threshold_dbus);

  const option = useMemo<EChartsOption>(
    () => ({
      tooltip: { trigger: 'item', ...baseTooltip(c), formatter: '{b}: {c} ({d}%)' },
      series: [
        {
          type: 'pie',
          radius: ['52%', '82%'],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: c['--card'], borderWidth: 2 },
          // Counts inside the slices (outside labels were clipped in the narrow column);
          // the legend below names each segment.
          label: { position: 'inside', color: '#fff', fontSize: 12, fontWeight: 600, formatter: (p: { value: number; percent: number }) => (p.percent >= 4 ? String(p.value) : '') },
          labelLine: { show: false },
          data: SEGMENTS.map((s, i) => ({
            name: t(`usage.v2.seg.${s}`),
            value: counts[i],
            seg: s,
            itemStyle: { color: c[SEG_VAR[s]], opacity: seg && seg !== s ? 0.3 : 1 },
          })).filter((d) => d.value > 0),
        },
      ],
    }),
    [counts, seg, c, t],
  );

  if (users.length === 0) return null;
  const shown = seg ? users.filter((u) => u.segment === seg) : users;
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-card-foreground">{t('usage.v2.segTitle')}</h2>
      <p className="mb-3 text-[11px] text-muted-foreground">{t('usage.v2.segHelp').replace('{thr}', threshold.toFixed(0))}</p>
      <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
        <div>
          <EChart option={option} height={220} ariaLabel={t('usage.v2.segTitle')}
            onEvents={{ click: (p) => p?.data?.seg && setSeg(p.data.seg === seg ? '' : p.data.seg) }} />
          <ul className="mt-2 space-y-1.5 text-[11px]">
            {SEGMENTS.map((s) => (
              <li key={s} className="flex gap-2">
                <span className="tnum w-6 shrink-0 text-right font-semibold text-foreground">{counts[SEGMENTS.indexOf(s)]}</span>
                <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: `var(${SEG_VAR[s]})` }} />
                <span><b className="text-foreground">{t(`usage.v2.seg.${s}`)}</b> → {t(`usage.v2.rec.${s}`)}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="max-h-[360px] overflow-auto pr-3 [scrollbar-gutter:stable]">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-card">
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">{t('usage.v2.col.user')}</th>
                <th className="py-2 pr-3 font-medium">{t('usage.v2.col.segment')}</th>
                <th className="py-2 pr-3 text-right font-medium">SQL</th>
                <th className="py-2 pr-3 text-right font-medium">p95</th>
                <th className="py-2 pr-3 text-right font-medium">{t('usage.v2.col.dbus')}</th>
                <th className="py-2 pr-2 text-right font-medium">{t('usage.v2.col.notebook')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.slice(0, 200).map((u) => (
                <tr key={u.user} className="border-b border-border/50">
                  <td className="max-w-[240px] truncate py-1.5 pr-3" title={u.user}>{u.user}</td>
                  <td className="py-1.5 pr-3">
                    <span className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{ color: `var(${SEG_VAR[u.segment]})`, background: `color-mix(in oklch, var(${SEG_VAR[u.segment]}) 15%, transparent)` }}>
                      {t(`usage.v2.seg.${u.segment}`)}
                    </span>
                  </td>
                  <td className="tnum py-1.5 pr-3 text-right">{u.sql}</td>
                  <td className="tnum py-1.5 pr-3 text-right text-muted-foreground">{u.p95 ? `${(u.p95 / 1000).toFixed(1)}s` : '—'}</td>
                  <td className="tnum py-1.5 pr-3 text-right">{u.dbus.toFixed(1)}</td>
                  <td className="tnum py-1.5 pr-2 text-right text-muted-foreground">{u.nb}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

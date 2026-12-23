import { useMemo } from 'react';
import { ShieldCheck, Zap, Tag, Cloud } from 'lucide-react';
import { useT } from '../../lib/i18n';
import { useLiveRows } from '../../lib/analytics';
import { toNum, toStr, toBool } from '../../lib/rows';
import { KpiCard } from '../KpiCard';
import { compactUsd } from './costModel';

const GR_KEY: Record<string, string> = { 'DBU/hour cap': 'dbu', 'auto-termination': 'autoterm', 'mandatory tags': 'tags' };

function pct(n: number, d: number): string {
  return d > 0 ? `${Math.round((100 * n) / d)}%` : '—';
}

/** Cost guardrails on classic compute: clusters under a policy, spot workers,
 * tagged clusters and Photon spend, plus the policies missing guardrails. */
export function ComputeGuardrails({ ws }: { ws: string }) {
  const t = useT();
  const cl = useLiveRows('compute_guardrails', '/api/rows/compute_guardrails', ws);
  const pol = useLiveRows('policy_guardrails', '/api/rows/policy_guardrails', ws);

  const k = useMemo(() => {
    const rows = cl.rows;
    const interactive = rows.filter((r) => ['UI', 'API'].includes(toStr(r.cluster_source)));
    const withWorkers = rows.filter((r) => toBool(r.has_workers));
    return {
      interactive: interactive.length,
      withPolicy: interactive.filter((r) => toBool(r.has_policy)).length,
      withWorkers: withWorkers.length,
      spot: withWorkers.filter((r) => toStr(r.spot) === 'spot').length,
      total: rows.length,
      tagged: rows.filter((r) => toBool(r.tagged)).length,
      photon: rows.reduce((a, r) => a + toNum(r.photon_cost_30d), 0),
    };
  }, [cl.rows]);

  const policies = useMemo(
    () =>
      pol.rows.map((r) => {
        let missing: string[] = [];
        try {
          missing = JSON.parse(toStr(r.missing_json) || '[]');
        } catch {
          missing = [];
        }
        return { name: toStr(r.name), missing };
      }),
    [pol.rows],
  );

  if (cl.rows.length === 0 && pol.rows.length === 0) return null;
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-card-foreground">{t('finops.v2.guardTitle')}</h2>
      <p className="mb-3 text-[11px] text-muted-foreground">{t('finops.v2.guardHelp')}</p>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard label={t('finops.v2.guardPolicy')} value={pct(k.withPolicy, k.interactive)} sub={`${k.withPolicy}/${k.interactive} ${t('finops.v2.interactive')}`} accentVar="--domain-governance" icon={<ShieldCheck className="h-4 w-4" />} />
        <KpiCard label={t('finops.v2.guardSpot')} value={pct(k.spot, k.withWorkers)} sub={`${k.spot}/${k.withWorkers} ${t('finops.v2.withWorkers')}`} accentVar="--domain-finops" icon={<Cloud className="h-4 w-4" />} />
        <KpiCard label={t('finops.v2.guardTagged')} value={pct(k.tagged, k.total)} sub={`${k.tagged}/${k.total} clusters`} accentVar="--domain-usage" icon={<Tag className="h-4 w-4" />} />
        <KpiCard label={t('finops.v2.guardPhoton')} value={compactUsd(k.photon)} sub={t('finops.v2.guardPhotonSub')} accentVar="--domain-performance" icon={<Zap className="h-4 w-4" />} />
      </div>
      {policies.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">{t('finops.v2.policy')}</th>
                <th className="py-2 font-medium">{t('finops.v2.missingGuardrails')}</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => (
                <tr key={p.name} className="border-b border-border/50">
                  <td className="py-1.5 pr-3">{p.name}</td>
                  <td className="py-1.5">
                    {p.missing.length === 0 ? (
                      <span className="text-xs" style={{ color: 'var(--domain-finops)' }}>✓ {t('finops.v2.allGuardrails')}</span>
                    ) : (
                      <span className="flex flex-wrap gap-1">
                        {p.missing.map((m) => (
                          <span key={m} className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{ color: 'var(--sev-medium)', background: 'color-mix(in oklch, var(--sev-medium) 15%, transparent)' }}>
                            {t(`finops.v2.gr.${GR_KEY[m] || 'tags'}`)}
                          </span>
                        ))}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

import { useEffect, useState } from 'react';
import { Sparkles, Target } from 'lucide-react';
import { useT, useI18n } from '../lib/i18n';

// Domain Readiness · increment 3 — AI pilot plan (domain + KPI + 30/60/90 actions by layer).
// Reads the manual checklist the team attested (localStorage, same key as DomainReadinessView).

interface Action { layer: number; check_id?: string; action: string; owner_role: string; done_when: string }
interface Phase { horizon: string; goal: string; actions: Action[] }
interface Plan { pilot_kpi: string; pilot_question: string; why: string; phases: Phase[]; risks?: string[]; success_metrics?: string[] }

export function DomainPlanPanel({ ws, domain }: { ws: string; domain: string }) {
  const t = useT();
  const { lang } = useI18n();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [meta, setMeta] = useState<{ model?: string; actor?: string; at?: string }>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    setPlan(null);
    fetch(`/api/domain/plan?ws=${encodeURIComponent(ws)}&domain=${encodeURIComponent(domain)}`)
      .then((r) => r.json())
      .then((b) => { if (b?.plan) { setPlan(b.plan); setMeta(b); } })
      .catch(() => undefined);
  }, [ws, domain]);

  async function generate() {
    setBusy(true);
    setErr('');
    try {
      let manual: Record<string, boolean> = {};
      try {
        manual = JSON.parse(localStorage.getItem(`compass_domready_manual:${domain}`) || '{}');
      } catch {
        manual = {};
      }
      const r = await fetch('/api/domain/plan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ws, domain, manual, lang }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
      setPlan(b.plan);
      setMeta(b);
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-card-foreground">{t('domplan.title')}</h2>
            <p className="mt-1 text-xs text-muted-foreground">{t('domplan.sub')}</p>
          </div>
          <button disabled={busy} onClick={generate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
            <Sparkles className="h-3.5 w-3.5" /> {busy ? t('domready.fix.working') : plan ? t('domplan.regenerate') : t('domplan.generate')}
          </button>
        </div>
        {err && <p className="mt-2 text-xs" style={{ color: 'var(--sev-high)' }}>{err}</p>}
      </section>

      {plan && (
        <>
          <section className="rounded-2xl border border-border bg-card p-5">
            <div className="flex items-start gap-3">
              <Target className="mt-1 h-5 w-5 shrink-0 text-primary" />
              <div className="min-w-0 space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('domplan.kpi')}</div>
                <div className="text-lg font-semibold text-card-foreground">{plan.pilot_kpi}</div>
                <div className="text-sm text-foreground"><span className="text-muted-foreground">{t('domplan.question')}:</span> “{plan.pilot_question}”</div>
                <p className="text-sm text-muted-foreground">{plan.why}</p>
              </div>
            </div>
          </section>

          <section className="grid gap-4 lg:grid-cols-3">
            {(plan.phases || []).map((ph) => (
              <div key={ph.horizon} className="rounded-2xl border border-border bg-card p-4">
                <div className="flex items-baseline justify-between">
                  <span className="rounded-md bg-foreground px-2 py-0.5 text-xs font-bold text-background">{ph.horizon}</span>
                </div>
                <div className="mt-2 text-sm font-semibold text-card-foreground">{ph.goal}</div>
                <ul className="mt-3 space-y-2">
                  {(ph.actions || []).map((a, i) => (
                    <li key={i} className="rounded-lg border border-border/70 p-2.5">
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span className="rounded bg-muted px-1.5 py-0.5 font-semibold text-foreground">{t('domready.layer')} {a.layer}</span>
                        {a.check_id && <span className="font-mono text-muted-foreground">{a.check_id}</span>}
                        <span className="text-muted-foreground">· {a.owner_role}</span>
                      </div>
                      <div className="mt-1 text-xs text-card-foreground">{a.action}</div>
                      <div className="mt-1 text-[11px] text-muted-foreground">✓ {a.done_when}</div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>

          <section className="grid gap-4 md:grid-cols-2">
            {!!plan.success_metrics?.length && (
              <div className="rounded-2xl border border-border bg-card p-4">
                <div className="mb-2 text-sm font-semibold text-card-foreground">{t('domplan.metrics')}</div>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">{plan.success_metrics.map((m, i) => <li key={i}>{m}</li>)}</ul>
              </div>
            )}
            {!!plan.risks?.length && (
              <div className="rounded-2xl border border-border bg-card p-4">
                <div className="mb-2 text-sm font-semibold text-card-foreground">{t('domplan.risks')}</div>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">{plan.risks.map((m, i) => <li key={i}>{m}</li>)}</ul>
              </div>
            )}
          </section>
          <p className="text-[11px] text-muted-foreground">{t('domplan.by')} {meta.model} · {meta.actor} · {String(meta.at || '').slice(0, 16).replace('T', ' ')}</p>
        </>
      )}
    </div>
  );
}

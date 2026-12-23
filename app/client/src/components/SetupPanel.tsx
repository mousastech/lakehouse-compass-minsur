import { useCallback, useEffect, useState } from 'react';
import { Network, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import { useT } from '../lib/i18n';

interface StepRow { run_id: string; mode: string; step: string; workspace_id: string; status: string; detail: string; actor: string; at: string }

const STATUS_VAR: Record<string, string> = {
  done: '--domain-finops', ok: '--domain-finops', planned: '--primary', skipped: '--muted-foreground',
  needs_admin: '--sev-medium', failed: '--sev-critical',
};

/** Multi-workspace setup + governed LLM proxy (compass_setup job). Admins run a
 * dry-run (plan) or apply; every step is listed with its status and, when an
 * admin of another workspace or catalog owner must act, the exact action. */
export function SetupPanel() {
  const t = useT();
  const [isAdmin, setIsAdmin] = useState(false);
  const [rows, setRows] = useState<StepRow[]>([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');

  const load = useCallback(() => {
    fetch('/api/setup/runs').then((r) => r.json()).then((j) => setRows(j.rows || [])).catch(() => setRows([]));
  }, []);
  useEffect(() => {
    fetch('/api/admins').then((r) => (r.ok ? r.json() : null)).then((j) => setIsAdmin(!!j?.me?.is_admin)).catch(() => setIsAdmin(false));
    load();
  }, [load]);

  const run = async (mode: 'dry_run' | 'apply') => {
    setBusy(mode);
    setMsg('');
    try {
      const r = await fetch('/api/setup/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      setMsg(t('setup.started').replace('{run}', String(j.run_id)));
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  const counts = rows.reduce<Record<string, number>>((a, r) => ({ ...a, [r.status]: (a[r.status] || 0) + 1 }), {});
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-card-foreground">
            <Network className="h-4 w-4" style={{ color: 'var(--primary)' }} /> {t('setup.title')}
          </h2>
          <p className="max-w-2xl text-[11px] text-muted-foreground">{t('setup.help')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={load} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
            <RefreshCw className="h-3.5 w-3.5" /> {t('setup.refresh')}
          </button>
          {isAdmin && (
            <>
              <button type="button" disabled={!!busy} onClick={() => void run('dry_run')}
                className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50">
                <Play className="h-3.5 w-3.5" /> {t('setup.dryRun')}
              </button>
              <button type="button" disabled={!!busy} onClick={() => { if (window.confirm(t('setup.confirmApply'))) void run('apply'); }}
                className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                style={{ background: 'var(--primary)', color: 'var(--primary-foreground)' }}>
                <ShieldCheck className="h-3.5 w-3.5" /> {t('setup.apply')}
              </button>
            </>
          )}
        </div>
      </div>
      {msg && <p className="mb-2 text-xs text-muted-foreground">{msg}</p>}
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('setup.noRuns')}</p>
      ) : (
        <>
          <p className="mb-2 text-[11px] text-muted-foreground">
            {rows[0].mode === 'apply' ? t('setup.lastApply') : t('setup.lastDry')} · {new Date(rows[0].at).toLocaleString()}
            {rows[0].actor ? ` · ${rows[0].actor}` : ''} ·{' '}
            {Object.entries(counts).map(([k, v]) => `${t(`setup.st.${k}`)} ${v}`).join(' · ')}
          </p>
          <div className="max-h-[420px] overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-card">
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-1.5 pr-3 font-medium">{t('setup.col.step')}</th>
                  <th className="py-1.5 pr-3 font-medium">Workspace</th>
                  <th className="py-1.5 pr-3 font-medium">{t('setup.col.status')}</th>
                  <th className="py-1.5 font-medium">{t('setup.col.detail')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.step}-${r.workspace_id}`} className="border-b border-border/50 align-top">
                    <td className="tnum py-1.5 pr-3 text-xs">{r.step}</td>
                    <td className="tnum py-1.5 pr-3 text-xs text-muted-foreground">{r.workspace_id}</td>
                    <td className="py-1.5 pr-3">
                      <span className="whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{ color: `var(${STATUS_VAR[r.status] || '--muted-foreground'})`, background: `color-mix(in oklch, var(${STATUS_VAR[r.status] || '--muted-foreground'}) 14%, transparent)` }}>
                        {t(`setup.st.${r.status}`)}
                      </span>
                    </td>
                    <td className="py-1.5 text-xs text-muted-foreground">{r.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

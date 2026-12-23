import { useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { useT } from '../lib/i18n';
import { fmtDate } from '../lib/format';

export interface AgentGov {
  endpoint?: string;
  usage_tracking?: boolean;
  payload_logging?: boolean;
  guardrails?: boolean;
  fully_governed?: boolean;
  accepted?: { reason: string; actor: string; at: string } | null;
}

/** AIG-004 status for the agent endpoint. Not governed → warning, with an
 * "Accept deviation" action for Compass admins (justification required, audited).
 * Accepted → a quiet badge with who/when/why; the finding itself stays open. */
export function AigAcceptance({ gov, onChange, compact = false }: { gov: AgentGov; onChange: (g: AgentGov) => void; compact?: boolean }) {
  const t = useT();
  const [isAdmin, setIsAdmin] = useState(false);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    fetch('/api/admins')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setIsAdmin(!!j?.me?.is_admin))
      .catch(() => setIsAdmin(false));
  }, []);

  if (gov.fully_governed !== false) return null;

  const call = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setErr('');
    try {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      onChange({ ...gov, accepted: j.accepted ?? null });
      setOpen(false);
      setReason('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const facts = `usage_tracking=${String(!!gov.usage_tracking)}, guardrails=${String(!!gov.guardrails)}, payload_logging=${String(!!gov.payload_logging)}`;

  if (gov.accepted) {
    return (
      <div className={`${compact ? 'mx-3 mt-3' : ''} flex flex-wrap items-center gap-2 rounded-lg border border-border px-2.5 py-1.5 text-[11px] text-muted-foreground`}
        title={`${gov.accepted.reason}\n${facts}`}>
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
        <span>
          {t('aig.accepted')} <b className="text-foreground">{gov.accepted.actor}</b> · {fmtDate(gov.accepted.at)} [AIG-004]
        </span>
        {isAdmin && (
          <button type="button" disabled={busy} onClick={() => void call('/api/agent/governance/revoke', {})}
            className="ml-auto underline-offset-2 hover:text-foreground hover:underline">
            {t('aig.revoke')}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={`${compact ? 'm-3' : ''} rounded-lg border p-2.5 text-xs`} style={{ borderColor: 'var(--sev-medium)', color: 'var(--sev-medium)' }}>
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="flex-1">
          {t('agent.govGap')} — {facts}. {t('agent.govGapNote')} [AIG-004]
        </span>
        {isAdmin && !open && (
          <button type="button" onClick={() => setOpen(true)}
            className="shrink-0 rounded-md border px-2 py-0.5 font-medium hover:bg-muted" style={{ borderColor: 'var(--sev-medium)' }}>
            {t('aig.accept')}
          </button>
        )}
      </div>
      {open && (
        <div className="mt-2 space-y-2 text-foreground">
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2}
            placeholder={t('aig.reasonPlaceholder')}
            className="w-full rounded-md border border-border bg-background p-2 text-xs" />
          <div className="flex items-center gap-2">
            <button type="button" disabled={busy || reason.trim().length < 10}
              onClick={() => void call('/api/agent/governance/accept', { reason })}
              className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50">
              {t('aig.confirm')}
            </button>
            <button type="button" onClick={() => setOpen(false)} className="text-xs text-muted-foreground hover:text-foreground">{t('aig.cancel')}</button>
            <span className="text-[11px] text-muted-foreground">{t('aig.auditNote')}</span>
          </div>
          {err && <p className="text-[11px]" style={{ color: 'var(--sev-critical)' }}>{err}</p>}
        </div>
      )}
    </div>
  );
}

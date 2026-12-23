import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { useT } from '../lib/i18n';

interface ScanStatus {
  available?: boolean;
  running?: boolean;
  phase?: 'starting' | 'running';
  elapsed_seconds?: number;
  progress?: number | null;
  url?: string;
  last?: { run_id: number; result: string; ended_at: number; url?: string } | null;
}

/** Fired by any screen that just triggered a scan, so the indicator polls now. */
export const SCAN_STARTED_EVENT = 'compass:scan-started';

const mins = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)} min`);

/**
 * Global scan indicator: a spinning ring + elapsed time + estimated progress in the
 * top bar, a thin animated bar across the top of the page while the scan job runs,
 * and a "scan finished — refresh" notice when it completes. Polls /api/scan/status
 * every 15 s while running, 60 s otherwise.
 */
export function ScanIndicator() {
  const t = useT();
  const [st, setSt] = useState<ScanStatus>({});
  const [finished, setFinished] = useState<ScanStatus['last'] | null>(null);
  const wasRunning = useRef(false);
  const timer = useRef<number | undefined>(undefined);

  const poll = useCallback(async () => {
    try {
      const r = await fetch('/api/scan/status');
      const j = (await r.json()) as ScanStatus;
      setSt(j);
      if (wasRunning.current && !j.running && j.last) setFinished(j.last);
      wasRunning.current = !!j.running;
    } catch {
      /* keep last state */
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const loop = async () => {
      await poll();
      if (alive) timer.current = window.setTimeout(loop, wasRunning.current ? 15000 : 60000);
    };
    void loop();
    const kick = () => {
      window.clearTimeout(timer.current);
      wasRunning.current = true; // optimistic: show it right away
      setSt((s) => ({ ...s, running: true, phase: 'starting', elapsed_seconds: 0, progress: 0 }));
      window.setTimeout(() => void loop(), 4000);
    };
    window.addEventListener(SCAN_STARTED_EVENT, kick);
    return () => {
      alive = false;
      window.clearTimeout(timer.current);
      window.removeEventListener(SCAN_STARTED_EVENT, kick);
    };
  }, [poll]);

  const pct = st.progress ?? null;
  return (
    <>
      {st.running && (
        <div className="pointer-events-none fixed inset-x-0 top-0 z-50 h-[3px] overflow-hidden" role="progressbar"
          aria-label={t('scan.running')} aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
          {st.phase === 'starting' || pct === null ? (
            <div className="compass-scan-indeterminate h-full w-1/3" style={{ background: 'var(--primary)' }} />
          ) : (
            <div className="h-full transition-[width] duration-1000 ease-out" style={{ width: `${Math.max(3, pct)}%`, background: 'var(--primary)' }} />
          )}
        </div>
      )}

      {st.running ? (
        <a href={st.url} target="_blank" rel="noopener noreferrer" title={t('scan.openRun')}
          className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium"
          style={{ borderColor: 'color-mix(in oklch, var(--primary) 45%, transparent)', color: 'var(--primary)' }}>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>{st.phase === 'starting' ? t('scan.starting') : t('scan.running')}</span>
          <span className="tnum text-muted-foreground">
            · {mins(st.elapsed_seconds || 0)}{pct !== null && st.phase !== 'starting' ? ` · ~${pct}%` : ''}
          </span>
        </a>
      ) : finished ? (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-xs"
          style={{ color: finished.result === 'SUCCESS' ? 'var(--domain-finops)' : 'var(--sev-critical)' }}>
          {finished.result === 'SUCCESS' ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
          {finished.result === 'SUCCESS' ? t('scan.done') : t('scan.failed')}
          {finished.result === 'SUCCESS' ? (
            <button type="button" onClick={() => window.location.reload()}
              className="ml-1 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-foreground hover:bg-muted">
              <RefreshCw className="h-3 w-3" /> {t('scan.refresh')}
            </button>
          ) : (
            finished.url && (
              <a href={finished.url} target="_blank" rel="noopener noreferrer" className="ml-1 inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline">
                {t('scan.openRun')} <ExternalLink className="h-3 w-3" />
              </a>
            )
          )}
        </span>
      ) : null}
    </>
  );
}

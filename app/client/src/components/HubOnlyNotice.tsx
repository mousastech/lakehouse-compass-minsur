import { Info } from 'lucide-react';
import { useT } from '../lib/i18n';
import { useWorkspace } from '../lib/workspace';

/** Shown on hub-only domains (UC metadata, storage, readiness) when a remote
 * workspace is selected: these are diagnosed from the hub workspace only. */
export function HubOnlyNotice() {
  const t = useT();
  const { ws, homeWs, workspaces, setWs } = useWorkspace();
  if (!homeWs || !ws || ws === homeWs) return null;
  const home = workspaces.find((w) => w.id === homeWs);
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-4 py-3 text-sm"
      style={{ borderColor: 'color-mix(in oklch, var(--sev-info) 45%, var(--border))' }}>
      <Info className="h-4 w-4 shrink-0" style={{ color: 'var(--sev-info)' }} />
      <span className="text-card-foreground">{t('hub.onlyNotice')}</span>
      {home && (
        <button type="button" onClick={() => setWs(home.id)}
          className="rounded-md border border-border px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted">
          {t('hub.goHome')} {home.name}
        </button>
      )}
    </div>
  );
}

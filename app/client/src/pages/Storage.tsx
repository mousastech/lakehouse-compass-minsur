import { useMemo, useState } from 'react';
import { HardDrive, Info } from 'lucide-react';
import { useLiveRows } from '../lib/analytics';
import { toBool, toNum, toStr } from '../lib/rows';
import { useT } from '../lib/i18n';
import { useWorkspace } from '../lib/workspace';
import { KpiCard } from '../components/KpiCard';
import { NotAvailable, SourceBadge } from '../components/SourceBadge';
import { FindingsList } from '../components/FindingsList';
import { FillerRows, Pager, usePaged } from '../components/Pager';

// Storage hygiene (D26). Reads the scan's storage_summary + storage_tables (latest scan
// per workspace). Drafting fixes posts to /api/storage/propose — admins only, and the
// drafts land on Changes as NEEDS_INFO; Compass never executes them.

type Filter = 'STO-001' | 'STO-002' | 'STO-003' | 'STO-004' | 'STO-005' | 'STO-010' | 'STO-011' | 'all';
const FILTERS: Filter[] = ['STO-001', 'STO-002', 'STO-003', 'STO-004', 'STO-005', 'STO-010', 'STO-011', 'all'];
type Kind = 'quarantine' | 'predictive_optimization' | 'bloat' | 'liquid_clustering';
const PROPOSE: Partial<Record<Filter, Kind>> = {
  'STO-001': 'quarantine',
  'STO-002': 'quarantine',
  'STO-010': 'quarantine',
  'STO-003': 'predictive_optimization',
  'STO-004': 'bloat',
  'STO-005': 'liquid_clustering',
};
const PROPOSE_KEY: Record<Kind, string> = {
  quarantine: 'storage.proposeQuarantine',
  predictive_optimization: 'storage.proposePo',
  bloat: 'storage.proposeBloat',
  liquid_clustering: 'storage.proposeLc',
};
const STATUS_VAR: Record<string, string> = {
  written_unread: '--sev-high',
  idle: '--sev-medium',
  unread: '--sev-low',
  read: '--domain-finops',
};

const gbFmt = (gb: number) =>
  gb >= 1000 ? `${(gb / 1000).toFixed(1)} TB` : gb > 0 && gb < 0.01 ? '<0.01 GB' : `${gb.toFixed(gb < 10 ? 2 : 1)} GB`;
const mbFmt = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : mb > 0 && mb < 0.1 ? '<0.1 MB' : `${mb} MB`);
const usd = (v: number) => `$${v.toLocaleString(undefined, { maximumFractionDigits: v < 100 ? 2 : 0 })}`;

export function Storage() {
  const t = useT();
  const { ws } = useWorkspace();
  const sum = useLiveRows('storage_summary', '/api/rows/storage_summary', ws);
  const tab = useLiveRows('storage_tables', '/api/rows/storage_tables', ws);
  const [filter, setFilter] = useState<Filter>('STO-001');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const s = sum.rows[0] ?? {};
  const rows = useMemo(
    () =>
      tab.rows.map((r) => ({
        fq: `${toStr(r.catalog)}.${toStr(r.schema)}.${toStr(r.table)}`,
        type: toStr(r.table_type),
        gb: r.active_gb == null ? null : toNum(r.active_gb),
        files: r.active_files == null ? null : toNum(r.active_files),
        mb: r.avg_file_mb == null ? null : toNum(r.avg_file_mb),
        po: r.po_enabled == null ? null : toBool(r.po_enabled),
        writeDays: toNum(r.write_days),
        reads: toNum(r.reads),
        readers: toNum(r.readers),
        lastRead: toStr(r.last_read),
        lastAltered: toStr(r.last_altered),
        producer: toStr(r.producer),
        prodUsd: r.producer_usd_month == null ? null : toNum(r.producer_usd_month),
        stoUsd: r.storage_usd_month == null ? null : toNum(r.storage_usd_month),
        saveUsd: toNum(r.savings_usd_month),
        overlapUsd: toNum(r.overlap_usd_month),
        partCols: toStr(r.partition_cols),
        fixKinds: toStr(r.fix_kind).split(',').filter(Boolean),
        owner: toStr(r.uc_owner),
        steward: toStr(r.steward),
        status: toStr(r.status),
        flags: toStr(r.flags).split(',').filter(Boolean),
      })),
    [tab.rows]
  );
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length };
    for (const r of rows) for (const f of r.flags) c[f] = (c[f] ?? 0) + 1;
    return c;
  }, [rows]);
  const shown = useMemo(() => (filter === 'all' ? rows : rows.filter((r) => r.flags.includes(filter))), [rows, filter]);
  const kind = PROPOSE[filter];
  const proposable = kind ? shown.filter((r) => r.fixKinds.includes(kind)) : [];
  const page = usePaged(shown, 12, filter);

  async function propose() {
    if (!kind) return;
    setBusy(true);
    setMsg(null);
    try {
      const targets = proposable.slice(0, kind === 'predictive_optimization' ? 200 : 25).map((r) => r.fq);
      const r = await fetch('/api/storage/propose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ws, kind, targets }),
      });
      const b = await r.json();
      if (!r.ok) setMsg({ ok: false, text: b.error || `HTTP ${r.status}` });
      else
        setMsg({
          ok: b.proposed > 0,
          text: `${b.proposed} ${t('storage.proposed')}` + (b.skipped ? ` · ${b.skipped} ${t('storage.skipped')}` : ''),
        });
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  }

  const loading = sum.loading || tab.loading;
  const empty = !loading && sum.rows.length === 0;
  const windowDays = toNum(s.window_days) || 90;

  return (
    <div className="mx-auto max-w-[1200px] space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-foreground">
            <HardDrive className="h-5 w-5" style={{ color: 'var(--domain-storage)' }} /> {t('nav.storage')}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('storage.help').replace('{d}', String(windowDays))}</p>
        </div>
        <SourceBadge source={sum.source} />
      </div>

      {loading && <p className="text-sm text-muted-foreground">…</p>}
      {empty && <NotAvailable title={t('storage.naTitle')} reason={t('storage.naReason')} />}

      {!loading && !empty && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <KpiCard
              label={t('storage.kpi.active')}
              value={gbFmt(toNum(s.active_gb))}
              sub={`${toNum(s.tables).toLocaleString()} ${t('storage.tables')} · ${toNum(s.managed).toLocaleString()} managed · ${toNum(s.external).toLocaleString()} external`}
              accentVar="--domain-storage"
            />
            <KpiCard
              label={t('storage.kpi.po')}
              value={s.po_on_pct == null ? '—' : `${toNum(s.po_on_pct)}%`}
              sub={`${toNum(s.po_off)} ${t('storage.poOff')}`}
              accentVar={toNum(s.po_off) > 0 ? '--sev-medium' : '--domain-finops'}
            />
            <KpiCard
              label={t('storage.kpi.unread')}
              value={toNum(s.written_unread).toLocaleString()}
              sub={`${usd(toNum(s.written_unread_usd_month))}${t('storage.perMonth')} · ${t('storage.producerCost')}`}
              accentVar={toNum(s.written_unread) > 0 ? '--sev-high' : '--domain-finops'}
            />
            <KpiCard
              label={t('storage.kpi.idle')}
              value={toNum(s.idle).toLocaleString()}
              sub={`${gbFmt(toNum(s.idle_gb))} · ~${usd(toNum(s.idle_usd_month))}${t('storage.perMonth')}`}
              accentVar={toNum(s.idle) > 0 ? '--sev-medium' : '--domain-finops'}
            />
            <KpiCard
              label={t('storage.kpi.savings')}
              value={`${usd(toNum(s.savings_usd_month))}${t('storage.perMonth')}`}
              sub={toNum(s.overlap_removed_usd_month) > 0
                ? `${t('storage.netOf')} ${usd(toNum(s.overlap_removed_usd_month))} ${t('storage.inFinops')}`
                : t('storage.cascadeSub')}
              accentVar="--domain-finops"
            />
          </div>

          <div className="space-y-1 text-xs text-muted-foreground">
            <p className="flex items-start gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('storage.noteLineage')}</p>
            {!toBool(s.time_travel_known) && <p className="flex items-start gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('storage.noteTimeTravel')}</p>}
            {s.partitions_checked != null && toStr(s.partitions_checked) !== 'ok' && <p className="flex items-start gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('storage.notePartitions')}</p>}
            {!toBool(s.steward_known) && <p className="flex items-start gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('storage.noteSteward')}</p>}
            <p className="flex items-start gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {t('storage.notePrice').replace('{p}', String(toNum(s.usd_per_gb_month) || 0.023))}</p>
          </div>

          <section className="rounded-2xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-center gap-2">
              {FILTERS.map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => { setFilter(f); setMsg(null); }}
                  aria-pressed={filter === f}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${filter === f ? 'border-transparent text-white' : 'border-border text-muted-foreground hover:text-card-foreground'}`}
                  style={filter === f ? { background: 'var(--domain-storage)' } : undefined}
                >
                  {t(`storage.f.${f}`)} <span className="tnum opacity-80">{counts[f] ?? 0}</span>
                </button>
              ))}
              {kind && proposable.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void propose()}
                  className="ml-auto rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-card-foreground hover:bg-muted/50 disabled:opacity-50"
                >
                  {busy ? '…' : t(PROPOSE_KEY[kind])}
                </button>
              )}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">{t(`storage.d.${filter}`).replace('{d}', String(windowDays))}</p>
            {msg && (
              <p className="mt-2 text-xs" style={{ color: `var(${msg.ok ? '--domain-finops' : '--sev-high'})` }}>
                {msg.text}{msg.ok && <> · <a className="underline" href="/changes">{t('storage.openChanges')}</a></>}
              </p>
            )}

            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="px-3 py-2 font-medium">{t('storage.col.table')}</th>
                    <th className="px-3 py-2 font-medium">{t('storage.col.status')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('storage.col.size')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('storage.col.files')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('storage.col.usage')}</th>
                    <th className="px-3 py-2 font-medium">{t('storage.col.producer')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('storage.col.cost')}</th>
                    <th className="px-3 py-2 font-medium">{t('storage.col.owner')}</th>
                  </tr>
                </thead>
                <tbody>
                  {page.slice.length === 0 && (
                    <tr><td colSpan={8} className="px-3 py-6 text-center text-xs text-muted-foreground">{t('storage.none')}</td></tr>
                  )}
                  {page.slice.map((r) => (
                    <tr key={r.fq} className="h-11 border-b border-border/50">
                      <td className="max-w-[20rem] px-3 py-2">
                        <div className="truncate font-mono text-xs text-card-foreground" title={r.fq}>{r.fq}</div>
                        <div className="text-[11px] text-muted-foreground">
                          {r.type.toLowerCase().replace('_', ' ')}
                          {r.po === false && <> · <span style={{ color: 'var(--sev-medium)' }}>PO off</span></>}
                          {r.partCols && <> · {t('storage.partitionedBy')} <span className="font-mono">{r.partCols}</span></>}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <span className="whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ color: `var(${STATUS_VAR[r.status] ?? '--muted-foreground'})`, background: `color-mix(in oklch, var(${STATUS_VAR[r.status] ?? '--muted-foreground'}) 14%, transparent)` }}>
                          {t(`storage.s.${r.status}`)}
                        </span>
                      </td>
                      <td className="tnum px-3 py-2 text-right text-xs text-card-foreground">{r.gb == null ? '—' : gbFmt(r.gb)}</td>
                      <td className="tnum px-3 py-2 text-right text-xs text-muted-foreground" title={r.files == null ? '' : `${r.files.toLocaleString()} files`}>
                        {r.mb == null ? '—' : mbFmt(r.mb)}
                      </td>
                      <td className="tnum px-3 py-2 text-right text-xs text-muted-foreground" title={`${t('storage.lastRead')}: ${r.lastRead || '—'} · ${t('storage.lastAltered')}: ${r.lastAltered || '—'}`}>
                        {r.writeDays}d ↓ · {r.reads} ↑{r.readers ? ` (${r.readers})` : ''}
                      </td>
                      <td className="max-w-[10rem] truncate px-3 py-2 font-mono text-[11px] text-muted-foreground" title={r.producer}>{r.producer || '—'}</td>
                      <td className="tnum px-3 py-2 text-right text-xs text-card-foreground">
                        <span title={r.overlapUsd > 0 ? `${t('storage.netOf')} ${usd(r.overlapUsd)} ${t('storage.inFinops')}` : ''}>
                          {r.saveUsd > 0 ? usd(r.saveUsd) : r.prodUsd != null && r.prodUsd > 0 ? usd(r.prodUsd) : r.stoUsd != null ? `~${usd(r.stoUsd)}` : '—'}
                        </span>
                      </td>
                      <td className="max-w-[12rem] px-3 py-2 text-[11px]">
                        <div className="truncate text-card-foreground" title={r.owner}>{r.owner || '—'}</div>
                        <div className="truncate" style={{ color: r.steward ? 'var(--muted-foreground)' : 'var(--sev-medium)' }}>
                          {r.steward ? `${t('storage.steward')}: ${r.steward}` : t('storage.noSteward')}
                        </div>
                      </td>
                    </tr>
                  ))}
                  <FillerRows count={page.filler} cols={8} rowClass="h-11" />
                </tbody>
              </table>
              <Pager {...page} label={t('nav.storage')} />
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">{t('storage.legend')}</p>
          </section>
        </>
      )}

      <FindingsList domain="storage" />
    </div>
  );
}

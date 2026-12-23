import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, MinusCircle, Play, Plus, Save, Sparkles, Trash2, XCircle } from 'lucide-react';
import { useT, useI18n } from '../lib/i18n';

// Domain Readiness · increment 3 — business question set + validation in Genie One / a Genie Agent,
// answered AS THE SIGNED-IN USER. Server: app/server/routes/domain-validate-routes.ts.

interface QNode { id: string; name: string; kind: string; role: string; certified?: boolean }
interface Q { qid?: string; question: string; expected_assets: string[]; expected_sql: string; dirty?: boolean }
interface Result {
  qid: string; question: string; status: string; used_assets_json: string; sql_text: string; answer: string; genie_value: string | null;
  expected_value: string | null; used_expected: unknown; official: unknown; used_raw: unknown; value_match: unknown; passed: unknown;
  error: string | null; conversation_url: string | null;
}

const asBool = (v: unknown): boolean | null => (v == null || v === '' ? null : v === true || v === 'true');
function parseArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  try {
    const p = JSON.parse(String(v || '[]'));
    return Array.isArray(p) ? p.map(String) : [];
  } catch {
    return [];
  }
}

function Tick({ v, label, invert }: { v: boolean | null; label: string; invert?: boolean }) {
  const good = v == null ? null : invert ? !v : v;
  const Icon = good == null ? MinusCircle : good ? CheckCircle2 : XCircle;
  const color = good == null ? 'var(--muted-foreground)' : good ? 'var(--domain-finops)' : 'var(--sev-high)';
  return (
    <span className="inline-flex items-center gap-1 text-[11px]" style={{ color }} title={label}>
      <Icon className="h-3.5 w-3.5" /> {label}
    </span>
  );
}

export function DomainValidatePanel({ ws, domain, nodes }: { ws: string; domain: string; nodes: QNode[] }) {
  const t = useT();
  const { lang } = useI18n();
  const [qs, setQs] = useState<Q[]>([]);
  const [deleted, setDeleted] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [target, setTarget] = useState<'genie_one' | 'space'>('genie_one');
  const [spaces, setSpaces] = useState<{ id: string; title: string }[]>([]);
  const [obo, setObo] = useState(true);
  const [spaceId, setSpaceId] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [results, setResults] = useState<Result[]>([]);
  const [expected, setExpected] = useState(0);
  const poll = useRef<number | null>(null);

  const assets = useMemo(() => nodes.filter((n) => n.kind === 'curated'), [nodes]);
  const qs_ = (u: string) => `${u}?ws=${encodeURIComponent(ws)}&domain=${encodeURIComponent(domain)}`;

  useEffect(() => {
    fetch(qs_('/api/domain/questions')).then((r) => r.json()).then((rows) => setQs(Array.isArray(rows) ? rows : [])).catch(() => setQs([]));
    fetch(qs_('/api/domain/validations')).then((r) => r.json()).then((b) => { setRunId(b.run_id); setResults(b.results || []); }).catch(() => undefined);
    fetch('/api/domain/spaces').then((r) => r.json()).then((b) => { setSpaces(b.spaces || []); setObo(!!b.obo); if ((b.spaces || []).length) setTarget('space'); }).catch(() => undefined);
    setDeleted([]);
    return () => { if (poll.current) window.clearInterval(poll.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws, domain]);

  const update = (i: number, patch: Partial<Q>) => setQs((cur) => cur.map((q, k) => (k === i ? { ...q, ...patch, dirty: true } : q)));

  async function save() {
    setBusy('save');
    setMsg(null);
    try {
      const r = await fetch('/api/domain/questions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ws, domain, items: qs.filter((q) => q.dirty || !q.qid), delete_qids: deleted }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
      setQs(b.questions || []);
      setDeleted([]);
      setMsg({ ok: true, text: t('domval.saved') });
    } catch (e) {
      setMsg({ ok: false, text: String((e as Error).message || e) });
    } finally {
      setBusy('');
    }
  }

  async function suggest() {
    setBusy('suggest');
    setMsg(null);
    try {
      const r = await fetch('/api/domain/questions/suggest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ws, domain, lang }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
      setQs((cur) => [...cur, ...(b.suggestions || []).map((s: Q) => ({ ...s, dirty: true }))]);
      setMsg({ ok: true, text: `${(b.suggestions || []).length} ${t('domval.suggested')}` });
    } catch (e) {
      setMsg({ ok: false, text: String((e as Error).message || e) });
    } finally {
      setBusy('');
    }
  }

  async function validate() {
    setBusy('run');
    setMsg(null);
    try {
      const r = await fetch('/api/domain/validate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ws, domain, target, space_id: spaceId }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
      setRunId(b.run_id);
      setResults([]);
      setExpected(b.questions);
      const started = Date.now();
      if (poll.current) window.clearInterval(poll.current);
      poll.current = window.setInterval(async () => {
        const res = await fetch(`${qs_('/api/domain/validations')}&run_id=${b.run_id}`).then((x) => x.json()).catch(() => null);
        if (res?.results) setResults(res.results);
        if ((res?.results?.length ?? 0) >= b.questions || Date.now() - started > 6 * 60_000) {
          if (poll.current) window.clearInterval(poll.current);
          poll.current = null;
          setBusy('');
        }
      }, 4000);
    } catch (e) {
      setMsg({ ok: false, text: String((e as Error).message || e) });
      setBusy('');
    }
  }

  const passed = results.filter((r) => asBool(r.passed)).length;
  const dirty = qs.some((q) => q.dirty || !q.qid) || deleted.length > 0;

  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-border bg-card p-5">
        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-card-foreground">{t('domval.title')}</h2>
          <span className="text-xs text-muted-foreground">{qs.length} {t('domval.questions')}</span>
        </div>
        <p className="mb-4 text-xs text-muted-foreground">{t('domval.sub')}</p>

        <div className="space-y-3">
          {qs.map((q, i) => (
            <div key={q.qid || `new-${i}`} className="rounded-xl border border-border/70 p-3">
              <div className="flex items-start gap-2">
                <span className="mt-2 font-mono text-[11px] text-muted-foreground">{i + 1}</span>
                <input
                  value={q.question}
                  onChange={(e) => update(i, { question: e.target.value })}
                  placeholder={t('domval.questionPh')}
                  className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
                />
                <button
                  title={t('domval.delete')}
                  onClick={() => { if (q.qid) setDeleted((d) => [...d, q.qid!]); setQs((cur) => cur.filter((_, k) => k !== i)); }}
                  className="rounded-lg p-2 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
              <div className="mt-2 grid gap-2 pl-5 md:grid-cols-2">
                <div>
                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">{t('domval.expectedAssets')}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {q.expected_assets.map((a) => (
                      <span key={a} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 font-mono text-[11px] text-foreground">
                        {a.split('.').pop()}
                        <button onClick={() => update(i, { expected_assets: q.expected_assets.filter((x) => x !== a) })} className="text-muted-foreground hover:text-foreground">×</button>
                      </span>
                    ))}
                    <select
                      value=""
                      onChange={(e) => e.target.value && update(i, { expected_assets: [...new Set([...q.expected_assets, e.target.value])] })}
                      className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground"
                    >
                      <option value="">+ {t('domval.addAsset')}</option>
                      {assets.map((n) => (
                        <option key={n.id} value={n.id.toLowerCase()}>{n.name}{n.certified ? ' ✓' : ''}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">{t('domval.expectedSql')}</div>
                  <textarea
                    value={q.expected_sql}
                    onChange={(e) => update(i, { expected_sql: e.target.value })}
                    rows={2}
                    placeholder="SELECT COUNT(*) FROM cat.schema.table"
                    className="w-full rounded-lg border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground"
                  />
                </div>
              </div>
            </div>
          ))}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button onClick={() => setQs((c) => [...c, { question: '', expected_assets: [], expected_sql: '', dirty: true }])}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted">
            <Plus className="h-3.5 w-3.5" /> {t('domval.add')}
          </button>
          <button disabled={!!busy} onClick={suggest}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50">
            <Sparkles className="h-3.5 w-3.5" /> {busy === 'suggest' ? t('domready.fix.working') : t('domval.suggest')}
          </button>
          <button disabled={!!busy || !dirty} onClick={save}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50">
            <Save className="h-3.5 w-3.5" /> {busy === 'save' ? t('domready.fix.working') : t('domval.save')}
          </button>
          {msg && <span className="text-xs" style={{ color: msg.ok ? 'var(--domain-finops)' : 'var(--sev-high)' }}>{msg.text}</span>}
        </div>
      </section>

      <section className="rounded-2xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold text-card-foreground">{t('domval.runTitle')}</h2>
          <label className="inline-flex items-center gap-1.5 text-xs text-foreground">
            <input type="radio" checked={target === 'genie_one'} onChange={() => setTarget('genie_one')} /> Genie One
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs text-foreground">
            <input type="radio" checked={target === 'space'} onChange={() => setTarget('space')} /> Genie Agent
          </label>
          {target === 'space' && (
            <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)} className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground">
              <option value="">{t('domval.pickSpace')}</option>
              {spaces.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
            </select>
          )}
          <button
            disabled={!!busy || dirty || !qs.length || (target === 'space' && !spaceId)}
            onClick={validate}
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            title={dirty ? t('domval.saveFirst') : ''}
          >
            <Play className="h-3.5 w-3.5" /> {busy === 'run' ? `${t('domval.running')} ${results.length}/${expected}` : t('domval.run')}
          </button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{obo ? t('domval.asYou') : t('domval.noObo')}</p>

        {runId && (
          <div className="mt-4 space-y-2">
            <div className="flex items-baseline gap-3">
              <span className="tnum text-2xl font-semibold" style={{ color: passed === results.length && results.length ? 'var(--domain-finops)' : 'var(--sev-medium)' }}>
                {passed}/{results.length}
              </span>
              <span className="text-xs text-muted-foreground">{t('domval.passed')} · {runId}</span>
            </div>
            {results.map((r) => (
              <ResultRow key={r.qid} r={r} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function ResultRow({ r }: { r: Result }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const used = parseArr(r.used_assets_json);
  const ok = asBool(r.passed);
  return (
    <div className="rounded-lg border border-border/70">
      <button onClick={() => setOpen(!open)} className="flex w-full items-start gap-3 p-3 text-left hover:bg-muted/40">
        {r.status === 'ERROR' ? <XCircle className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--sev-high)' }} />
          : ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--domain-finops)' }} />
          : <XCircle className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--sev-medium)' }} />}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-card-foreground">{r.question}</div>
          {r.status === 'ERROR' ? (
            <div className="mt-0.5 text-xs" style={{ color: 'var(--sev-high)' }}>{r.error}</div>
          ) : (
            <div className="mt-1 flex flex-wrap gap-3">
              <Tick v={asBool(r.used_expected)} label={t('domval.usedExpected')} />
              <Tick v={asBool(r.official)} label={t('domval.official')} />
              <Tick v={asBool(r.used_raw)} label={t('domval.noRaw')} invert />
              <Tick v={asBool(r.value_match)} label={`${t('domval.value')}${r.genie_value != null ? `: ${r.genie_value}` : ''}${r.expected_value != null ? ` / ${r.expected_value}` : ''}`} />
            </div>
          )}
        </div>
        {r.conversation_url && (
          <a href={r.conversation_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
            className="inline-flex shrink-0 items-center gap-1 text-xs text-primary hover:underline">
            {t('domval.open')} <ExternalLink className="h-3 w-3" />
          </a>
        )}
      </button>
      {open && r.status !== 'ERROR' && (
        <div className="space-y-2 border-t border-border/60 px-10 py-3 text-xs">
          <div><span className="font-semibold text-foreground">{t('domval.usedAssets')}:</span> <span className="font-mono text-muted-foreground">{used.join(', ') || '—'}</span></div>
          {r.sql_text && <pre className="max-h-48 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-[11px] text-foreground">{r.sql_text}</pre>}
          {r.answer && <p className="whitespace-pre-wrap text-muted-foreground">{r.answer.slice(0, 700)}</p>}
        </div>
      )}
    </div>
  );
}

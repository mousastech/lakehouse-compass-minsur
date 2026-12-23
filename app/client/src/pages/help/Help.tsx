import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { ArrowUpRight, LifeBuoy, Rocket } from 'lucide-react';
import { useI18n, useT, type Lang } from '../../lib/i18n';
import { renderAnswer } from '../../lib/markdown';
import { fmtDate } from '../../lib/format';
import { HELP, type HelpSection } from './content';

interface Release { version: string; date: string; title: Record<Lang, string>; items: Record<Lang, string[]> }
interface ReleasesResp { version: string; releases: Release[]; deploys: { version: string; build_time: string; started_at: string }[] }

// Screen label for "Open" buttons (same keys as the sidebar).
const SCREEN_KEY: Record<string, string> = {
  '/': 'nav.overview', '/finops': 'nav.finops', '/usage': 'nav.usage', '/governance': 'nav.governance',
  '/storage': 'nav.storage', '/genie-readiness': 'nav.genie_readiness', '/findings': 'nav.findings',
  '/changes': 'nav.changes', '/agent': 'nav.agent', '/self-check': 'nav.self_check', '/history': 'nav.history',
};

function Md({ md }: { md: string }) {
  return <div className="compass-md text-sm text-card-foreground" dangerouslySetInnerHTML={{ __html: renderAnswer(md) }} />;
}

export function Help() {
  const t = useT();
  const { lang } = useI18n();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [isAdmin, setIsAdmin] = useState(false);
  const [rel, setRel] = useState<ReleasesResp | null>(null);

  useEffect(() => {
    fetch('/api/admins').then((r) => (r.ok ? r.json() : null)).then((j) => setIsAdmin(!!j?.me?.is_admin)).catch(() => setIsAdmin(false));
    fetch('/api/releases').then((r) => (r.ok ? r.json() : null)).then((j) => setRel(j)).catch(() => setRel(null));
  }, []);

  const sections: HelpSection[] = useMemo(() => (HELP[lang] || HELP.en).filter((s) => !s.admin || isAdmin), [lang, isAdmin]);
  const active = sections.find((s) => s.id === params.get('s')) || sections[0];
  const pick = (id: string) => {
    const p = new URLSearchParams(params);
    p.set('s', id);
    setParams(p, { replace: true });
  };

  return (
    <div className="mx-auto max-w-[1100px] space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-xl font-semibold text-foreground">
          <LifeBuoy className="h-5 w-5" style={{ color: 'var(--primary)' }} /> {t('help.title')}
        </h1>
        {rel?.version && <span className="tnum rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground">v{rel.version}</span>}
      </div>

      <div className="grid gap-5 md:grid-cols-[220px_1fr]">
        <nav className="flex gap-1 overflow-x-auto md:flex-col" aria-label={t('help.title')}>
          {sections.map((s) => (
            <button key={s.id} type="button" onClick={() => pick(s.id)} aria-current={active.id === s.id}
              className={`whitespace-nowrap rounded-lg px-3 py-2 text-left text-sm ${active.id === s.id ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}`}>
              {s.title}
            </button>
          ))}
        </nav>

        <div className="min-w-0 space-y-3">
          {active.intro && <p className="text-sm text-muted-foreground">{active.intro}</p>}

          {active.id === 'news' ? (
            <>
              {(rel?.releases || []).map((r, i) => (
                <details key={r.version} open={i === 0} className="rounded-xl border border-border bg-card p-4">
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2">
                    <Rocket className="h-4 w-4" style={{ color: 'var(--primary)' }} />
                    <span className="tnum text-sm font-semibold text-card-foreground">v{r.version}</span>
                    <span className="text-sm text-card-foreground">{r.title[lang] || r.title.en}</span>
                    <span className="tnum ml-auto text-xs text-muted-foreground">{fmtDate(r.date)}</span>
                  </summary>
                  <div className="mt-3"><Md md={(r.items[lang] || r.items.en || []).map((x) => `- ${x}`).join('\n')} /></div>
                </details>
              ))}
              <section className="rounded-xl border border-border bg-card p-4">
                <h2 className="mb-2 text-sm font-semibold text-card-foreground">{t('help.deploys')}</h2>
                {(rel?.deploys || []).length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('help.noDeploys')}</p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border text-left text-xs text-muted-foreground">
                        <th className="py-1.5 pr-3 font-medium">{t('help.col.version')}</th>
                        <th className="py-1.5 pr-3 font-medium">{t('help.col.built')}</th>
                        <th className="py-1.5 font-medium">{t('help.col.started')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(rel?.deploys || []).map((d) => (
                        <tr key={`${d.version}-${d.build_time}`} className="border-b border-border/50">
                          <td className="tnum py-1.5 pr-3">v{d.version}</td>
                          <td className="tnum py-1.5 pr-3 text-muted-foreground">{new Date(d.build_time).toLocaleString()}</td>
                          <td className="tnum py-1.5 text-muted-foreground">{new Date(d.started_at).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            </>
          ) : (
            active.panels.map((p, i) => (
              <details key={p.id} open={i === 0} className="rounded-xl border border-border bg-card p-4">
                <summary className="cursor-pointer list-none text-sm font-semibold text-card-foreground">{p.title}</summary>
                <div className="mt-3 space-y-3">
                  <Md md={p.md} />
                  {p.go && p.go.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {p.go.map((to) => (
                        <button key={to} type="button" onClick={() => navigate(to)}
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted">
                          {t('help.open')} {t(SCREEN_KEY[to] || 'nav.overview')} <ArrowUpRight className="h-3 w-3" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </details>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

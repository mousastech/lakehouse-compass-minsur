import { useState, useEffect, useRef, type ComponentType } from 'react';
import { createBrowserRouter, RouterProvider, NavLink, Navigate, Outlet, useLocation } from 'react-router';
import {
  LayoutDashboard,
  ShieldCheck,
  DollarSign,
  BrainCircuit,
  Landmark,
  Gauge,
  Users,
  Sparkles,
  Boxes,
  LayoutGrid,
  Wand2,
  Database,
  Compass,
  Megaphone,
  ClipboardCheck,
  CalendarClock,
  ListChecks,
  Telescope,
  History as HistoryIcon,
  GitPullRequestArrow,
  Bot,
  Stethoscope,
  Settings,
  FileText,
  Sun,
  Moon,
  PanelLeft,
  User,
  ChevronDown,
  ChevronRight,
  HardDrive,
  LifeBuoy,
  Network,
} from 'lucide-react';
import { I18nProvider, useT, LanguageSwitcher } from './lib/i18n';
import { getTheme, toggleTheme, type Theme } from './lib/theme';
import { WorkspaceProvider } from './lib/workspace';
import { useApi } from './lib/api';
import { WorkspaceSelector } from './components/WorkspaceSelector';
import { ScanIndicator } from './components/ScanIndicator';
import { BrandMark } from './components/Brand';
import { Overview } from './pages/Overview';
import { Findings } from './pages/Findings';
import { FinOps } from './pages/FinOps';
import { Security } from './pages/Security';
import { Reports } from './pages/Reports';
import { Agent } from './pages/Agent';
import { Changes } from './pages/Changes';
import { AIEstate } from './pages/AIEstate';
import { Governance } from './pages/Governance';
import { Genie } from './pages/Genie';
import { GenieReadiness } from './pages/GenieReadiness';
import { GenieSpaces } from './pages/GenieSpaces';
import { GeniePortfolio } from './pages/GeniePortfolio';
import { GenieOptimize } from './pages/GenieOptimize';
import { Lakebase } from './pages/Lakebase';
import { Storage } from './pages/Storage';
import { Performance } from './pages/Performance';
import { Usage } from './pages/Usage';
import { Waf } from './pages/Waf';
import { Digest } from './pages/Digest';
import { History } from './pages/History';
import { SelfCheck } from './pages/SelfCheck';
import { Settings as SettingsPage } from './pages/Settings';
import { Help } from './pages/help/Help';
import { Ontology } from './pages/Ontology';
import { Maintenance } from './pages/Maintenance';
import { Compliance } from './pages/Compliance';
import { AgentPanel } from './components/AgentPanel';

interface NavItem {
  to: string;
  tKey: string;
  icon: ComponentType<{ className?: string }>;
  end?: boolean;
  phase?: string;
}
interface NavSection {
  labelKey: string;
  items: NavItem[];
}

const SECTIONS: NavSection[] = [
  {
    labelKey: 'nav.section.diagnose',
    items: [
      { to: '/', tKey: 'nav.overview', icon: LayoutDashboard, end: true },
      { to: '/security', tKey: 'nav.security', icon: ShieldCheck },
      { to: '/finops', tKey: 'nav.finops', icon: DollarSign },
      { to: '/ai-estate', tKey: 'nav.ai_estate', icon: BrainCircuit },
      { to: '/governance', tKey: 'nav.governance', icon: Landmark },
      { to: '/performance', tKey: 'nav.performance', icon: Gauge },
      { to: '/storage', tKey: 'nav.storage', icon: HardDrive },
      { to: '/usage', tKey: 'nav.usage', icon: Users },
      { to: '/lakebase', tKey: 'nav.lakebase', icon: Database },
    ],
  },
  {
    labelKey: 'nav.section.genie',
    items: [
      { to: '/genie-portfolio', tKey: 'nav.genie_portfolio', icon: LayoutGrid },
      { to: '/genie', tKey: 'nav.genie', icon: Sparkles },
      { to: '/genie-spaces', tKey: 'nav.genie_spaces', icon: Boxes },
      { to: '/genie-optimize', tKey: 'nav.genie_optimize', icon: Wand2 },
      { to: '/genie-readiness', tKey: 'nav.genie_readiness', icon: Telescope },
    ],
  },
  {
    labelKey: 'nav.section.govern',
    items: [
      { to: '/waf', tKey: 'nav.waf', icon: Compass },
      { to: '/compliance', tKey: 'nav.compliance', icon: ClipboardCheck },
      { to: '/maintenance', tKey: 'nav.maintenance', icon: CalendarClock },
      { to: '/findings', tKey: 'nav.findings', icon: ListChecks },
      { to: '/history', tKey: 'nav.history', icon: HistoryIcon },
    ],
  },
  {
    labelKey: 'nav.section.act',
    items: [
      { to: '/digest', tKey: 'nav.digest', icon: Megaphone },
      { to: '/reports', tKey: 'nav.reports', icon: FileText },
      { to: '/changes', tKey: 'nav.changes', icon: GitPullRequestArrow },
      { to: '/ontology', tKey: 'nav.ontology', icon: Network },
      { to: '/agent', tKey: 'nav.agent', icon: Bot },
      { to: '/self-check', tKey: 'nav.self_check', icon: Stethoscope, phase: 'Phase 2' },
      { to: '/settings', tKey: 'nav.settings', icon: Settings },
      { to: '/help', tKey: 'nav.help', icon: LifeBuoy },
    ],
  },
];

function navClass({ isActive }: { isActive: boolean }) {
  return `flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
    isActive
      ? 'bg-sidebar-primary text-sidebar-primary-foreground'
      : 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-foreground'
  }`;
}

function ThemeToggle() {
  const t = useT();
  const [theme, setThemeState] = useState<Theme>(() => getTheme());
  return (
    <button
      type="button"
      onClick={() => setThemeState(toggleTheme())}
      title={t('theme.toggle')}
      aria-label={t('theme.toggle')}
      className="inline-flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {theme === 'dark' ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
    </button>
  );
}

// Top-bar identity badge (Sage pattern): avatar + "LOGGED AS" eyebrow + email,
// closed by a vertical divider. Hidden until /api/me returns an identity.
function UserBadge() {
  const t = useT();
  const { data } = useApi<{ email: string | null; user: string | null }>('/api/me', { email: null, user: null });
  const who = data.email || data.user;
  if (!who) return null;
  return (
    <div className="border-r border-border pr-4" title={who}>
      <div className="flex items-center gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted">
          <User className="h-4 w-4 text-muted-foreground" />
        </div>
        <div className="hidden flex-col items-start gap-0.5 leading-none sm:flex">
          <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            {t('topbar.logged_as')}
          </span>
          <span className="max-w-[18rem] truncate text-sm font-medium text-foreground">{who}</span>
        </div>
      </div>
    </div>
  );
}

function Layout() {
  const t = useT();
  const [askOpen, setAskOpen] = useState(false);
  // The content pane (not the window) scrolls on desktop, so reset it per route
  // and give it focus — otherwise PageDown/Space/arrows target the non-scrolling body.
  const scrollRef = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    scrollRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setAskOpen((o) => !o);
      } else if (e.key === 'Escape') {
        setAskOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('compass_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });

  const toggle = () => {
    setCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem('compass_sidebar_collapsed', next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  // Per-section collapse. Every load / refresh starts with only Diagnose open (plus
  // the section holding the current page, so the active item stays visible);
  // toggling during the session is not persisted.
  const [openSections, setOpenSections] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = { 'nav.section.diagnose': true };
    const here = SECTIONS.find((sec) => sec.items.some((it) => it.to !== '/' && pathname.startsWith(it.to)));
    if (here) init[here.labelKey] = true;
    return init;
  });
  const isSectionOpen = (key: string) => openSections[key] === true;
  const toggleSection = (key: string) => setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <WorkspaceProvider>
    <div className="flex min-h-screen flex-col bg-background lg:h-screen lg:flex-row lg:overflow-hidden">
      <aside
        className={`flex shrink-0 flex-col bg-sidebar lg:h-full lg:border-r lg:border-sidebar-border ${
          collapsed ? 'lg:w-16' : 'lg:w-64'
        }`}
      >
        <div className={`flex h-14 shrink-0 items-center border-b border-sidebar-border px-3 ${collapsed ? 'lg:justify-center' : ''}`}>
          <BrandMark collapsed={collapsed} />
        </div>

        <nav className="flex flex-col gap-3 overflow-x-auto p-3 lg:min-h-0 lg:flex-1 lg:overflow-x-visible lg:overflow-y-auto">
          {/* Collapsed icon rail: only the Diagnose icons (no scrollbar); expand for the rest. */}
          {SECTIONS.filter((section) => !collapsed || section.labelKey === 'nav.section.diagnose').map((section) => {
            // Icon-rail (sidebar collapsed) always shows items; otherwise honor
            // the per-section open/closed toggle.
            const showItems = collapsed || isSectionOpen(section.labelKey);
            return (
              <div key={section.labelKey}>
                {!collapsed && (
                  <button
                    type="button"
                    onClick={() => toggleSection(section.labelKey)}
                    aria-expanded={isSectionOpen(section.labelKey)}
                    className="mb-1 flex w-full items-center justify-between rounded-md px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-sidebar-foreground/40 transition-colors hover:text-sidebar-foreground/70"
                  >
                    <span>{t(section.labelKey)}</span>
                    {isSectionOpen(section.labelKey)
                      ? <ChevronDown className="h-3.5 w-3.5" />
                      : <ChevronRight className="h-3.5 w-3.5" />}
                  </button>
                )}
                {showItems && (
                  <div className="flex gap-1 lg:flex-col">
                    {section.items.map((item) => (
                      <NavLink
                        key={item.to}
                        to={item.to}
                        end={item.end}
                        className={navClass}
                        title={t(item.tKey)}
                      >
                        <item.icon className="h-4 w-4 shrink-0" />
                        {!collapsed && <span className="whitespace-nowrap">{t(item.tKey)}</span>}
                        {!collapsed && item.phase && (
                          <span className="ml-auto rounded px-1 text-[9px] uppercase text-sidebar-foreground/40">
                            {item.phase.replace('Phase ', 'P')}
                          </span>
                        )}
                      </NavLink>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        <div className={`flex shrink-0 items-center gap-2 border-t border-sidebar-border p-3 ${collapsed ? 'lg:justify-center' : ''}`}>
          <LanguageSwitcher compact={collapsed} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col lg:min-h-0">
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-card/95 px-4 backdrop-blur supports-[backdrop-filter]:bg-card/80 lg:static lg:bg-card lg:backdrop-blur-none">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={toggle}
              title={collapsed ? t('nav.expand') : t('nav.collapse')}
              aria-label={collapsed ? t('nav.expand') : t('nav.collapse')}
              aria-pressed={!collapsed}
              className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:inline-flex"
            >
              <PanelLeft className="h-5 w-5" />
            </button>
            <WorkspaceSelector />
          </div>
          <div className="flex shrink-0 items-center gap-4">
            <ScanIndicator />
            <button
              type="button"
              onClick={() => setAskOpen(true)}
              aria-label={t('agent.ask')}
              title={`${t('agent.ask')} (⌘K)`}
              className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-sm font-medium text-foreground transition-colors hover:bg-primary/20 hover:text-primary"
            >
              <Sparkles className="h-4 w-4" style={{ color: 'var(--primary)' }} />
              <span className="hidden md:inline">{t('agent.ask')}</span>
              <kbd className="ml-1 hidden rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground md:inline">⌘K</kbd>
            </button>
            <UserBadge />
            <ThemeToggle />
          </div>
        </header>
        <div ref={scrollRef} tabIndex={-1} className="flex flex-1 flex-col outline-none lg:min-h-0 lg:overflow-y-auto">
          <main className="flex-1 p-6">
            <Outlet />
          </main>
          <footer className="border-t border-border px-6 py-3 text-xs text-muted-foreground">
            {t('footer')}
          </footer>
        </div>
      </div>

      {/* ⌘K → Ask Compass slide-over */}
      <div
        onClick={() => setAskOpen(false)}
        className="fixed inset-0 z-40 bg-black/40 transition-opacity"
        style={{ opacity: askOpen ? 1 : 0, pointerEvents: askOpen ? 'auto' : 'none' }}
        aria-hidden
      />
      <aside
        className="fixed right-0 top-0 z-50 h-full w-full max-w-md border-l border-border bg-background shadow-2xl"
        style={{ transform: askOpen ? 'translateX(0)' : 'translateX(100%)', transition: 'transform var(--dur-base) var(--ease)' }}
        role="dialog"
        aria-hidden={!askOpen}
      >
        {askOpen && <AgentPanel autoFocus />}
      </aside>
    </div>
    </WorkspaceProvider>
  );
}

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: '/', element: <Overview /> },
      { path: '/security', element: <Security /> },
      { path: '/finops', element: <FinOps /> },
      { path: '/ai-estate', element: <AIEstate /> },
      { path: '/governance', element: <Governance /> },
      { path: '/performance', element: <Performance /> },
      { path: '/usage', element: <Usage /> },
      { path: '/genie-portfolio', element: <GeniePortfolio /> },
      { path: '/genie', element: <Genie /> },
      { path: '/genie-spaces', element: <GenieSpaces /> },
      { path: '/genie-optimize', element: <GenieOptimize /> },
      { path: '/genie-readiness', element: <GenieReadiness /> },
      { path: '/lakebase', element: <Lakebase /> },
      { path: '/storage', element: <Storage /> },
      // Reliability has no screen of its own; its findings live in Findings.
      { path: '/reliability', element: <Navigate to="/findings?domain=reliability" replace /> },
      { path: '/waf', element: <Waf /> },
      { path: '/compliance', element: <Compliance /> },
      { path: '/maintenance', element: <Maintenance /> },
      { path: '/findings', element: <Findings /> },
      { path: '/history', element: <History /> },
      { path: '/digest', element: <Digest /> },
      { path: '/reports', element: <Reports /> },
      { path: '/agent', element: <Agent /> },
      { path: '/changes', element: <Changes /> },
      { path: '/self-check', element: <SelfCheck /> },
      { path: '/settings', element: <SettingsPage /> },
      { path: '/help', element: <Help /> },
      { path: '/ontology', element: <Ontology /> },
    ],
  },
]);

export default function App() {
  return (
    <I18nProvider>
      <RouterProvider router={router} />
    </I18nProvider>
  );
}

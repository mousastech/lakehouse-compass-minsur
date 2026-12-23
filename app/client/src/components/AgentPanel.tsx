import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Sparkles, Send, Wrench, Loader2, RotateCcw } from 'lucide-react';
import { AigAcceptance, type AgentGov } from './AigAcceptance';
import { askCompass, type ChatTurn, type ToolStep } from '../lib/agent';
import { renderAnswer } from '../lib/markdown';
import { useWorkspace } from '../lib/workspace';
import { useApi } from '../lib/api';
import { useT } from '../lib/i18n';

const SUGGESTION_KEYS = ['agent.sugg.security', 'agent.sugg.finops', 'agent.sugg.rules', 'agent.sugg.compare'];

interface Turn {
  q: string;
  answer: string;
  tools: ToolStep[];
  error: string;
  done: boolean;
}

/** One assistant answer: sanitized markdown with clickable [RULE-ID] chips. */
function Answer({ md, streaming, onCite }: { md: string; streaming: boolean; onCite: (id: string) => void }) {
  return (
    <div
      className="compass-md text-sm text-foreground"
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest('a[data-cite]');
        if (a) {
          e.preventDefault();
          onCite(a.getAttribute('data-cite') || '');
        }
      }}
    >
      <div dangerouslySetInnerHTML={{ __html: renderAnswer(md) }} />
      {streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-[var(--primary)] align-middle" />}
    </div>
  );
}

export function AgentPanel({ autoFocus = false }: { autoFocus?: boolean }) {
  const t = useT();
  const { ws } = useWorkspace();
  const navigate = useNavigate();
  const { data: govData } = useApi<AgentGov>('/api/agent/governance', {});
  const [govOverride, setGovOverride] = useState<AgentGov | null>(null);
  const gov = govOverride ?? govData;
  const [q, setQ] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streaming, setStreaming] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [turns]);

  const patchLast = (f: (t: Turn) => Turn) =>
    setTurns((all) => (all.length ? [...all.slice(0, -1), f(all[all.length - 1])] : all));

  const submit = async (question: string) => {
    const text = question.trim();
    if (!text || streaming) return;
    // Context for follow-ups: completed turns of this conversation.
    const history: ChatTurn[] = turns
      .filter((x) => x.done && x.answer)
      .flatMap((x) => [
        { role: 'user' as const, content: x.q },
        { role: 'assistant' as const, content: x.answer },
      ]);
    setTurns((all) => [...all, { q: text, answer: '', tools: [], error: '', done: false }]);
    setQ('');
    setStreaming(true);
    await askCompass(
      text,
      ws,
      {
        onToken: (tok) => patchLast((x) => ({ ...x, answer: x.answer + tok })),
        onTool: (step) => patchLast((x) => ({ ...x, tools: [...x.tools, step] })),
        onToolResult: () => {},
        onDone: () => {
          patchLast((x) => ({ ...x, done: true }));
          setStreaming(false);
        },
        onError: (m) => {
          patchLast((x) => ({ ...x, error: m, done: true }));
          setStreaming(false);
        },
      },
      history,
    );
  };

  const onCite = (id: string) => navigate(`/findings?q=${encodeURIComponent(id)}`);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border p-3">
        <Sparkles className="h-4 w-4" style={{ color: 'var(--primary)' }} />
        <span className="text-sm font-semibold text-foreground">{t('agent.title')}</span>
        {gov?.endpoint && <span className="tnum ml-auto text-[11px] text-muted-foreground">{gov.endpoint}</span>}
        {turns.length > 0 && (
          <button
            type="button"
            disabled={streaming}
            onClick={() => setTurns([])}
            title={t('agent.newChat')}
            className={`${gov?.endpoint ? '' : 'ml-auto'} inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40`}
          >
            <RotateCcw className="h-3.5 w-3.5" /> {t('agent.newChat')}
          </button>
        )}
      </div>

      {gov && <AigAcceptance gov={gov} onChange={setGovOverride} compact />}

      <div ref={scrollRef} className="flex-1 space-y-5 overflow-y-auto p-3">
        {turns.length === 0 && (
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">{t('agent.suggestions')}</p>
            {SUGGESTION_KEYS.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => void submit(t(k))}
                className="block w-full rounded-lg border border-border p-2 text-left text-sm text-foreground hover:border-[var(--primary)]"
              >
                {t(k)}
              </button>
            ))}
          </div>
        )}

        {turns.map((turn, i) => {
          const live = streaming && i === turns.length - 1;
          return (
            <div key={i} className="space-y-2">
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-sm px-3 py-2 text-sm"
                  style={{ background: 'color-mix(in oklch, var(--primary) 16%, transparent)', color: 'var(--foreground)' }}>
                  {turn.q}
                </div>
              </div>

              {turn.tools.length > 0 && (
                <details className="rounded-lg border border-border/60 bg-card/50 px-2 py-1.5 text-xs" open={live}>
                  <summary className="cursor-pointer select-none text-muted-foreground">
                    <Wrench className="mr-1 inline h-3 w-3" style={{ color: 'var(--primary)' }} />
                    {t('agent.toolSteps')} ({turn.tools.length})
                  </summary>
                  <ul className="mt-1.5 space-y-1">
                    {turn.tools.map((s, j) => (
                      <li key={j} className="truncate text-muted-foreground">
                        <span className="tnum text-foreground/80">{s.name}</span>
                        {Object.keys(s.args).length > 0 && <span className="ml-1 opacity-70">{JSON.stringify(s.args)}</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {turn.answer ? (
                <Answer md={turn.answer} streaming={live} onCite={onCite} />
              ) : live ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> {t('agent.thinking')}
                </div>
              ) : null}

              {turn.error && (
                <div className="rounded-lg border p-2 text-xs" style={{ borderColor: 'var(--sev-high)', color: 'var(--sev-high)' }}>
                  {turn.error}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(q);
        }}
        className="flex items-end gap-2 border-t border-border p-3"
      >
        <textarea
          ref={inputRef}
          id="agent-input"
          name="agent-input"
          rows={1}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void submit(q);
            }
          }}
          placeholder={turns.length ? t('agent.followUp') : t('agent.placeholder')}
          className="max-h-32 min-h-[38px] flex-1 resize-none rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground outline-none focus:border-[var(--primary)]"
        />
        <button
          type="submit"
          disabled={streaming || !q.trim()}
          className="inline-flex h-[38px] items-center gap-1.5 rounded-lg px-3 text-sm font-medium disabled:opacity-50"
          style={{ background: 'var(--primary)', color: 'var(--primary-foreground)' }}
        >
          {streaming ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
        </button>
      </form>
      <p className="px-3 pb-2 text-[10px] text-muted-foreground">{t('agent.disclaimer')}</p>
    </div>
  );
}

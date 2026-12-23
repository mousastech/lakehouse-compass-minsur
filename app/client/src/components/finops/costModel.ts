import { toNum, toStr } from '../../lib/rows';

/** Daily cost by product, from the precomputed cost_trend (list price, USD). */
export interface DailyCost {
  date: string; // YYYY-MM-DD
  byProduct: Record<string, number>;
  total: number;
}

export function buildDaily(rows: Record<string, unknown>[]): { days: DailyCost[]; products: string[] } {
  const m = new Map<string, Record<string, number>>();
  const prodTotals = new Map<string, number>();
  for (const r of rows) {
    const d = toStr(r.usage_date).slice(0, 10);
    const p = toStr(r.product) || 'OTHER';
    const v = toNum(r.cost_usd);
    if (!d) continue;
    const cur = m.get(d) || {};
    cur[p] = (cur[p] || 0) + v;
    m.set(d, cur);
    prodTotals.set(p, (prodTotals.get(p) || 0) + v);
  }
  const days = [...m.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, byProduct]) => ({ date, byProduct, total: Object.values(byProduct).reduce((a, b) => a + b, 0) }));
  // Largest products first → the stack's bottom layers are the ones that matter.
  const products = [...prodTotals.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  return { days, products };
}

export type Grain = 'day' | 'week' | 'month';

function bucket(date: string, grain: Grain): string {
  if (grain === 'month') return date.slice(0, 7);
  if (grain === 'day') return date;
  const d = new Date(date + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

export function rollup(days: DailyCost[], grain: Grain): { keys: string[]; byProduct: Map<string, number>[] } {
  const keys: string[] = [];
  const byProduct: Map<string, number>[] = [];
  let last = '';
  for (const day of days) {
    const k = bucket(day.date, grain);
    if (k !== last) {
      keys.push(k);
      byProduct.push(new Map());
      last = k;
    }
    const cur = byProduct[byProduct.length - 1];
    for (const [p, v] of Object.entries(day.byProduct)) cur.set(p, (cur.get(p) || 0) + v);
  }
  return { keys, byProduct };
}

export interface MonthKpis {
  asOf: string; // last day with data
  month: string; // YYYY-MM of asOf
  mtd: number;
  prevSamePeriod: number; // previous month, days 1..dayOfMonth(asOf)
  momPct: number | null;
  projectedEom: number; // run-rate projection of the current month
  daysElapsed: number;
  daysInMonth: number;
  prevMonthTotal: number;
}

export function monthKpis(days: DailyCost[]): MonthKpis | null {
  if (!days.length) return null;
  const asOf = days[days.length - 1].date;
  const month = asOf.slice(0, 7);
  const dom = Number(asOf.slice(8, 10));
  const [y, mo] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const prev = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
  let mtd = 0;
  let prevSame = 0;
  let prevTotal = 0;
  for (const d of days) {
    const dm = d.date.slice(0, 7);
    if (dm === month) mtd += d.total;
    else if (dm === prev) {
      prevTotal += d.total;
      if (Number(d.date.slice(8, 10)) <= dom) prevSame += d.total;
    }
  }
  return {
    asOf,
    month,
    mtd,
    prevSamePeriod: prevSame,
    momPct: prevSame > 0 ? (100 * (mtd - prevSame)) / prevSame : null,
    projectedEom: dom > 0 ? (mtd / dom) * daysInMonth : mtd,
    daysElapsed: dom,
    daysInMonth,
    prevMonthTotal: prevTotal,
  };
}

/** Days whose total exceeds the trailing-28-day mean by more than `k` standard
 * deviations (and a minimum absolute delta, so tiny workspaces are not noisy). */
export function anomalies(days: DailyCost[], k = 2, window = 28, minDelta = 10): Set<string> {
  const out = new Set<string>();
  for (let i = window; i < days.length; i++) {
    const hist = days.slice(i - window, i).map((d) => d.total);
    const mean = hist.reduce((a, b) => a + b, 0) / hist.length;
    const sd = Math.sqrt(hist.reduce((a, b) => a + (b - mean) ** 2, 0) / hist.length);
    const v = days[i].total;
    if (v - mean > Math.max(k * sd, minDelta)) out.add(days[i].date);
  }
  return out;
}

export function compactUsd(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(a < 10 ? 2 : 0)}`;
}

import { useEffect, useMemo, useState } from 'react';
import ReactEChartsCore from 'echarts-for-react/lib/core';
import * as echarts from 'echarts/core';
import { BarChart, GraphChart, HeatmapChart, LineChart, PieChart, SankeyChart, ScatterChart } from 'echarts/charts';
import {
  CalendarComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

// Modular build: only what the FinOps views use (same echarts as @databricks/appkit-ui).
echarts.use([
  BarChart, GraphChart, HeatmapChart, LineChart, PieChart, SankeyChart, ScatterChart,
  CalendarComponent, DataZoomComponent, GridComponent, LegendComponent, MarkAreaComponent,
  MarkLineComponent, MarkPointComponent, TooltipComponent, VisualMapComponent, CanvasRenderer,
]);

export type EChartsOption = echarts.EChartsCoreOption;

/** Resolve a CSS custom property (oklch in Compass) to rgb() via a 1px canvas,
 * because the ECharts colour parser does not understand oklch(). */
function resolveVar(name: string, ctx: CanvasRenderingContext2D, probe: HTMLElement): string {
  probe.style.color = `var(${name})`;
  const css = getComputedStyle(probe).color;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = '#000';
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

function useThemeTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const obs = new MutationObserver(() => setTick((n) => n + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => obs.disconnect();
  }, []);
  return tick;
}

/** Map of CSS var → rgb() string, recomputed when the theme (html class) changes. */
export function useCssColors(vars: string[]): Record<string, string> {
  const tick = useThemeTick();
  const key = vars.join('|');
  return useMemo(() => {
    const out: Record<string, string> = {};
    if (typeof document === 'undefined') return out;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const probe = document.createElement('span');
    probe.style.display = 'none';
    document.body.appendChild(probe);
    for (const v of vars) out[v] = ctx ? resolveVar(v, ctx, probe) : '#888';
    probe.remove();
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
}

/** Shared chrome colours every chart needs (axis, grid, tooltip). */
export const CHROME_VARS = ['--foreground', '--muted-foreground', '--border', '--card', '--card-foreground'];

export const SERIES_VARS = [
  '--domain-performance', '--domain-finops', '--domain-ai_estate', '--domain-lakebase',
  '--domain-genie', '--domain-usage', '--domain-governance', '--domain-security',
  '--domain-reliability', '--sev-high', '--sev-medium', '--sev-low',
];

export function baseTooltip(c: Record<string, string>) {
  return {
    backgroundColor: c['--card'],
    borderColor: c['--border'],
    textStyle: { color: c['--card-foreground'], fontSize: 12 },
    extraCssText: 'border-radius: 10px; box-shadow: 0 8px 24px rgb(0 0 0 / 0.18);',
  };
}

export function axisStyle(c: Record<string, string>) {
  return {
    axisLine: { lineStyle: { color: c['--border'] } },
    axisTick: { show: false },
    axisLabel: { color: c['--muted-foreground'], fontSize: 11 },
    splitLine: { lineStyle: { color: c['--border'], type: 'dashed' as const, opacity: 0.6 } },
  };
}

export function EChart({
  option,
  height = 280,
  onEvents,
  ariaLabel,
}: {
  option: EChartsOption;
  height?: number;
  onEvents?: Record<string, (p: any) => void>; // eslint-disable-line @typescript-eslint/no-explicit-any
  ariaLabel: string;
}) {
  return (
    <div role="img" aria-label={ariaLabel}>
      <ReactEChartsCore
        echarts={echarts}
        option={option}
        notMerge
        lazyUpdate
        style={{ height, width: '100%' }}
        onEvents={onEvents}
        opts={{ renderer: 'canvas' }}
      />
    </div>
  );
}

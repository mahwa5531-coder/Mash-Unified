"use client";

import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type * as EChartsCoreType from 'echarts/core';
import type { ECharts } from 'echarts/core';
import { AlertCircle, Grid2x2, Maximize2, X } from 'lucide-react';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { useTurnViewport } from '@/features/chat/context/TurnViewportContext';
import { cn } from '@/lib/utils';
import { sanitizeChartOption } from './sanitizeChartOption';

let echartsPromise: Promise<typeof EChartsCoreType> | null = null;

function getECharts(): Promise<typeof EChartsCoreType> {
  if (!echartsPromise) {
    echartsPromise = (async () => {
      const [
        echarts,
        { BarChart, LineChart, PieChart, ScatterChart, HeatmapChart, BoxplotChart, TreemapChart, SankeyChart, GaugeChart },
        { TitleComponent, TooltipComponent, ToolboxComponent, GridComponent, LegendComponent, DatasetComponent, TransformComponent, VisualMapComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, CalendarComponent, AriaComponent },
        { AxisBreak, LabelLayout, LegacyGridContainLabel },
        { CanvasRenderer },
      ] = await Promise.all([
        import('echarts/core'),
        import('echarts/charts'),
        import('echarts/components'),
        import('echarts/features'),
        import('echarts/renderers'),
      ]);
      echarts.use([
        BarChart, LineChart, PieChart, ScatterChart, HeatmapChart, BoxplotChart, TreemapChart, SankeyChart, GaugeChart,
        TitleComponent, TooltipComponent, ToolboxComponent, GridComponent, LegendComponent, DatasetComponent, TransformComponent, VisualMapComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, CalendarComponent, AriaComponent,
        AxisBreak, LabelLayout, LegacyGridContainLabel,
        CanvasRenderer,
      ]);
      return echarts;
    })();
  }
  return echartsPromise;
}

function EChartsSurface({
  option,
  height,
  isDark,
  alwaysVisible,
  onError,
}: {
  option: Record<string, any>;
  height: number | string;
  isDark: boolean;
  alwaysVisible: boolean;
  onError: (msg: string | null) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ECharts | null>(null);
  const appliedThemeRef = useRef<string | null>(null);
  const appliedSeriesTypeRef = useRef<string | null>(null);
  const { isNearViewport } = useTurnViewport();
  const [inView, setInView] = useState(alwaysVisible);

  useEffect(() => {
    if (alwaysVisible) {
      setInView(true);
      return;
    }
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { rootMargin: '250px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [alwaysVisible]);

  const shouldMount = alwaysVisible || (isNearViewport && inView);

  useEffect(() => {
    const el = containerRef.current;
    if (!shouldMount || !el) {
      if (chartRef.current && !chartRef.current.isDisposed()) chartRef.current.dispose();
      chartRef.current = null;
      appliedThemeRef.current = null;
      appliedSeriesTypeRef.current = null;
      return;
    }

    let cancelled = false;
    let ro: ResizeObserver | null = null;
    let rafId: number | null = null;

    getECharts()
      .then((echarts) => {
        if (cancelled || !containerRef.current) return;
        const target = containerRef.current;
        const themeName = isDark ? 'dark' : 'default';
        const nextType = String((Array.isArray(option.series) ? option.series[0]?.type : option.series?.type) || '');

        let instance = chartRef.current;
        if (instance && !instance.isDisposed() && appliedSeriesTypeRef.current && appliedSeriesTypeRef.current !== nextType) {
          instance.dispose();
          instance = null;
          chartRef.current = null;
          appliedThemeRef.current = null;
        }
        if (!instance || instance.isDisposed()) {
          instance = echarts.init(target, themeName, { renderer: 'canvas' });
          chartRef.current = instance;
          appliedThemeRef.current = themeName;
        } else if (appliedThemeRef.current !== themeName) {
          instance.setTheme(themeName);
          appliedThemeRef.current = themeName;
        }

        appliedSeriesTypeRef.current = nextType;
        instance.setOption(option, { notMerge: true });
        onError(null);

        let lastW = target.clientWidth;
        let lastH = target.clientHeight;
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver((entries) => {
            const rect = entries[0]?.contentRect;
            const w = Math.round(rect ? rect.width : target.clientWidth);
            const h = Math.round(rect ? rect.height : target.clientHeight);
            if (w <= 0 || h <= 0 || (w === lastW && h === lastH)) return;
            lastW = w;
            lastH = h;
            if (rafId !== null) cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(() => {
              if (!cancelled && chartRef.current && !chartRef.current.isDisposed()) chartRef.current.resize();
            });
          });
          ro.observe(target);
        }
      })
      .catch((err: any) => {
        if (!cancelled) onError(err?.message || 'Failed to render chart');
      });

    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [shouldMount, option, isDark, onError]);

  useEffect(() => {
    return () => {
      if (chartRef.current && !chartRef.current.isDisposed()) chartRef.current.dispose();
      chartRef.current = null;
    };
  }, []);

  return <div ref={containerRef} className="w-full" style={{ height }} />;
}

export interface EChartsRendererProps {
  spec: string;
  isStreaming?: boolean;
  variant?: 'inline' | 'viewer';
  className?: string;
}

/**
 * Apache ECharts renderer powered by built-in `echarts/core` themes (`default`/`dark`),
 * built-in `ToolboxComponent` (`saveAsImage`), `AriaComponent` decal patterns, and modal `DataZoom`.
 */
export const EChartsRenderer = memo(function EChartsRenderer({
  spec,
  isStreaming = false,
  variant = 'inline',
  className,
}: EChartsRendererProps) {
  const isDark = useIsDarkMode();
  const [decal, setDecal] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const isViewer = variant === 'viewer';

  const parsed = useMemo(
    () => (isStreaming ? null : sanitizeChartOption(spec, { decal, isDark, interactiveZoom: isViewer, variant })),
    [spec, isStreaming, decal, isDark, isViewer, variant]
  );

  const modalParsed = useMemo(
    () => (isModalOpen ? sanitizeChartOption(spec, { decal, isDark, interactiveZoom: true, variant: 'viewer' }) : null),
    [isModalOpen, spec, decal, isDark]
  );

  useEffect(() => {
    if (!isModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isModalOpen]);

  if (isStreaming) {
    return (
      <div className="my-2 p-3 rounded-lg border border-zinc-200 dark:border-white/[0.08] text-xs font-mono text-muted-foreground flex items-center gap-2 select-none">
        <span className="w-3 h-3 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
        <span>Generating chart...</span>
      </div>
    );
  }

  const errorMessage = (parsed && !parsed.ok ? parsed.error : null) || renderError;
  if (!parsed || !parsed.ok || errorMessage) {
    return (
      <div className="my-2 rounded-lg border border-amber-500/20 bg-amber-500/5 dark:bg-amber-950/20 p-3 text-xs font-mono">
        <div className="flex items-center gap-1.5 mb-2 pb-1.5 border-b border-amber-500/15 text-amber-600 dark:text-amber-400">
          <AlertCircle size={14} />
          <span className="font-semibold text-[11px] uppercase tracking-wider">Chart JSON Preview</span>
          {errorMessage && <span className="text-[11px] font-normal opacity-80 truncate">({errorMessage})</span>}
        </div>
        <pre className="whitespace-pre-wrap text-foreground/80 overflow-x-auto text-[11px] leading-relaxed max-h-60">{spec}</pre>
      </div>
    );
  }

  return (
    <>
      <div
        className={cn(
          "relative rounded-lg border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#111113] overflow-hidden",
          isViewer ? "h-full flex flex-col p-2" : "my-3 p-2 shadow-xs",
          className
        )}
      >
        {/* Minimal overlay controls next to built-in ECharts saveAsImage toolbox icon */}
        <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1">
          <button
            type="button"
            onClick={() => setDecal((v) => !v)}
            aria-pressed={decal}
            title="Toggle Decal Pattern"
            className={cn(
              "p-1 rounded transition-colors cursor-pointer",
              decal ? "bg-sky-500/15 text-sky-500" : "text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-white/10"
            )}
          >
            <Grid2x2 size={13} />
          </button>
          {!isViewer && (
            <button
              type="button"
              onClick={() => setIsModalOpen(true)}
              title="Expand Chart"
              className="p-1 rounded text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-white/10 transition-colors cursor-pointer"
            >
              <Maximize2 size={13} />
            </button>
          )}
        </div>

        <div className={cn(isViewer && "flex-1 min-h-0")}>
          <EChartsSurface
            option={parsed.option}
            height={isViewer ? '100%' : parsed.heightPx}
            isDark={isDark}
            alwaysVisible={isViewer}
            onError={setRenderError}
          />
        </div>
      </div>

      {isModalOpen && modalParsed?.ok && typeof document !== 'undefined' && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setIsModalOpen(false)}
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 sm:p-8"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-5xl rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#111113] p-4 shadow-2xl"
          >
            <button
              type="button"
              onClick={() => setIsModalOpen(false)}
              title="Close (Esc)"
              className="absolute top-3 right-3 z-20 p-1 rounded-md text-zinc-500 hover:text-foreground hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
            >
              <X size={16} />
            </button>
            <EChartsSurface
              option={modalParsed.option}
              height="70vh"
              isDark={isDark}
              alwaysVisible={true}
              onError={setRenderError}
            />
          </div>
        </div>,
        document.body
      )}
    </>
  );
});

export default EChartsRenderer;

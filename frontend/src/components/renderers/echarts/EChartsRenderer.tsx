"use client";

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type * as EChartsCoreType from 'echarts/core';
import type { ECharts } from 'echarts/core';
import { BarChart3, Download, Grid2x2, Loader2, Maximize2, X } from 'lucide-react';
import { VisualFallbackCard } from '../VisualFallbackCard';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { cn } from '@/lib/utils';
import { sanitizeChartOption } from './sanitizeChartOption';

export const chartSpecRegistry = new WeakMap<Element, string>();

let echartsPromise: Promise<typeof EChartsCoreType> | null = null;

function getECharts(): Promise<typeof EChartsCoreType> {
  if (!echartsPromise) {
    echartsPromise = (async () => {
      const [
        echarts,
        { BarChart, LineChart, PieChart, ScatterChart, HeatmapChart, BoxplotChart, TreemapChart, SankeyChart, GaugeChart },
        { TitleComponent, TooltipComponent, GridComponent, LegendComponent, DatasetComponent, TransformComponent, VisualMapComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, CalendarComponent, AriaComponent },
        { AxisBreak, LabelLayout },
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
        TitleComponent, TooltipComponent, GridComponent, LegendComponent, DatasetComponent, TransformComponent, VisualMapComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, CalendarComponent, AriaComponent,
        AxisBreak, LabelLayout,
        CanvasRenderer,
      ]);
      return echarts;
    })().catch((err) => {
      echartsPromise = null;
      throw err;
    });
  }
  return echartsPromise;
}

/**
 * Renders any ECharts spec offscreen in clean light mode at print resolution (PNG data URL).
 * Reused by both PDF export and Portable Markdown export so charts match live UI 1:1.
 */
export async function renderEChartsSpecToPng(
  spec: string,
  { width = 720, height, pixelRatio = 3 }: { width?: number; height?: number; pixelRatio?: number } = {}
): Promise<{ title: string; subtitle: string | null; dataUrl: string } | null> {
  if (typeof document === 'undefined') return null;
  const parsed = sanitizeChartOption(spec, { decal: false, isDark: false, interactiveZoom: false, variant: 'inline' });
  if (!parsed.ok) return null;

  const targetHeight = height ?? parsed.heightPx;
  const echarts = await getECharts();
  const host = document.createElement('div');
  host.style.cssText = `position:fixed;left:-99999px;top:0;width:${width}px;height:${targetHeight}px;pointer-events:none;`;
  document.body.appendChild(host);

  let inst: ECharts | null = null;
  try {
    inst = echarts.init(host, 'default', { renderer: 'canvas' });
    const rawOpt = parsed.option;
    const printOption = rawOpt.baseOption
      ? { ...rawOpt, baseOption: { ...rawOpt.baseOption, animation: false } }
      : { ...rawOpt, animation: false };
    inst.setOption(printOption, { notMerge: true });
    const dataUrl = inst.getDataURL({ type: 'png', pixelRatio, backgroundColor: '#ffffff' });
    return { title: parsed.title, subtitle: parsed.subtitle, dataUrl };
  } finally {
    if (inst && !inst.isDisposed()) inst.dispose();
    host.remove();
  }
}

export function computeResponsiveHeight(
  widthPx: number,
  baseHeight: number,
  seriesType: string,
  isViewer: boolean
): number {
  if (widthPx <= 0) return isViewer ? Math.min(baseHeight, 360) : baseHeight;
  if (widthPx < 440) {
    if (seriesType === 'sankey') return Math.round(Math.max(250, Math.min(340, widthPx * 0.96)));
    if (baseHeight <= 260) return Math.round(Math.max(195, Math.min(baseHeight, widthPx * 0.72)));
    return Math.round(Math.max(215, Math.min(baseHeight, widthPx * 0.76)));
  }
  if (isViewer) {
    // Keep right-sidebar chart compact enough to fit cleanly without scrolling on laptop viewports
    return Math.round(Math.min(380, Math.max(240, widthPx * 0.56)));
  }
  return baseHeight;
}

function EChartsSurface({
  option,
  baseHeight,
  fixedHeight,
  isViewer = false,
  isDark,
  alwaysVisible,
  onError,
  onInstance,
}: {
  option: Record<string, any>;
  baseHeight: number;
  fixedHeight?: string;
  isViewer?: boolean;
  isDark: boolean;
  alwaysVisible: boolean;
  onError: (msg: string | null) => void;
  onInstance?: (instance: ECharts | null) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ECharts | null>(null);
  const appliedThemeRef = useRef<string | null>(null);
  const appliedSeriesTypeRef = useRef<string | null>(null);
  const [inView, setInView] = useState(alwaysVisible);
  const [measuredWidth, setMeasuredWidth] = useState<number>(0);

  const baseOpt = option.baseOption || option;
  const seriesType = String((Array.isArray(baseOpt.series) ? baseOpt.series[0]?.type : baseOpt.series?.type) || '').toLowerCase();
  const resolvedHeight: number | string = fixedHeight ?? computeResponsiveHeight(measuredWidth, baseHeight, seriesType, isViewer);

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
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.bottom >= -400 && r.top <= (window.innerHeight || 960) + 400) {
      setInView(true);
    }
    const io = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last) setInView(last.isIntersecting);
      },
      { rootMargin: '400px 0px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [alwaysVisible]);

  useEffect(() => {
    const el = containerRef.current;
    if (!inView || !el) {
      if (chartRef.current && !chartRef.current.isDisposed()) chartRef.current.dispose();
      chartRef.current = null;
      appliedThemeRef.current = null;
      appliedSeriesTypeRef.current = null;
      onInstance?.(null);
      return;
    }

    let cancelled = false;
    let ro: ResizeObserver | null = null;
    let rafId: number | null = null;

    if (!fixedHeight && el.clientWidth > 0) {
      setMeasuredWidth((prev) => (prev === el.clientWidth ? prev : el.clientWidth));
    }

    getECharts()
      .then((echarts) => {
        if (cancelled || !containerRef.current) return;
        const target = containerRef.current;
        const themeName = isDark ? 'dark' : 'default';

        let instance = chartRef.current;
        if (instance && !instance.isDisposed() && appliedSeriesTypeRef.current && appliedSeriesTypeRef.current !== seriesType) {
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

        appliedSeriesTypeRef.current = seriesType;
        instance.setOption(option, { notMerge: true });
        onInstance?.(instance);
        onError(null);

        let lastW = target.clientWidth;
        let lastH = target.clientHeight;
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver((entries) => {
            const rect = entries[0]?.contentRect;
            const w = Math.round(rect ? rect.width : target.clientWidth);
            const h = Math.round(rect ? rect.height : target.clientHeight);
            if (w <= 0) return;
            if (!fixedHeight && w !== lastW) {
              setMeasuredWidth(w);
            }
            if (h <= 0 || (w === lastW && h === lastH)) return;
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
  }, [inView, option, isDark, onError, onInstance, fixedHeight, seriesType]);

  // Resize canvas smoothly when responsive container height adjusts
  useEffect(() => {
    if (chartRef.current && !chartRef.current.isDisposed()) {
      chartRef.current.resize();
    }
  }, [resolvedHeight]);

  useEffect(() => {
    return () => {
      if (chartRef.current && !chartRef.current.isDisposed()) chartRef.current.dispose();
      chartRef.current = null;
      onInstance?.(null);
    };
  }, [onInstance]);

  return <div ref={containerRef} className="w-full" style={{ height: resolvedHeight }} />;
}

export interface EChartsRendererProps {
  spec: string;
  isStreaming?: boolean;
  variant?: 'inline' | 'viewer';
  className?: string;
}

/**
 * Industry-standard Apache ECharts renderer:
 * Responsive CSS header (Title · Unit + Decal / PNG / Expand) keeps Canvas purely focused on data.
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
  const [modalError, setModalError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const cardRef = useRef<HTMLDivElement>(null);
  const inlineInstanceRef = useRef<ECharts | null>(null);
  const modalInstanceRef = useRef<ECharts | null>(null);
  const isViewer = variant === 'viewer';

  useEffect(() => {
    if (cardRef.current) chartSpecRegistry.set(cardRef.current, spec);
  }, [spec]);

  const parsed = useMemo(
    () => (isStreaming ? null : sanitizeChartOption(spec, { decal, isDark, interactiveZoom: false, variant })),
    [spec, isStreaming, decal, isDark, isViewer, variant, retryNonce]
  );

  const modalParsed = useMemo(
    () => (isModalOpen ? sanitizeChartOption(spec, { decal, isDark, interactiveZoom: true, variant: 'viewer' }) : null),
    [isModalOpen, spec, decal, isDark]
  );

  useEffect(() => {
    if (!isModalOpen) {
      setModalError(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isModalOpen]);

  const setInlineRef = useCallback((inst: ECharts | null) => { inlineInstanceRef.current = inst; }, []);
  const setModalRef = useCallback((inst: ECharts | null) => { modalInstanceRef.current = inst; }, []);

  const handleDownloadPng = useCallback((title: string, inst: ECharts | null) => {
    if (!inst || inst.isDisposed()) return;
    const slug = (title || 'chart').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chart';
    const a = document.createElement('a');
    a.href = inst.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: isDark ? '#111113' : '#ffffff' });
    a.download = `${slug}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [isDark]);

  if (isStreaming) {
    return (
      <div className="my-2 p-3 rounded-lg border border-zinc-200 dark:border-white/[0.08] text-xs font-mono text-muted-foreground flex items-center gap-2 select-none">
        <Loader2 size={13} className="animate-spin text-zinc-400 dark:text-zinc-500 shrink-0" />
        <span>Generating chart...</span>
      </div>
    );
  }

  const errorMessage = (parsed && !parsed.ok ? parsed.error : null) || renderError;
  if (!parsed || !parsed.ok || errorMessage) {
    const canRetry = Boolean(parsed?.ok && renderError);
    return (
      <VisualFallbackCard
        icon={<BarChart3 size={18} strokeWidth={1.75} />}
        title="Unable to display chart"
        description="This visual could not be plotted automatically. Your numerical figures above are unaffected."
        onRetry={canRetry ? () => {
          setRenderError(null);
          setRetryNonce((n) => n + 1);
        } : undefined}
        className={isViewer ? 'my-0' : undefined}
      />
    );
  }

  return (
    <>
      <div
        ref={cardRef}
        data-echarts-card="true"
        className={cn(
          "rounded-lg border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#111113] overflow-hidden shadow-xs",
          !isViewer && "my-3",
          className
        )}
      >
        <div className="flex items-center justify-between px-3 py-2 bg-zinc-50 dark:bg-white/[0.03] border-b border-[var(--border-subtle)] text-xs select-none gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <BarChart3 size={13} className="shrink-0 text-sky-500" />
            <span className="font-semibold text-[12px] text-zinc-800 dark:text-zinc-200 truncate">{parsed.title}</span>
            {parsed.subtitle && (
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate hidden sm:inline">· {parsed.subtitle}</span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0 text-zinc-500 dark:text-zinc-400">
            <button
              type="button"
              onClick={() => setDecal((v) => !v)}
              aria-pressed={decal}
              title="Toggle Decal Pattern"
              className={cn(
                "p-1 rounded transition-colors cursor-pointer",
                decal ? "bg-sky-500/15 text-sky-500" : "hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-white/10"
              )}
            >
              <Grid2x2 size={13} />
            </button>
            <button
              type="button"
              onClick={() => handleDownloadPng(parsed.title, inlineInstanceRef.current)}
              title="Download PNG"
              className="p-1 rounded hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-white/10 transition-colors cursor-pointer"
            >
              <Download size={13} />
            </button>
            <button
              type="button"
              onClick={() => setIsModalOpen(true)}
              title="Expand Chart"
              className="p-1 rounded hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-white/10 transition-colors cursor-pointer"
            >
              <Maximize2 size={13} />
            </button>
          </div>
        </div>

        <div
          className={cn("px-2 py-2", isViewer && "cursor-zoom-in")}
          onClick={isViewer ? () => setIsModalOpen(true) : undefined}
          title={isViewer ? "Click to enlarge chart" : undefined}
        >
          <EChartsSurface
            option={parsed.option}
            baseHeight={parsed.heightPx}
            isViewer={isViewer}
            isDark={isDark}
            alwaysVisible={isViewer}
            onError={setRenderError}
            onInstance={setInlineRef}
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
            className="relative w-full max-w-5xl rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#111113] shadow-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 text-xs select-none gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-semibold text-foreground truncate">{modalParsed.title}</span>
                {modalParsed.subtitle && <span className="text-muted-foreground truncate">· {modalParsed.subtitle}</span>}
              </div>
              <div className="flex items-center gap-1.5 shrink-0 text-zinc-500 dark:text-zinc-400">
                <button
                  type="button"
                  onClick={() => setDecal((v) => !v)}
                  aria-pressed={decal}
                  className={cn(
                    "px-2 py-1 rounded border text-[11px] flex items-center gap-1 cursor-pointer",
                    decal ? "border-sky-500/40 bg-sky-500/15 text-sky-500" : "border-zinc-200 dark:border-zinc-700 hover:text-foreground"
                  )}
                >
                  <Grid2x2 size={12} />
                  <span>Decal</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadPng(modalParsed.title, modalInstanceRef.current)}
                  className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 text-[11px] flex items-center gap-1 hover:text-foreground cursor-pointer"
                >
                  <Download size={12} />
                  <span>PNG</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  title="Close (Esc)"
                  className="p-1 rounded-md hover:text-foreground hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="p-4">
              {modalError ? (
                <VisualFallbackCard
                  icon={<BarChart3 size={18} strokeWidth={1.75} />}
                  title="Unable to display chart"
                  description="This expanded view could not be plotted. The inline chart below is unaffected."
                  onRetry={() => setModalError(null)}
                  className="my-0"
                />
              ) : (
                <EChartsSurface
                  option={modalParsed.option}
                  baseHeight={modalParsed.heightPx}
                  fixedHeight="68vh"
                  isDark={isDark}
                  alwaysVisible={true}
                  onError={setModalError}
                  onInstance={setModalRef}
                />
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
});

export default EChartsRenderer;

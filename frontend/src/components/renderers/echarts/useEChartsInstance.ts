"use client";

import { useEffect, useRef, useState, useCallback } from 'react';
import type { ECharts } from 'echarts/core';
import { useTurnViewport } from '@/features/chat/context/TurnViewportContext';
import { getECharts } from './echartsRegistry';

export interface UseEChartsInstanceOptions {
  option: Record<string, any> | null;
  isDark: boolean;
  isStreaming: boolean;
  alwaysVisible?: boolean;
}

/**
 * Manages the ECharts Canvas instance lifecycle: lazy viewport mounting,
 * theme switching (`setTheme`), `ResizeObserver`, `dispose()` cleanup, and PNG export.
 */
export function useEChartsInstance({
  option,
  isDark,
  isStreaming,
  alwaysVisible = false,
}: UseEChartsInstanceOptions) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ECharts | null>(null);
  const appliedThemeRef = useRef<string | null>(null);
  const appliedSeriesTypeRef = useRef<string | null>(null);
  const { isNearViewport } = useTurnViewport();

  const [inView, setInView] = useState<boolean>(alwaysVisible);
  const [loading, setLoading] = useState<boolean>(true);
  const [renderError, setRenderError] = useState<string | null>(null);

  // Track DOM intersection so non-virtualized viewers (SafeFileViewer) dispose off-screen canvases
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
    const observer = new IntersectionObserver(
      ([entry]) => setInView(entry.isIntersecting),
      { rootMargin: '250px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [alwaysVisible]);

  const shouldMount = Boolean(option) && !isStreaming && (alwaysVisible || (isNearViewport && inView));

  useEffect(() => {
    const el = containerRef.current;
    if (!shouldMount || !el || !option) {
      if (chartRef.current) {
        chartRef.current.dispose();
        chartRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    let resizeRafId: number | null = null;
    setLoading(true);
    setRenderError(null);

    getECharts()
      .then((echarts) => {
        if (cancelled || !containerRef.current) return;

        const el = containerRef.current;
        const themeName = isDark ? 'mash-dark' : 'mash-light';
        const nextSeriesType = String(
          (Array.isArray(option.series) ? option.series[0]?.type : option.series?.type) || ''
        );

        let instance = chartRef.current;
        if (
          instance &&
          !instance.isDisposed() &&
          appliedSeriesTypeRef.current &&
          appliedSeriesTypeRef.current !== nextSeriesType
        ) {
          // Re-init cleanly when switching coordinate systems (e.g., Cartesian <-> Sankey)
          instance.dispose();
          instance = null;
          chartRef.current = null;
          appliedThemeRef.current = null;
        }

        if (!instance || instance.isDisposed()) {
          instance = echarts.init(el, themeName, { renderer: 'canvas' });
          chartRef.current = instance;
          appliedThemeRef.current = themeName;
        } else if (appliedThemeRef.current !== themeName) {
          instance.setTheme(themeName);
          appliedThemeRef.current = themeName;
        }

        appliedSeriesTypeRef.current = nextSeriesType;
        instance.setOption(option, { notMerge: true });
        setLoading(false);

        let lastW = el.clientWidth;
        let lastH = el.clientHeight;

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver((entries) => {
            const rect = entries[0]?.contentRect;
            const w = Math.round(rect ? rect.width : el.clientWidth);
            const h = Math.round(rect ? rect.height : el.clientHeight);
            if (w <= 0 || h <= 0 || (w === lastW && h === lastH)) return;
            lastW = w;
            lastH = h;
            if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
            resizeRafId = requestAnimationFrame(() => {
              resizeRafId = null;
              if (!cancelled && chartRef.current && !chartRef.current.isDisposed()) {
                chartRef.current.resize();
              }
            });
          });
          resizeObserver.observe(el);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          setRenderError(err?.message || 'Failed to render chart');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      resizeObserver?.disconnect();
    };
  }, [shouldMount, option, isDark]);

  // Final cleanup on component unmount
  useEffect(() => {
    return () => {
      if (chartRef.current && !chartRef.current.isDisposed()) {
        chartRef.current.dispose();
      }
      chartRef.current = null;
    };
  }, []);

  const exportPng = useCallback(
    (title: string) => {
      const instance = chartRef.current;
      if (!instance || instance.isDisposed()) return;
      const dataUrl = instance.getDataURL({
        type: 'png',
        pixelRatio: 2,
        backgroundColor: isDark ? '#111113' : '#ffffff',
      });
      const slug = (title || 'chart')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'chart';
      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = `${slug}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    },
    [isDark]
  );

  return {
    containerRef,
    loading: isStreaming || (shouldMount && loading),
    renderError,
    exportPng,
  };
}

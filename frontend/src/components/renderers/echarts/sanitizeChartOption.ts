export interface SanitizeChartOptions {
  decal: boolean;
  interactiveZoom: boolean;
  variant?: 'inline' | 'viewer';
}

export type SanitizedChartResult =
  | { ok: true; option: Record<string, any>; title: string; subtitle: string | null; heightPx: number }
  | { ok: false; error: string };

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const JS_CALLBACK_RE = /^\s*(?:function\s*\(|\(?[\w\s,]*\)?\s*=>)/;

/**
 * Strips fences, JS variable assignments (`option =`), line comments, and trailing commas
 * that LLMs occasionally emit around ECharts JSON configs.
 */
export function normalizeChartJsonInput(raw: string): string {
  let s = (raw || '').trim();
  s = s.replace(/^```(?:echarts|json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  s = s.replace(/^(?:const|let|var)?\s*option\s*=\s*/i, '').replace(/;\s*$/, '').trim();
  // Strip JS line comments only outside quoted strings
  s = s.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m.startsWith('"') ? m : ''));
  // Strip trailing commas before } or ]
  s = s.replace(/,\s*([}\]])/g, '$1');
  return s.trim();
}

function stripHtmlTags(value: string): string {
  return value.replace(/<[^>]*>/g, '').replace(/javascript:/gi, '');
}

function deepSanitizeValue(val: unknown): unknown {
  if (typeof val === 'string') {
    if (JS_CALLBACK_RE.test(val)) return undefined;
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(deepSanitizeValue).filter((v) => v !== undefined);
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(k)) continue;
      const cleanVal = deepSanitizeValue(v);
      if (cleanVal !== undefined) {
        out[k] = cleanVal;
      }
    }
    return out;
  }
  return val;
}

function sanitizeTooltip(tooltip: any, defaultTrigger: 'axis' | 'item'): Record<string, any> {
  const base = tooltip && typeof tooltip === 'object' && !Array.isArray(tooltip) ? { ...tooltip } : {};
  if (typeof base.formatter === 'string') {
    base.formatter = stripHtmlTags(base.formatter);
  } else if (base.formatter && typeof base.formatter !== 'string') {
    delete base.formatter;
  }
  return {
    trigger: defaultTrigger,
    ...base,
    confine: true,
    // Enforce richText mode per Apache ECharts security guidelines to prevent innerHTML XSS
    renderMode: 'richText',
  };
}

function inferChartHeight(option: Record<string, any>, variant: 'inline' | 'viewer'): number {
  if (variant === 'viewer') return 460;
  const seriesArr = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const primaryType = String(seriesArr[0]?.type || '').toLowerCase();
  if (primaryType === 'gauge' || option.calendar) return 250;
  if (primaryType === 'treemap' || primaryType === 'sankey') return 360;
  return 310;
}

/**
 * Pure JSON parser, XSS sanitizer, and responsive layout normalizer for ECharts options.
 */
export function sanitizeChartOption(
  rawSpec: string,
  { decal, interactiveZoom, variant = 'inline' }: SanitizeChartOptions
): SanitizedChartResult {
  const normalized = normalizeChartJsonInput(rawSpec);
  if (!normalized) {
    return { ok: false, error: 'Empty chart specification' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Invalid JSON in chart block' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Chart specification must be a JSON object' };
  }

  const clean = deepSanitizeValue(parsed) as Record<string, any>;
  const seriesArr = Array.isArray(clean.series) ? clean.series : clean.series ? [clean.series] : [];
  if (seriesArr.length === 0) {
    return { ok: false, error: 'Chart option must include at least one series' };
  }

  const primaryType = String(seriesArr[0]?.type || '').toLowerCase();
  const isCartesian = Boolean(clean.xAxis || clean.yAxis) || ['bar', 'line', 'scatter', 'boxplot', 'heatmap'].includes(primaryType);
  const needsAxisTooltip = ['bar', 'line', 'boxplot'].includes(primaryType) && !clean.calendar;

  // Extract title/subtitle for external card header so canvas stays clean without duplicate headings
  const rawTitle = Array.isArray(clean.title) ? clean.title[0] : clean.title;
  const chartTitle = typeof rawTitle?.text === 'string' && rawTitle.text.trim() ? rawTitle.text.trim() : 'Financial Chart';
  const chartSubtitle = typeof rawTitle?.subtext === 'string' && rawTitle.subtext.trim() ? rawTitle.subtext.trim() : null;

  const safeOption: Record<string, any> = {
    ...clean,
    backgroundColor: 'transparent',
    animationDuration: clean.animationDuration ?? 350,
    animationDurationUpdate: clean.animationDurationUpdate ?? 250,
    title: { show: false },
    aria: {
      ...(clean.aria && typeof clean.aria === 'object' ? clean.aria : {}),
      enabled: true,
      decal: { show: decal },
    },
    tooltip: sanitizeTooltip(clean.tooltip, needsAxisTooltip ? 'axis' : 'item'),
  };

  if (clean.legend && typeof clean.legend === 'object' && !Array.isArray(clean.legend)) {
    safeOption.legend = {
      type: 'scroll',
      bottom: 6,
      left: 'center',
      ...clean.legend,
    };
  } else if (seriesArr.length > 1 && clean.legend !== false && primaryType !== 'sankey' && primaryType !== 'treemap') {
    safeOption.legend = { type: 'scroll', bottom: 6, left: 'center' };
  }

  if (isCartesian && !clean.calendar) {
    const baseGrid = clean.grid && typeof clean.grid === 'object' && !Array.isArray(clean.grid) ? clean.grid : {};
    safeOption.grid = {
      top: 22,
      left: 16,
      right: 24,
      bottom: safeOption.legend ? 42 : 18,
      ...baseGrid,
      containLabel: true,
    };
  }

  // Keep markLine labels inside plot area so values never clip at right card edge
  const normalizedSeries = seriesArr.map((s: any) => {
    if (!s || typeof s !== 'object') return s;
    const next = {
      ...s,
      animationDuration: s.animationDuration ?? 350,
    };
    if (!interactiveZoom) {
      next.roam = false;
    }
    if (String(next.type || '').toLowerCase() === 'sankey') {
      next.left = next.left ?? 16;
      next.right = next.right ?? 140;
      next.top = next.top ?? 16;
      next.bottom = next.bottom ?? 16;
    }
    if (next.markLine && typeof next.markLine === 'object') {
      next.markLine = {
        ...next.markLine,
        label: {
          position: 'insideEndTop',
          ...(next.markLine.label && typeof next.markLine.label === 'object' ? next.markLine.label : {}),
        },
      };
    }
    return next;
  });

  // Prevent chat scroll traps inline; enable DataZoom slider & wheel zoom only in Modal / Viewer
  if (!interactiveZoom) {
    delete safeOption.dataZoom;
    safeOption.series = normalizedSeries;
  } else {
    safeOption.series = normalizedSeries;
    if (isCartesian && !clean.calendar && !clean.dataZoom) {
      safeOption.dataZoom = [
        { type: 'inside', zoomOnMouseWheel: true, moveOnMouseMove: true },
        { type: 'slider', height: 18, bottom: safeOption.legend ? 30 : 8 },
      ];
      if (safeOption.grid) {
        safeOption.grid.bottom = safeOption.legend ? 66 : 44;
      }
    }
  }

  return {
    ok: true,
    option: safeOption,
    title: chartTitle,
    subtitle: chartSubtitle,
    heightPx: inferChartHeight(safeOption, variant),
  };
}

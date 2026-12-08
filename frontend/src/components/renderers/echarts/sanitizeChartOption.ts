export interface SanitizeChartOptions {
  decal: boolean;
  isDark: boolean;
  interactiveZoom: boolean;
  variant?: 'inline' | 'viewer';
}

export type SanitizedChartResult =
  | { ok: true; option: Record<string, any>; title: string; heightPx: number }
  | { ok: false; error: string };

export const SUPPORTED_SERIES_TYPES = new Set([
  'bar',
  'line',
  'pie',
  'scatter',
  'heatmap',
  'boxplot',
  'treemap',
  'sankey',
  'gauge',
]);

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const JS_CALLBACK_RE = /^\s*(?:function\s*\(|\(?[\w\s,]*\)?\s*=>)/;

/**
 * Strips accidental fences, JS variable wrappers (`option =`), line comments, and trailing commas.
 */
export function normalizeChartJsonInput(raw: string): string {
  let s = (raw || '').trim();
  s = s.replace(/^```(?:echarts|json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  s = s.replace(/^(?:const|let|var)?\s*option\s*=\s*/i, '').replace(/;\s*$/, '').trim();
  s = s.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m.startsWith('"') ? m : ''));
  s = s.replace(/,\s*([}\]])/g, '$1');
  return s.trim();
}

function deepSanitizeValue(val: unknown): unknown {
  if (typeof val === 'string') return JS_CALLBACK_RE.test(val) ? undefined : val;
  if (Array.isArray(val)) return val.map(deepSanitizeValue).filter((v) => v !== undefined);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(k)) continue;
      const cleanVal = deepSanitizeValue(v);
      if (cleanVal !== undefined) out[k] = cleanVal;
    }
    return out;
  }
  return val;
}

function sanitizeTitleObj(titleObj: any) {
  if (!titleObj || typeof titleObj !== 'object') return titleObj;
  // Security Handbook: title.link / title.sublink pass raw URLs unsanitized — strip them
  const { link: _link, sublink: _sublink, ...rest } = titleObj;
  return rest;
}

/**
 * Parses and sanitizes untrusted ECharts JSON while delegating layout, themes,
 * tooltips (`richText` + auto-confine), and PNG export (`toolbox.saveAsImage`) to ECharts 6 built-ins.
 */
export function sanitizeChartOption(
  rawSpec: string,
  { decal, isDark, interactiveZoom, variant = 'inline' }: SanitizeChartOptions
): SanitizedChartResult {
  const normalized = normalizeChartJsonInput(rawSpec);
  if (!normalized) return { ok: false, error: 'Empty chart specification' };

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

  for (const s of seriesArr) {
    const sType = String(s?.type || '').toLowerCase();
    if (!sType || !SUPPORTED_SERIES_TYPES.has(sType)) {
      return {
        ok: false,
        error: `Unsupported chart type '${sType || 'unknown'}'. Supported: ${Array.from(SUPPORTED_SERIES_TYPES).join(', ')}`,
      };
    }
  }

  const primaryType = String(seriesArr[0].type).toLowerCase();
  const isCartesian = Boolean(clean.xAxis || clean.yAxis) || ['bar', 'line', 'scatter', 'boxplot', 'heatmap'].includes(primaryType);

  const sanitizedTitle = Array.isArray(clean.title)
    ? clean.title.map(sanitizeTitleObj)
    : sanitizeTitleObj(clean.title);
  const firstTitle = Array.isArray(sanitizedTitle) ? sanitizedTitle[0] : sanitizedTitle;
  const chartTitle = typeof firstTitle?.text === 'string' && firstTitle.text.trim() ? firstTitle.text.trim() : 'Financial Chart';
  const safeSlug = chartTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chart';

  const rawTooltip = clean.tooltip && typeof clean.tooltip === 'object' && !Array.isArray(clean.tooltip) ? { ...clean.tooltip } : {};
  if (typeof rawTooltip.formatter === 'string') {
    rawTooltip.formatter = rawTooltip.formatter.replace(/<[^>]*>/g, '').replace(/javascript:/gi, '');
  } else if (rawTooltip.formatter) {
    delete rawTooltip.formatter;
  }

  const safeOption: Record<string, any> = {
    ...clean,
    ...(sanitizedTitle !== undefined ? { title: sanitizedTitle } : {}),
    backgroundColor: 'transparent',
    animationDuration: clean.animationDuration ?? 350,
    animationDurationUpdate: clean.animationDurationUpdate ?? 250,
    aria: { enabled: true, decal: { show: decal } },
    tooltip: {
      trigger: ['bar', 'line', 'boxplot'].includes(primaryType) && !clean.calendar ? 'axis' : 'item',
      ...rawTooltip,
      // TooltipRichContent paints via ZRender Canvas (no innerHTML) and defaults confine: true
      renderMode: 'richText',
    },
    toolbox: {
      show: true,
      top: 0,
      padding: 0,
      itemSize: 13,
      right: variant === 'viewer' ? 28 : 52,
      feature: {
        saveAsImage: {
          show: true,
          title: 'Download PNG',
          type: 'png',
          pixelRatio: 2,
          name: safeSlug,
          backgroundColor: isDark ? '#111113' : '#ffffff',
        },
      },
    },
  };

  if (clean.legend && typeof clean.legend === 'object' && !Array.isArray(clean.legend)) {
    safeOption.legend = { type: 'scroll', bottom: 4, ...clean.legend };
  } else if (seriesArr.length > 1 && clean.legend !== false && primaryType !== 'sankey' && primaryType !== 'treemap') {
    safeOption.legend = { type: 'scroll', bottom: 4 };
  }

  // Strip LLM-guessed pixel grid margins so ECharts 6 outerBounds auto-fits axes, title, and bottom legend cleanly
  if (isCartesian && !clean.calendar) {
    delete safeOption.grid;
  }

  safeOption.series = seriesArr.map((s: any) => {
    const next = { ...s, animationDuration: s.animationDuration ?? 350 };
    if (!interactiveZoom) next.roam = false;
    if (String(next.type).toLowerCase() === 'sankey') {
      next.left = next.left ?? 12;
      next.right = next.right ?? '24%';
      next.top = next.top ?? (firstTitle?.text ? 48 : 24);
      next.bottom = next.bottom ?? 16;
    }
    if (next.markLine && typeof next.markLine === 'object') {
      next.markLine = {
        ...next.markLine,
        label: { position: 'insideEndTop', ...(next.markLine.label || {}) },
      };
    }
    return next;
  });

  if (!interactiveZoom) {
    delete safeOption.dataZoom;
  } else if (isCartesian && !clean.calendar && !clean.dataZoom) {
    safeOption.dataZoom = [
      { type: 'inside', zoomOnMouseWheel: true, moveOnMouseMove: true },
      { type: 'slider', height: 16, bottom: safeOption.legend ? 34 : 8 },
    ];
    safeOption.grid = {
      ...(clean.grid && typeof clean.grid === 'object' && !Array.isArray(clean.grid) ? clean.grid : {}),
      bottom: safeOption.legend ? 72 : 44,
    };
  }

  const heightPx = variant === 'viewer' ? 440 : primaryType === 'gauge' || clean.calendar ? 250 : primaryType === 'treemap' || primaryType === 'sankey' ? 360 : 310;
  return { ok: true, option: safeOption, title: chartTitle, heightPx };
}

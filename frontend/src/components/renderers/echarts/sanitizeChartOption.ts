export interface SanitizeChartOptions {
  decal: boolean;
  isDark: boolean;
  interactiveZoom: boolean;
  variant?: 'inline' | 'viewer';
}

export type SanitizedChartResult =
  | { ok: true; option: Record<string, any>; title: string; subtitle: string | null; heightPx: number }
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

// Official Apache ECharts v5 muted, high-readability palette (replaces arbitrary LLM hex colors)
export const AUDIT_PALETTE = [
  '#5470c6', // Slate Blue
  '#91cc75', // Soft Sage
  '#fac858', // Warm Gold
  '#ee6666', // Soft Coral
  '#73c0de', // Soft Sky
  '#3ba272', // Calm Teal
  '#fc8452', // Soft Orange
  '#9a60b4', // Muted Plum
  '#ea7ccc', // Soft Rose
];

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
  const { link: _link, sublink: _sublink, ...rest } = titleObj;
  return rest;
}

function stripColorOverrides(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  const { color, ...rest } = obj;
  return color === 'transparent' ? { ...rest, color: 'transparent' } : rest;
}

function normalizeAxis(axis: any, isSecondaryY = false): any {
  if (!axis || typeof axis !== 'object') return axis;
  return {
    ...axis,
    axisTick: { show: false, ...(axis.axisTick || {}) },
    axisLabel: { hideOverlap: true, ...(axis.axisLabel || {}) },
    ...(isSecondaryY
      ? { splitLine: { show: false } }
      : axis.type === 'value'
        ? { splitLine: { lineStyle: { type: 'dashed', opacity: 0.35, ...(axis.splitLine?.lineStyle || {}) } } }
        : {}),
  };
}

/**
 * Parses, sanitizes, and applies an industry-standard layout & fixed corporate palette:
 * DOM header owns Title/Subtitle/Controls (`title.show: false` in Canvas), leaving the Canvas clean and spacious.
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
  const chartSubtitle = typeof firstTitle?.subtext === 'string' && firstTitle.subtext.trim() ? firstTitle.subtext.trim() : null;

  const rawTooltip = clean.tooltip && typeof clean.tooltip === 'object' && !Array.isArray(clean.tooltip) ? { ...clean.tooltip } : {};
  if (typeof rawTooltip.formatter === 'string') {
    rawTooltip.formatter = rawTooltip.formatter
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/javascript:/gi, '');
  } else if (rawTooltip.formatter) {
    delete rawTooltip.formatter;
  }

  const hasYAxisName = Array.isArray(clean.yAxis)
    ? clean.yAxis.some((a: any) => Boolean(a?.name))
    : Boolean(clean.yAxis?.name);

  const safeOption: Record<string, any> = {
    ...clean,
    color: AUDIT_PALETTE,
    backgroundColor: 'transparent',
    title: { show: false },
    toolbox: { show: false },
    animationDuration: clean.animationDuration ?? 320,
    animationDurationUpdate: clean.animationDurationUpdate ?? 220,
    aria: { enabled: true, decal: { show: decal } },
    tooltip: {
      trigger: ['bar', 'line', 'boxplot'].includes(primaryType) && !clean.calendar ? 'axis' : 'item',
      confine: true,
      backgroundColor: isDark ? '#18181b' : '#ffffff',
      borderColor: isDark ? '#3f3f46' : '#e4e4e7',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: isDark ? '#f4f4f5' : '#18181b', fontSize: 12 },
      ...rawTooltip,
      renderMode: 'richText',
    },
  };

  if (clean.xAxis) {
    safeOption.xAxis = Array.isArray(clean.xAxis)
      ? clean.xAxis.map((a: any) => normalizeAxis(a, false))
      : normalizeAxis(clean.xAxis, false);
  }
  if (clean.yAxis) {
    safeOption.yAxis = Array.isArray(clean.yAxis)
      ? clean.yAxis.map((a: any, i: number) => normalizeAxis(a, i > 0))
      : normalizeAxis(clean.yAxis, false);
  }

  const showLegend = clean.legend !== false && primaryType !== 'sankey' && primaryType !== 'treemap' && primaryType !== 'gauge' &&
    (seriesArr.length > 1 || Boolean(clean.legend) || primaryType === 'pie');

  // Strip LLM-guessed pixel margins; only set clean top clearance for yAxis.name (and bottom clearance for visualMap sliders)
  if (isCartesian && !clean.calendar) {
    safeOption.grid = {
      top: hasYAxisName ? 40 : 20,
      ...(clean.visualMap && !showLegend ? { bottom: 68 } : {}),
    };
  }

  if (showLegend) {
    const legObj = clean.legend && typeof clean.legend === 'object' && !Array.isArray(clean.legend) ? clean.legend : {};
    safeOption.legend = { type: 'scroll', bottom: 4, itemGap: 16, ...legObj };
  }

  const isHorizontalBar = primaryType === 'bar' && (
    (Array.isArray(clean.yAxis) ? clean.yAxis[0]?.type : clean.yAxis?.type) === 'category'
  );
  const isMultiSeries = seriesArr.length > 1;

  safeOption.series = seriesArr.map((s: any) => {
    const sType = String(s.type).toLowerCase();
    const next: Record<string, any> = {
      ...s,
      animationDuration: s.animationDuration ?? 320,
      ...(isMultiSeries && !s.silent ? { emphasis: s.emphasis ?? { focus: 'series' } } : {}),
    };

    // Keep 'transparent' for Waterfall silent base series; strip arbitrary LLM hex colors
    if (!next.silent) {
      if (next.itemStyle) next.itemStyle = stripColorOverrides(next.itemStyle);
      if (next.lineStyle) next.lineStyle = stripColorOverrides(next.lineStyle);
      if (next.areaStyle) next.areaStyle = stripColorOverrides(next.areaStyle);
    }

    if (!interactiveZoom) next.roam = false;

    if (sType === 'bar' && !next.stack && !next.silent) {
      next.itemStyle = {
        borderRadius: isHorizontalBar ? [0, 4, 4, 0] : [4, 4, 0, 0],
        ...(next.itemStyle || {}),
      };
    }

    if (sType === 'line') {
      next.showSymbol = next.showSymbol ?? false;
      next.lineStyle = { width: 2.25, ...(next.lineStyle || {}) };
      if (isMultiSeries && next.label) {
        // Avoid cluttered line numbers overlapping adjacent bars; tooltips show exact values
        next.label = { ...next.label, show: false };
      }
    }

    if (sType === 'pie') {
      next.radius = next.radius ?? ['42%', '70%'];
      next.avoidLabelOverlap = true;
      next.itemStyle = {
        borderRadius: 4,
        borderColor: isDark ? '#111113' : '#ffffff',
        borderWidth: 2,
        ...(next.itemStyle || {}),
      };
    }

    if (sType === 'sankey') {
      next.left = next.left ?? 14;
      next.right = next.right ?? '22%';
      next.top = next.top ?? 16;
      next.bottom = next.bottom ?? 16;
      next.emphasis = { focus: 'adjacency', ...(next.emphasis || {}) };
    }

    if (sType === 'gauge') {
      // Keep dial label/value clear of 0/100 arc end ticks
      next.radius = next.radius ?? '84%';
      next.center = next.center ?? ['50%', '48%'];
      next.detail = { offsetCenter: [0, '38%'], fontSize: 20, ...(next.detail || {}) };
      next.title = { offsetCenter: [0, '78%'], fontSize: 11, ...(next.title || {}) };
    }

    if (next.markLine && typeof next.markLine === 'object') {
      next.markLine = {
        ...next.markLine,
        label: { position: 'insideEndTop', ...(next.markLine.label || {}) },
      };
    }

    return next;
  });

  // Responsive compaction for narrow Right Sidebar (< 420px canvas width) + clean desktop restore on maximize
  const mediaRules: any[] = [];
  if (primaryType === 'sankey') {
    mediaRules.push(
      {
        query: { maxWidth: 420 },
        option: {
          series: [{
            orient: 'vertical',
            left: 10,
            right: 10,
            top: 22,
            bottom: 22,
            nodeWidth: 14,
            nodeGap: 10,
            label: { position: 'top', fontSize: 9.5, width: 88, overflow: 'truncate' },
          }],
        },
      },
      {
        option: {
          series: [{
            orient: 'horizontal',
            left: 14,
            right: '22%',
            top: 16,
            bottom: 16,
            nodeWidth: 20,
            nodeGap: 8,
            label: { position: 'right', fontSize: 12, overflow: 'none' },
          }],
        },
      }
    );
  } else if (primaryType === 'pie') {
    const baseSeries0 = safeOption.series[0] || {};
    mediaRules.push(
      {
        query: { maxWidth: 420 },
        option: {
          legend: { orient: 'horizontal', bottom: 2, left: 'center', itemGap: 10, textStyle: { fontSize: 10 } },
          series: [{ center: ['50%', '43%'], radius: ['38%', '64%'], label: { fontSize: 10 } }],
        },
      },
      {
        option: {
          ...(safeOption.legend ? { legend: safeOption.legend } : {}),
          series: [{
            center: baseSeries0.center ?? ['50%', '50%'],
            radius: baseSeries0.radius ?? ['42%', '70%'],
            label: { fontSize: 12 },
          }],
        },
      }
    );
  } else if (isCartesian && !clean.calendar) {
    mediaRules.push(
      {
        query: { maxWidth: 420 },
        option: {
          legend: { itemGap: 10, textStyle: { fontSize: 10 } },
          xAxis: Array.isArray(safeOption.xAxis)
            ? safeOption.xAxis.map(() => ({ axisLabel: { fontSize: 10, hideOverlap: true }, nameTextStyle: { fontSize: 10 } }))
            : { axisLabel: { fontSize: 10, hideOverlap: true }, nameTextStyle: { fontSize: 10 } },
          yAxis: Array.isArray(safeOption.yAxis)
            ? safeOption.yAxis.map(() => ({ splitNumber: 4, axisLabel: { fontSize: 10 }, nameTextStyle: { fontSize: 10 } }))
            : { splitNumber: 4, axisLabel: { fontSize: 10 }, nameTextStyle: { fontSize: 10 } },
        },
      },
      {
        option: {
          ...(safeOption.legend ? { legend: safeOption.legend } : {}),
          xAxis: Array.isArray(safeOption.xAxis)
            ? safeOption.xAxis.map(() => ({ axisLabel: { fontSize: 12, hideOverlap: true }, nameTextStyle: { fontSize: 12 } }))
            : { axisLabel: { fontSize: 12, hideOverlap: true }, nameTextStyle: { fontSize: 12 } },
          yAxis: Array.isArray(safeOption.yAxis)
            ? safeOption.yAxis.map(() => ({ splitNumber: 5, axisLabel: { fontSize: 12 }, nameTextStyle: { fontSize: 12 } }))
            : { splitNumber: 5, axisLabel: { fontSize: 12 }, nameTextStyle: { fontSize: 12 } },
        },
      }
    );
  }

  if (!interactiveZoom) {
    delete safeOption.dataZoom;
  } else if (isCartesian && !clean.calendar && !clean.dataZoom) {
    const primaryCatAxis = [clean.xAxis, clean.yAxis].flat().find((a: any) => Array.isArray(a?.data));
    const showSlider = (primaryCatAxis?.data?.length ?? 0) > 8;
    safeOption.dataZoom = [
      { type: 'inside', zoomOnMouseWheel: true, moveOnMouseMove: true },
      ...(showSlider ? [{ type: 'slider', height: 16, bottom: showLegend ? 40 : 12 }] : []),
    ];
    safeOption.grid.bottom = showSlider ? (showLegend ? 88 : 54) : (showLegend ? 44 : 20);
  }

  const finalOption = mediaRules.length > 0 ? { baseOption: safeOption, media: mediaRules } : safeOption;

  const heightPx =
    variant === 'viewer'
      ? 440
      : primaryType === 'gauge' || clean.calendar
        ? 260
        : primaryType === 'treemap' || primaryType === 'sankey'
          ? 370
          : 340;

  return { ok: true, option: finalOption, title: chartTitle, subtitle: chartSubtitle, heightPx };
}

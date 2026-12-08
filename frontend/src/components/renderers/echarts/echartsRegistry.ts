import type * as EChartsCoreType from 'echarts/core';

let echartsLoadPromise: Promise<typeof EChartsCoreType> | null = null;
let themesRegistered = false;

const MASH_PALETTE = [
  '#0ea5e9', // sky-500
  '#10b981', // emerald-500
  '#f59e0b', // amber-500
  '#8b5cf6', // violet-500
  '#ef4444', // rose/red-500
  '#06b6d4', // cyan-500
  '#ec4899', // pink-500
  '#84cc16', // lime-500
];

const MASH_LIGHT_THEME = {
  color: MASH_PALETTE,
  backgroundColor: 'transparent',
  textStyle: { color: '#18181b', fontFamily: 'Inter, system-ui, sans-serif' },
  title: {
    textStyle: { color: '#18181b', fontSize: 13, fontWeight: 600 },
    subtextStyle: { color: '#71717a', fontSize: 11 },
  },
  legend: { textStyle: { color: '#52525b', fontSize: 11 } },
  categoryAxis: {
    axisLine: { lineStyle: { color: '#d4d4d8' } },
    axisTick: { lineStyle: { color: '#d4d4d8' } },
    axisLabel: { color: '#52525b', fontSize: 11 },
    splitLine: { lineStyle: { color: '#f4f4f5' } },
  },
  valueAxis: {
    axisLine: { lineStyle: { color: '#d4d4d8' } },
    axisTick: { lineStyle: { color: '#d4d4d8' } },
    axisLabel: { color: '#52525b', fontSize: 11 },
    splitLine: { lineStyle: { color: '#e4e4e7', type: 'dashed' } },
  },
};

const MASH_DARK_THEME = {
  color: MASH_PALETTE,
  backgroundColor: 'transparent',
  textStyle: { color: '#f4f4f6', fontFamily: 'Inter, system-ui, sans-serif' },
  title: {
    textStyle: { color: '#f4f4f6', fontSize: 13, fontWeight: 600 },
    subtextStyle: { color: '#a1a1aa', fontSize: 11 },
  },
  legend: { textStyle: { color: '#a1a1aa', fontSize: 11 } },
  categoryAxis: {
    axisLine: { lineStyle: { color: 'rgba(255,255,255,0.16)' } },
    axisTick: { lineStyle: { color: 'rgba(255,255,255,0.16)' } },
    axisLabel: { color: '#a1a1aa', fontSize: 11 },
    splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } },
  },
  valueAxis: {
    axisLine: { lineStyle: { color: 'rgba(255,255,255,0.16)' } },
    axisTick: { lineStyle: { color: 'rgba(255,255,255,0.16)' } },
    axisLabel: { color: '#a1a1aa', fontSize: 11 },
    splitLine: { lineStyle: { color: 'rgba(255,255,255,0.08)', type: 'dashed' } },
  },
};

/**
 * Lazily loads tree-shaken Apache ECharts (`echarts/core`) with strictly the
 * curated audit/financial chart modules, accessibility decal support, and Canvas renderer.
 */
export function getECharts(): Promise<typeof EChartsCoreType> {
  if (!echartsLoadPromise) {
    echartsLoadPromise = (async () => {
      const [
        echarts,
        {
          BarChart,
          LineChart,
          PieChart,
          ScatterChart,
          HeatmapChart,
          BoxplotChart,
          TreemapChart,
          SankeyChart,
          GaugeChart,
        },
        {
          TitleComponent,
          TooltipComponent,
          GridComponent,
          LegendComponent,
          DatasetComponent,
          TransformComponent,
          VisualMapComponent,
          DataZoomComponent,
          MarkLineComponent,
          MarkAreaComponent,
          CalendarComponent,
          AriaComponent,
        },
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
        BarChart,
        LineChart,
        PieChart,
        ScatterChart,
        HeatmapChart,
        BoxplotChart,
        TreemapChart,
        SankeyChart,
        GaugeChart,
        TitleComponent,
        TooltipComponent,
        GridComponent,
        LegendComponent,
        DatasetComponent,
        TransformComponent,
        VisualMapComponent,
        DataZoomComponent,
        MarkLineComponent,
        MarkAreaComponent,
        CalendarComponent,
        AriaComponent,
        AxisBreak,
        LabelLayout,
        LegacyGridContainLabel,
        CanvasRenderer,
      ]);

      if (!themesRegistered) {
        echarts.registerTheme('mash-light', MASH_LIGHT_THEME);
        echarts.registerTheme('mash-dark', MASH_DARK_THEME);
        themesRegistered = true;
      }

      return echarts;
    })();
  }
  return echartsLoadPromise;
}

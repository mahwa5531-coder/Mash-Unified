"use client";

import React, { memo, useMemo, useState } from 'react';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { cn } from '@/lib/utils';
import { sanitizeChartOption } from './sanitizeChartOption';
import { useEChartsInstance } from './useEChartsInstance';
import { EChartsCardHeader } from './EChartsCardHeader';
import { EChartsCanvas } from './EChartsCanvas';
import { EChartsModal } from './EChartsModal';

export interface EChartsRendererProps {
  spec: string;
  isStreaming?: boolean;
  variant?: 'inline' | 'viewer';
  className?: string;
}

/**
 * Pure presentation facade for Apache ECharts visualizations.
 * Composes sanitization, theme-aware Canvas mounting, Decal toggle, PNG export, and Modal zoom.
 */
export const EChartsRenderer = memo(function EChartsRenderer({
  spec,
  isStreaming = false,
  variant = 'inline',
  className,
}: EChartsRendererProps) {
  const isDark = useIsDarkMode();
  const [decalEnabled, setDecalEnabled] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const isViewer = variant === 'viewer';

  const parsed = useMemo(() => {
    if (isStreaming) return null;
    return sanitizeChartOption(spec, {
      decal: decalEnabled,
      interactiveZoom: isViewer,
      variant,
    });
  }, [spec, isStreaming, decalEnabled, isViewer, variant]);

  const { containerRef, loading, renderError, exportPng } = useEChartsInstance({
    option: parsed?.ok ? parsed.option : null,
    isDark,
    isStreaming,
    alwaysVisible: isViewer,
  });

  const title = parsed?.ok ? parsed.title : 'Financial Chart';
  const subtitle = parsed?.ok ? parsed.subtitle : null;
  const heightPx = parsed?.ok ? parsed.heightPx : 310;
  const hasError = Boolean(renderError || (parsed && !parsed.ok));

  return (
    <>
      <div
        className={cn(
          "rounded-lg border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#111113] overflow-hidden",
          isViewer ? "h-full flex flex-col" : "my-3 shadow-xs",
          className
        )}
      >
        <EChartsCardHeader
          title={title}
          subtitle={subtitle}
          decalEnabled={decalEnabled}
          onToggleDecal={() => setDecalEnabled((v) => !v)}
          onDownloadPng={() => exportPng(title)}
          onExpand={isViewer ? undefined : () => setIsModalOpen(true)}
          disabled={isStreaming || hasError}
        />

        <div className={cn("p-2", isViewer && "flex-1 min-h-0")}>
          <EChartsCanvas
            containerRef={containerRef}
            heightPx={isViewer ? '100%' : heightPx}
            loading={loading}
            isStreaming={isStreaming}
            parseError={parsed && !parsed.ok ? parsed.error : null}
            renderError={renderError}
            rawSpec={spec}
          />
        </div>
      </div>

      {!isViewer && (
        <EChartsModal
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          rawSpec={spec}
          isDark={isDark}
          decalEnabled={decalEnabled}
          onToggleDecal={() => setDecalEnabled((v) => !v)}
        />
      )}
    </>
  );
});

export default EChartsRenderer;

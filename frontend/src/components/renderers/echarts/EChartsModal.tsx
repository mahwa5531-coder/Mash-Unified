"use client";

import React, { useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Download, Grid2x2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { sanitizeChartOption } from './sanitizeChartOption';
import { useEChartsInstance } from './useEChartsInstance';
import { EChartsCanvas } from './EChartsCanvas';

export interface EChartsModalProps {
  isOpen: boolean;
  onClose: () => void;
  rawSpec: string;
  isDark: boolean;
  decalEnabled: boolean;
  onToggleDecal: () => void;
}

/**
 * Full-size modal lightbox with interactive DataZoom slider, mouse-wheel zoom,
 * Decal toggle, and 2x DPI PNG export.
 */
export function EChartsModal({
  isOpen,
  onClose,
  rawSpec,
  isDark,
  decalEnabled,
  onToggleDecal,
}: EChartsModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, onClose]);

  const parsed = useMemo(
    () => (isOpen ? sanitizeChartOption(rawSpec, { decal: decalEnabled, interactiveZoom: true, variant: 'viewer' }) : null),
    [isOpen, rawSpec, decalEnabled]
  );

  const { containerRef, loading, renderError, exportPng } = useEChartsInstance({
    option: parsed?.ok ? parsed.option : null,
    isDark,
    isStreaming: false,
    alwaysVisible: isOpen,
  });

  if (!isOpen || typeof document === 'undefined') return null;

  const title = parsed?.ok ? parsed.title : 'Chart View';

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 sm:p-8 animate-in fade-in duration-150"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-5xl max-h-[90vh] flex flex-col rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#111113] shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 text-xs select-none">
          <span className="font-sans font-medium text-foreground truncate">{title}</span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onToggleDecal}
              aria-pressed={decalEnabled}
              className={cn(
                "flex items-center gap-1.5 px-2.5 py-1 rounded border text-[11px] transition-colors cursor-pointer",
                decalEnabled
                  ? "border-sky-500/40 bg-sky-500/15 text-sky-600 dark:text-sky-400"
                  : "border-zinc-200 dark:border-zinc-700 text-muted-foreground hover:text-foreground hover:bg-muted"
              )}
            >
              <Grid2x2 size={12} />
              <span>Decal Pattern</span>
            </button>
            <button
              type="button"
              onClick={() => exportPng(title)}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
            >
              <Download size={12} />
              <span>Download PNG</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded-md text-zinc-500 hover:text-foreground hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              title="Close (Esc)"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 w-full p-4 bg-white dark:bg-[#111113]">
          <EChartsCanvas
            containerRef={containerRef}
            heightPx="68vh"
            loading={loading}
            isStreaming={false}
            parseError={parsed && !parsed.ok ? parsed.error : null}
            renderError={renderError}
            rawSpec={rawSpec}
          />
        </div>
      </div>
    </div>,
    document.body
  );
}

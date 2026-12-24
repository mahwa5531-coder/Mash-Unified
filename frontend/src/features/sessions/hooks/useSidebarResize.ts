"use client";

import { useState, useRef, useCallback, MouseEvent as ReactMouseEvent } from 'react';

export const SIDEBAR_MIN_WIDTH = 280;
export const SIDEBAR_MAX_WIDTH = 380;
export const SIDEBAR_DEFAULT_WIDTH = 280;

interface UseSidebarResizeProps {
  controlledWidth?: number;
  onWidthChange?: (width: number) => void;
}

export function useSidebarResize({
  controlledWidth,
  onWidthChange,
}: UseSidebarResizeProps) {
  const [internalWidth, setInternalWidth] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('mash_sidebar_width');
        if (saved) {
          const parsed = parseInt(saved, 10);
          if (!isNaN(parsed)) return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, parsed));
        }
      } catch {}
    }
    return SIDEBAR_DEFAULT_WIDTH;
  });
  const effectiveWidth = controlledWidth !== undefined ? controlledWidth : internalWidth;
  const isResizingRef = useRef<boolean>(false);
  const startXRef = useRef<number>(0);
  const startWidthRef = useRef<number>(SIDEBAR_DEFAULT_WIDTH);

  const startResizing = useCallback((e: ReactMouseEvent) => {
    e.preventDefault();
    isResizingRef.current = true;
    startXRef.current = e.clientX;
    startWidthRef.current = effectiveWidth;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    let resizeRaf: number | null = null;
    let pendingWidth = effectiveWidth;

    const handleMouseMove = (ev: MouseEvent) => {
      if (!isResizingRef.current) return;
      const delta = ev.clientX - startXRef.current;
      pendingWidth = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, startWidthRef.current + delta));

      if (resizeRaf === null) {
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = null;
          if (onWidthChange) {
            onWidthChange(pendingWidth);
          } else {
            setInternalWidth(pendingWidth);
          }
        });
      }
    };

    const handleMouseUp = () => {
      if (resizeRaf !== null) {
        cancelAnimationFrame(resizeRaf);
        resizeRaf = null;
      }
      isResizingRef.current = false;
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      // Flush final drag width even if mouseup arrived before the queued rAF fired.
      if (onWidthChange) {
        onWidthChange(pendingWidth);
      } else {
        setInternalWidth(pendingWidth);
      }
      try {
        localStorage.setItem('mash_sidebar_width', String(pendingWidth));
      } catch {}
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  }, [effectiveWidth, onWidthChange]);

  return {
    width: effectiveWidth,
    startResizing,
  };
}

"use client";

import React from 'react';
import dynamic from 'next/dynamic';
import { Loader2, ExternalLink, FileSpreadsheet } from 'lucide-react';

// Dynamically import XlsxViewer with SSR disabled for browser WebAssembly execution.
// Turbopack bundles duke_sheets_wasm_bg.wasm, office_charts*.wasm, and xlsx-worker.js
// into _next/static/media automatically via import.meta.url (no public/ duplicate needed).
const DynamicXlsxViewer = dynamic(
  () => import('@extend-ai/react-xlsx').then((mod) => mod.XlsxViewer),
  {
    ssr: false,
    loading: () => (
      <div className="flex flex-col items-center justify-center h-full w-full py-16 text-zinc-500 dark:text-zinc-400 gap-3">
        <Loader2 size={18} className="animate-spin text-zinc-400 dark:text-zinc-500" />
        <span className="text-xs font-medium">Initializing virtualized spreadsheet engine...</span>
      </div>
    ),
  }
);

export interface ExcelViewerProps {
  /** The binary workbook data to render */
  file: ArrayBuffer;
  /** Display file name for the workbook and sheet tabs */
  fileName?: string;
  /** Whether dark palette should be applied */
  isDark?: boolean;
  /** Whether cell mutations/editing are disabled (default: true) */
  readOnly?: boolean;
  /** Allow resizing rows and columns in read-only mode (default: true) */
  allowResizeInReadOnly?: boolean;
  /** Show the built-in toolbar with zoom and sheet controls (default: true) */
  showDefaultToolbar?: boolean;
  /** Render embedded DrawingML charts, shapes, and images (default: true) */
  showImages?: boolean;
  /** CSS class applied to the container */
  className?: string;
  /** Container height */
  height?: React.CSSProperties['height'];
  /** Optional callback to open the workbook directly in Microsoft Excel */
  onOpenExternal?: () => void;
  /** Optional download URL fallback when external launch is unavailable */
  downloadUrl?: string;
}

/**
 * Pure, unitised spreadsheet viewer component.
 * Wraps @extend-ai/react-xlsx with WebAssembly bootstrapping,
 * canvas virtualization, sheet tab navigation, and memory guards.
 */
export function ExcelViewer({
  file,
  fileName = 'Workbook.xlsx',
  isDark = false,
  readOnly = true,
  allowResizeInReadOnly = true,
  showDefaultToolbar = true,
  showImages = true,
  className = 'w-full h-full',
  height = '100%',
  onOpenExternal,
  downloadUrl,
}: ExcelViewerProps) {
  return (
    <div className={`relative w-full h-full min-h-0 overflow-hidden ${className}`}>
      <DynamicXlsxViewer
        file={file}
        fileName={fileName}
        isDark={isDark}
        readOnly={readOnly}
        allowResizeInReadOnly={allowResizeInReadOnly}
        showDefaultToolbar={showDefaultToolbar}
        showImages={showImages}
        maxFileSizeBytes={50 * 1024 * 1024}
        className="w-full h-full"
        height={height}
        renderScroller={({ children, viewportProps }) => (
          <div
            {...viewportProps}
            className={`${viewportProps.className || ''} custom-scrollbar`.trim()}
          >
            {children}
          </div>
        )}
        fileTooLargeState={(props) => (
          <div className="flex flex-col items-center justify-center p-8 text-center h-full select-none font-sans">
            <div className="w-10 h-10 rounded-xl bg-zinc-200/70 dark:bg-white/[0.05] border border-zinc-300/60 dark:border-white/[0.08] flex items-center justify-center text-zinc-500 dark:text-zinc-400 mb-2.5 shadow-2xs">
              <FileSpreadsheet size={18} strokeWidth={1.75} />
            </div>
            <h3 className="text-[13px] font-medium text-zinc-800 dark:text-zinc-200 tracking-tight">
              Large Workbook ({(props.fileSizeBytes / (1024 * 1024)).toFixed(1)} MB)
            </h3>
            <p className="text-[12px] text-zinc-500 dark:text-zinc-400 mt-1 max-w-xs leading-relaxed">
              Too large for in-app preview ({(props.maxFileSizeBytes / (1024 * 1024)).toFixed(0)} MB limit). Open directly in Microsoft Excel from your workspace.
            </p>
            {onOpenExternal ? (
              <button
                type="button"
                onClick={onOpenExternal}
                className="mt-3.5 inline-flex items-center gap-1.5 h-[25px] px-3 rounded-full font-sans text-[11.5px] font-medium leading-none cursor-pointer transition-all bg-zinc-900 hover:bg-zinc-800 dark:bg-white/[0.09] dark:hover:bg-white/[0.15] text-white dark:text-zinc-100 border border-zinc-800 dark:border-white/[0.14] shadow-2xs"
              >
                <ExternalLink size={11} />
                <span>Open in Excel</span>
              </button>
            ) : downloadUrl ? (
              <a
                href={downloadUrl}
                download={fileName}
                className="mt-3.5 inline-flex items-center gap-1.5 h-[25px] px-3 rounded-full font-sans text-[11.5px] font-medium leading-none transition-all bg-zinc-900 hover:bg-zinc-800 dark:bg-white/[0.09] dark:hover:bg-white/[0.15] text-white dark:text-zinc-100 border border-zinc-800 dark:border-white/[0.14] shadow-2xs"
              >
                <ExternalLink size={11} />
                <span>Open File</span>
              </a>
            ) : null}
          </div>
        )}
      />
    </div>
  );
}

export default ExcelViewer;

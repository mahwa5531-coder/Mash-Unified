"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Maximize2, X } from "lucide-react";

const TABLE_CLASSES =
  "w-full min-w-full text-[13px] border-collapse bg-transparent [&_thead]:border-b [&_thead]:border-zinc-300 dark:[&_thead]:border-zinc-700 [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-zinc-100 dark:[&_th]:bg-[#18181c] [&_th]:whitespace-nowrap [&_th]:py-2.5 [&_th]:px-3.5 [&_th]:font-semibold [&_th]:text-zinc-900 dark:[&_th]:text-zinc-100 [&_th]:text-[12.5px] [&_th]:border-r [&_th]:border-zinc-300/80 dark:[&_th]:border-zinc-700/80 [&_th:last-child]:border-r-0 [&_tbody]:divide-y [&_tbody]:divide-zinc-200 dark:[&_tbody]:divide-zinc-800/80 [&_tbody_tr]:hover:bg-zinc-50/80 dark:[&_tbody_tr]:hover:bg-white/[0.03] [&_tbody_tr]:transition-colors [&_td]:border-r [&_td]:border-zinc-200 dark:[&_td]:border-zinc-800/60 [&_td:last-child]:border-r-0 [&_td]:py-2 [&_td]:px-3.5 [&_td]:text-zinc-900 dark:[&_td]:text-zinc-100 [&_td]:tabular-nums";

// Copies rendered table cells as TSV so pasting directly into Excel keeps columns aligned.
function extractTableTsv(table: HTMLTableElement | null): string {
  if (!table) return "";
  return Array.from(table.querySelectorAll("tr"))
    .map((tr) =>
      Array.from(tr.querySelectorAll("th, td"))
        .map((cell) => (cell.textContent || "").replace(/\s+/g, " ").trim())
        .join("\t")
    )
    .join("\n");
}

// ----------------------------------------------------------------------
// Clean Table Container for Chat & Markdown Viewers
// Boxed grid with sticky natural-case headers, responsive horizontal scroll,
// hover-only Copy (TSV) + Expand lightbox modal matching ImageLightboxModal.
// In chat mode: generous max-height ceiling so normal/medium tables render fully
// without inner scroll traps; massive datasets scroll cleanly inside.
// ----------------------------------------------------------------------
export default function TableContainer({
  children,
  isChat = false,
}: {
  children?: React.ReactNode;
  isChat?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const keyedChildren = useMemo(() => {
    return React.Children.map(children, (child, idx) => {
      if (React.isValidElement(child) && !child.key) {
        return React.cloneElement(child, { key: `tbl_child_${idx}` } as any);
      }
      return child;
    });
  }, [children]);

  const handleCopy = useCallback(async () => {
    const tsv = extractTableTsv(tableRef.current);
    if (!tsv) return;
    try {
      await navigator.clipboard.writeText(tsv);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (e.g. non-secure context) — fail quietly.
    }
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  return (
    <>
      <div className="group relative my-3 max-w-full">
        {/* Hover-only floating Copy + Expand controls */}
        <div className="absolute top-1.5 right-2 z-20 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150">
          <button
            type="button"
            onClick={handleCopy}
            className="p-1.5 rounded-md bg-white/95 dark:bg-[#232329]/95 border border-zinc-300/90 dark:border-zinc-700/90 text-zinc-600 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-700/80 shadow-sm backdrop-blur-sm transition-colors cursor-pointer"
            title={copied ? "Copied as Excel-ready TSV" : "Copy table"}
            aria-label="Copy table"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="p-1.5 rounded-md bg-white/95 dark:bg-[#232329]/95 border border-zinc-300/90 dark:border-zinc-700/90 text-zinc-600 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-700/80 shadow-sm backdrop-blur-sm transition-colors cursor-pointer"
            title="Expand table"
            aria-label="Expand table"
          >
            <Maximize2 size={13} />
          </button>
        </div>

        <div
          className={`overflow-x-auto select-text custom-scrollbar max-w-full rounded-lg border border-zinc-300 dark:border-zinc-800 shadow-sm bg-white dark:bg-[var(--m-bg-app,#09090b)] ${
            isChat ? "max-h-[1850px] overflow-y-auto" : ""
          }`}
        >
          <table ref={tableRef} className={TABLE_CLASSES}>
            {keyedChildren}
          </table>
        </div>
      </div>

      {expanded &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-[99999] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 sm:p-10"
            onClick={() => setExpanded(false)}
          >
            {/* Floating top-right Copy + Close controls (matches ImageLightboxModal) */}
            <div
              className="absolute top-10 right-4 z-10 flex items-center gap-1.5"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={handleCopy}
                className="p-2 rounded-full bg-white/15 hover:bg-white/25 text-white/90 hover:text-white backdrop-blur-md transition-colors cursor-pointer shadow-sm"
                title={copied ? "Copied" : "Copy table as Excel-ready TSV"}
                aria-label={copied ? "Copied" : "Copy expanded table"}
              >
                {copied ? <Check size={15} /> : <Copy size={15} />}
              </button>
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="p-2 rounded-full bg-white/15 hover:bg-white/25 text-white/90 hover:text-white backdrop-blur-md transition-colors cursor-pointer shadow-sm"
                title="Close (Esc or click outside)"
                aria-label="Close expanded table"
              >
                <X size={16} />
              </button>
            </div>

            <div
              role="dialog"
              aria-modal="true"
              aria-label="Expanded table view"
              className="max-w-[94vw] max-h-[86vh] overflow-auto select-text custom-scrollbar rounded-xl border border-zinc-300 dark:border-zinc-700/80 bg-white dark:bg-[#0e0e11] shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <table className={TABLE_CLASSES}>{keyedChildren}</table>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

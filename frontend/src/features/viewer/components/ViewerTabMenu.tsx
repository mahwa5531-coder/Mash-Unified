"use client";

import React, { useState } from 'react';
import { MoreVertical, Copy, Download, ExternalLink, FileText, FileImage, X } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { BASE_URL } from '@/services/client';
import { openSystemFile } from '@/services/files';
import { exportPortableMarkdown, exportViewerToPdf } from '../utils/exportDeliverable';
import type { TabItem } from '../types';

interface ViewerTabMenuProps {
  activeTab: TabItem;
  content?: string;
  onCloseTab: (e: React.MouseEvent, tabId: string) => void;
  sessionId?: string;
}

export function ViewerTabMenu({ activeTab, content = '', onCloseTab, sessionId }: ViewerTabMenuProps) {
  const sessionQuery = sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : '';
  const [exporting, setExporting] = useState(false);
  const nameLower = (activeTab.path || activeTab.title || '').toLowerCase();
  const isMarkdown = nameLower.endsWith('.md');
  const isChartOrMd = isMarkdown || nameLower.endsWith('.echarts.json');

  const handleExportPdf = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await exportViewerToPdf({
        title: activeTab.title || 'Deliverable',
        filename: activeTab.title || 'Deliverable.pdf',
      });
    } finally {
      setExporting(false);
    }
  };

  const handleExportPortableMd = async () => {
    if (exporting || !content) return;
    setExporting(true);
    try {
      await exportPortableMarkdown({
        markdown: content,
        filename: activeTab.title || 'Deliverable.md',
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="p-1 text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white bg-transparent hover:bg-transparent transition-colors duration-100 cursor-pointer outline-none"
          title="More options"
          aria-label="More options"
        >
          <MoreVertical size={13} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56 bg-white dark:bg-[#18181a] border border-zinc-200 dark:border-white/[0.08] shadow-xl p-1 rounded-xl">
        {content && (
          <DropdownMenuItem
            onClick={() => navigator.clipboard.writeText(content).catch(() => {})}
            className="text-xs gap-2 cursor-pointer rounded-lg py-1.5"
          >
            <Copy className="h-3.5 w-3.5 text-muted-foreground" />
            <span>Copy Content</span>
          </DropdownMenuItem>
        )}

        {activeTab.path && (
          <DropdownMenuItem
            onClick={() => navigator.clipboard.writeText(activeTab.path!).catch(() => {})}
            className="text-xs gap-2 cursor-pointer rounded-lg py-1.5"
          >
            <Copy className="h-3.5 w-3.5 text-muted-foreground" />
            <span>Copy Path</span>
          </DropdownMenuItem>
        )}

        {isChartOrMd && content && (
          <>
            <DropdownMenuItem
              disabled={exporting}
              onClick={handleExportPdf}
              className="text-xs gap-2 cursor-pointer rounded-lg py-1.5"
            >
              <FileText className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{exporting ? 'Exporting...' : 'Export as PDF'}</span>
            </DropdownMenuItem>
            {isMarkdown && (
              <DropdownMenuItem
                disabled={exporting}
                onClick={handleExportPortableMd}
                className="text-xs gap-2 cursor-pointer rounded-lg py-1.5"
              >
                <FileImage className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Export Portable Markdown</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator className="my-1 bg-zinc-200 dark:bg-white/[0.06]" />
          </>
        )}

        {activeTab.path && (
          <>
            <DropdownMenuItem
              onClick={() => openSystemFile(activeTab.path!, sessionId)}
              className="text-xs gap-2 cursor-pointer rounded-lg py-1.5"
            >
              <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Open in Default App</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                const a = document.createElement('a');
                a.href = `${BASE_URL}/files/content?path=${encodeURIComponent(activeTab.path!)}&raw=true${sessionQuery}`;
                a.download = activeTab.title || 'file';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
              }}
              className="text-xs gap-2 cursor-pointer rounded-lg py-1.5"
            >
              <Download className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Download File</span>
            </DropdownMenuItem>
          </>
        )}

        <DropdownMenuSeparator className="my-1 bg-zinc-200 dark:bg-white/[0.06]" />

        <DropdownMenuItem
          onClick={(e) => onCloseTab(e, activeTab.id)}
          className="text-xs gap-2 cursor-pointer rounded-lg py-1.5 text-red-500 hover:text-red-600 focus:text-red-600"
        >
          <X className="h-3.5 w-3.5" />
          <span>Close Tab</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

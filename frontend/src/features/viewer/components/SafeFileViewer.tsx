"use client";

import React, { useMemo } from 'react';
import dynamic from 'next/dynamic';
import { Download, AlertTriangle, Loader2 } from 'lucide-react';
import { BASE_URL } from '@/services/client';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { ImageViewer } from './renderers/ImageViewer';
import { PdfViewer } from './renderers/PdfViewer';
import { FileViewerNotice } from './renderers/FileViewerNotice';
import { ExcelViewerCard } from './renderers/ExcelViewerCard';
import { EChartsRenderer } from '@/components/renderers/echarts/EChartsRenderer';
import { AgentMarkdown } from '@/components/markdown/AgentMarkdown';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { fastFormatJsonLine } from '@/features/viewer/utils/fastJsonFormatter';
import { loader } from '@monaco-editor/react';

// Confine Monaco runtime to local bundled assets in /monaco/vs for offline air-gapped support
if (typeof window !== 'undefined') {
  loader.config({
    paths: {
      vs: '/monaco/vs',
    },
  });
}

const MonacoEditor = dynamic(() => import('@monaco-editor/react'), {
  ssr: false,
  loading: () => (
    <div className="flex flex-col items-center justify-center h-full py-16 text-zinc-500 text-xs gap-2">
      <Loader2 size={18} className="animate-spin text-zinc-400 dark:text-zinc-500" />
      <span>Loading virtualized editor...</span>
    </div>
  ),
});

export interface SafeFileViewerProps {
  filename: string;
  path?: string;
  sessionId?: string;
  content: string;
  isLoading: boolean;
  viewMode?: 'preview' | 'raw';
  onViewModeChange?: (mode: 'preview' | 'raw') => void;
  hideToolbar?: boolean;
  isTruncated?: boolean;
  is_truncated?: boolean;
  onRetry?: () => void;
  onOpenFile?: (path: string) => void;
}

const EXT_LANG_MAP: Record<string, string> = {
  py: 'python',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  html: 'html',
  css: 'css',
  scss: 'scss',
  sql: 'sql',
  sh: 'shell',
  bash: 'shell',
  ps1: 'powershell',
  yaml: 'yaml',
  yml: 'yaml',
  rs: 'rust',
  go: 'go',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  md: 'markdown',
  xml: 'xml',
  svg: 'xml',
  txt: 'text',
  log: 'text',
  env: 'text',
  csv: 'text',
};

export default function SafeFileViewer({ 
  filename, 
  path, 
  sessionId,
  content, 
  isLoading,
  viewMode = 'preview',
  isTruncated,
  is_truncated,
  onRetry,
  onOpenFile,
}: SafeFileViewerProps) {
  const isDark = useIsDarkMode();

  const rawPath = path || filename || '';
  const cleanName = rawPath.split('#')[0].split('?')[0].toLowerCase();
  const isImage = /\.(png|jpg|jpeg|svg|gif|webp|ico|bmp)$/.test(cleanName);
  const isMarkdown = /\.md$/i.test(cleanName);
  const isECharts = /\.echarts\.json$/i.test(cleanName);
  const isBinaryExcel = /\.(xlsx|xls|xlsm|xltx|xltm|xlsb|ods)$/i.test(cleanName);
  const isPdf = /\.pdf$/i.test(cleanName);
  const isUnsupported = /\.(docx|doc|pptx|ppt|zip|tar|gz|7z|rar|exe|bin|iso|dmg|dll|so|dylib|db|sqlite|sqlite3)$/i.test(cleanName);

  const monacoLang = useMemo(() => {
    const ext = cleanName.split('.').pop()?.toLowerCase() || '';
    return EXT_LANG_MAP[ext] || 'text';
  }, [cleanName]);

  const isTruncatedFile = Boolean(isTruncated || is_truncated || (content?.length || 0) >= 10_000_000);

  const displayedContent = useMemo(() => {
    if (!content) return '// Empty file';
    // Zero-AST single-pass line formatting for minified JSON/data files
    // Injects newlines so Monaco's line virtualization handles massive files with 0 truncation
    if (cleanName.endsWith('.json') || cleanName.endsWith('.jsonl')) {
      if (content.length <= 5_000_000) {
        return fastFormatJsonLine(content);
      }
      // For massive single-line JSON files (> 5MB), format initial 2MB preview chunk to prevent UI freeze
      if (!content.includes('\n')) {
        return fastFormatJsonLine(content.slice(0, 2_000_000)) + '\n\n// ... [Additional records loaded. Use Download Full File above for complete raw dataset]';
      }
      return content;
    }
    if (content.length > 100_000 && !content.includes('\n')) {
      return content.slice(0, 5000) + '... [line truncated for browser safety]';
    }
    return content;
  }, [content, cleanName]);

  const sessionQuery = sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : '';

  if (isLoading) {
    return (
      <div className="flex flex-col items-center justify-center py-24 text-[var(--text-muted)] gap-3">
        <Loader2 size={18} className="animate-spin text-zinc-400 dark:text-zinc-500" />
        <span className="text-xs font-medium">Loading file content...</span>
      </div>
    );
  }

  // Dedicated binary & media renderers evaluated first
  if (isImage) {
    return <ImageViewer filename={filename} path={path} sessionQuery={sessionQuery} />;
  }

  if (isPdf) {
    return <PdfViewer filename={filename} path={path} sessionId={sessionId} sessionQuery={sessionQuery} />;
  }

  if (isBinaryExcel) {
    return (
      <ExcelViewerCard
        filename={filename}
        path={path}
        sessionId={sessionId}
        sessionQuery={sessionQuery}
      />
    );
  }

  if (isUnsupported) {
    return <FileViewerNotice message="File format not supported" filename={filename} path={path} />;
  }

  const isAccessDenied = Boolean(
    content && (
      content.includes('Access denied') ||
      content.includes('outside authorized') ||
      content.includes('strictly forbidden') ||
      content.includes('Access Denied')
    )
  );

  if (isAccessDenied) {
    return <FileViewerNotice message={content || "Access denied: permission denied by operating system"} filename={filename} path={path} onRetry={onRetry} />;
  }

  const isFileNotFound = Boolean(
    content && (
      content.includes('not found on local disk') ||
      content.includes('File not found') ||
      content.includes('Failed to load file content') ||
      content.startsWith('Error loading file:')
    )
  );

  if (isFileNotFound) {
    return <FileViewerNotice message="File not found" filename={filename} path={path} onRetry={onRetry} />;
  }

  const handleEditorWillMount = (monaco: any) => {
    monaco.editor.defineTheme('pitch-black', {
      base: 'vs-dark',
      inherit: true,
      rules: [],
      colors: {
        'editor.background': '#09090b',
        'editorGutter.background': '#09090b',
        'editor.lineHighlightBackground': '#18181b',
        'editorLineNumber.foreground': '#52525b',
        'editorLineNumber.activeForeground': '#a1a1aa',
      },
    });
    monaco.editor.defineTheme('light-app', {
      base: 'vs',
      inherit: true,
      rules: [],
      colors: {
        'editor.background': '#FFFFFF',
        'editorGutter.background': '#FFFFFF',
        'editor.lineHighlightBackground': '#F4F4F5',
        'editorLineNumber.foreground': '#a1a1aa',
        'editorLineNumber.activeForeground': '#52525b',
      },
    });
  };

  return (
    <div className="flex flex-col h-full bg-[var(--bg-app)] overflow-hidden">
      {/* Massive File Status Bar */}
      {isTruncatedFile && (
        <div className="px-3 py-1.5 bg-amber-500/10 border-b border-amber-500/25 flex items-center justify-between text-xs text-amber-600 dark:text-amber-400 select-none shrink-0 gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle size={14} className="shrink-0 text-amber-500" />
            <span className="truncate">
              <strong>Massive File</strong> — Displaying initial 10MB preview.
            </span>
          </div>
          <a
            href={`${BASE_URL}/files/content?path=${encodeURIComponent(path || filename)}&raw=true${sessionQuery}`}
            download={filename}
            className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-600 dark:text-amber-300 font-medium transition-colors cursor-pointer flex items-center gap-1 shrink-0"
          >
            <Download size={12} />
            <span>Download Full File</span>
          </a>
        </div>
      )}

      {/* Content Body */}
      {isECharts && viewMode === 'preview' ? (
        <div
          data-mash-viewer-root="true"
          className="flex-1 overflow-hidden p-3 bg-[var(--bg-app)] flex flex-col items-center justify-center min-h-0"
        >
          <ErrorBoundary
            scope="echarts-viewer"
            fallback={
              <pre className="p-5 font-mono text-[12.5px] leading-relaxed whitespace-pre overflow-auto select-text bg-[var(--bg-app)]">
                {displayedContent}
              </pre>
            }
          >
            <EChartsRenderer spec={content || ''} variant="viewer" className="w-full max-w-4xl max-h-full" />
          </ErrorBoundary>
        </div>
      ) : isMarkdown && viewMode === 'preview' ? (
        <div
          data-mash-viewer-root="true"
          className="@container flex-1 overflow-auto custom-scrollbar min-h-full bg-[var(--bg-app)] text-zinc-900 dark:text-zinc-100 select-text"
        >
          <ErrorBoundary
            scope="markdown-viewer"
            fallback={
              <pre className="p-5 font-mono text-[12.5px] leading-relaxed whitespace-pre overflow-auto select-text bg-[var(--bg-app)]">
                {displayedContent}
              </pre>
            }
          >
            <AgentMarkdown
              content={content ? displayedContent : '// Empty markdown file'}
              mode="artifact"
              isStreaming={false}
              sessionId={sessionId}
              onOpenFile={onOpenFile}
            />
          </ErrorBoundary>
        </div>
      ) : (
        <div className="flex-1 w-full h-full min-h-[350px] bg-[var(--bg-app)] text-[12.5px] leading-relaxed select-text flex flex-col overflow-hidden">
          <ErrorBoundary
            scope="monaco-editor"
            fallback={
              <pre 
                style={{ contentVisibility: 'auto', containIntrinsicSize: '0 500px' }}
                className="p-5 font-mono text-[12.5px] leading-relaxed select-text whitespace-pre overflow-x-auto text-zinc-800 dark:text-zinc-200 h-full overflow-auto bg-[var(--bg-app)]"
              >
                {displayedContent}
              </pre>
            }
          >
            <MonacoEditor
              height="100%"
              language={monacoLang}
              theme={isDark ? 'pitch-black' : 'light-app'}
              beforeMount={handleEditorWillMount}
              value={displayedContent}
              options={{
                readOnly: true,
                domReadOnly: true,
                minimap: { enabled: false },
                fontSize: 12.5,
                lineHeight: 1.6,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
                lineNumbers: 'on',
                scrollBeyondLastLine: false,
                automaticLayout: true,
                wordWrap: 'off',
                renderLineHighlight: 'none',
                contextmenu: true,
                folding: false,
                largeFileOptimizations: true,
                maxTokenizationLineLength: 20000,
                stopRenderingLineAfter: 10000,
                overviewRulerLanes: 0,
                scrollbar: {
                  vertical: 'visible',
                  horizontal: 'auto',
                  verticalScrollbarSize: 8,
                  horizontalScrollbarSize: 8,
                },
              }}
            />
          </ErrorBoundary>
        </div>
      )}
    </div>
  );
}

"use client";

// Explorer mode: Audit Deliverables, Working Papers, and lazy-loaded Client Workspace Files
// reusing canonical CollapsibleSection, FilePill, and FileIcon primitives.
import React, { useState, useEffect, useCallback } from 'react';
import { ChevronRight, Loader2, Folder, FolderOpen, Search, X } from 'lucide-react';
import { CollapsibleSection } from './CollapsibleSection';
import { FilePill } from '@/primitives/FilePill';
import { FileIcon } from '@/primitives/FileIcon';
import { fetchWorkspaceTree, type SessionArtifactsData, type WorkspaceTreeEntry } from '@/services/artifacts';

interface ExplorerPanelProps {
  sessionId?: string;
  artifactsData: SessionArtifactsData;
  openSections: {
    deliverables?: boolean;
    workingPapers?: boolean;
    workspaceFiles?: boolean;
    [key: string]: boolean | undefined;
  };
  toggleSection: (key: 'deliverables' | 'workingPapers' | 'workspaceFiles') => void;
  openFileTab: (name: string, fullPath: string, type?: 'file' | 'image') => void;
}

export function ExplorerPanel({
  sessionId,
  artifactsData,
  openSections,
  toggleSection,
  openFileTab,
}: ExplorerPanelProps) {
  const storageKey = artifactsData.projectDirectory
    ? `lv_rsb_expanded_dirs:${artifactsData.projectDirectory}`
    : null;

  const [treeByDir, setTreeByDir] = useState<Record<string, WorkspaceTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');

  const loadDir = useCallback(
    async (relPath: string) => {
      if (!sessionId || !artifactsData.isProjectSession) return;
      setLoadingDirs((prev) => ({ ...prev, [relPath]: true }));
      const { entries } = await fetchWorkspaceTree(sessionId, relPath);
      setTreeByDir((prev) => ({ ...prev, [relPath]: entries }));
      setLoadingDirs((prev) => ({ ...prev, [relPath]: false }));
    },
    [sessionId, artifactsData.isProjectSession],
  );

  // Restore expanded folder state per workspace and lazy-load open directories
  useEffect(() => {
    setTreeByDir({});
    let restored: Record<string, boolean> = {};
    if (storageKey && typeof window !== 'undefined') {
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) restored = JSON.parse(raw);
      } catch {}
    }
    setExpandedDirs(restored);
    if (sessionId && artifactsData.isProjectSession) {
      void loadDir('');
      Object.keys(restored)
        .filter((dir) => restored[dir])
        .forEach((dir) => void loadDir(dir));
    }
  }, [sessionId, artifactsData.isProjectSession, artifactsData.projectDirectory, storageKey, loadDir]);

  // Auto-refresh root & open directories whenever session artifacts update (e.g. after agent file writes)
  useEffect(() => {
    if (!sessionId || !artifactsData.isProjectSession) return;
    void loadDir('');
    Object.keys(expandedDirs)
      .filter((dir) => expandedDirs[dir])
      .forEach((dir) => void loadDir(dir));
  }, [artifactsData]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleToggleDir = (relPath: string) => {
    const nextOpen = !expandedDirs[relPath];
    setExpandedDirs((prev) => {
      const next = { ...prev, [relPath]: nextOpen };
      if (storageKey && typeof window !== 'undefined') {
        try {
          localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {}
      }
      return next;
    });
    if (nextOpen && !(relPath in treeByDir)) {
      void loadDir(relPath);
    }
  };

  const normQuery = searchQuery.trim().toLowerCase();
  const rootEntries = treeByDir[''] ?? [];
  const workspaceTitle =
    artifactsData.projectDirectory?.split(/[/\\]/).filter(Boolean).pop() || 'Workspace Files';

  const renderTreeNodes = (relPath: string, depth = 0): React.ReactNode => {
    const entries = treeByDir[relPath] ?? [];
    const filtered = normQuery
      ? entries.filter((e) => e.type === 'directory' || e.name.toLowerCase().includes(normQuery))
      : entries;

    if (loadingDirs[relPath] && entries.length === 0) {
      return (
        <div className="flex items-center gap-1.5 py-1 px-2 text-[11.5px] text-muted-foreground">
          <Loader2 size={12} className="animate-spin" />
          <span>Loading...</span>
        </div>
      );
    }

    if (filtered.length === 0 && depth > 0) {
      return (
        <div className="py-0.5 px-2 text-[11px] text-muted-foreground italic">(empty)</div>
      );
    }

    return filtered.map((entry) => {
      if (entry.type === 'directory') {
        const isOpen = Boolean(expandedDirs[entry.rel_path]);
        return (
          <div key={entry.rel_path}>
            <button
              type="button"
              draggable
              onDragStart={(e) => {
                const payload = JSON.stringify({
                  name: entry.name,
                  path: entry.path,
                  relPath: entry.rel_path,
                  isFolder: true,
                  isImage: false,
                });
                e.dataTransfer.setData('application/x-ledgervouch-item', payload);
                e.dataTransfer.setData('text/plain', entry.rel_path);
              }}
              onClick={() => handleToggleDir(entry.rel_path)}
              title={`${entry.rel_path} (click to expand, drag to chat)`}
              className="w-full h-[28px] flex items-center gap-1.5 px-1.5 rounded-md text-left text-[12.5px] text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100/90 dark:hover:bg-white/[0.06] transition-colors cursor-pointer select-none"
            >
              <ChevronRight
                size={12}
                className={`shrink-0 text-muted-foreground transition-transform duration-150 ${isOpen ? 'rotate-90' : ''}`}
              />
              {isOpen ? (
                <FolderOpen size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
              ) : (
                <Folder size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
              )}
              <span className="truncate">{entry.name}</span>
            </button>
            {isOpen && (
              <div className="ml-3 pl-2 border-l border-zinc-200/80 dark:border-white/[0.07]">
                {renderTreeNodes(entry.rel_path, depth + 1)}
              </div>
            )}
          </div>
        );
      }

      const isImage = /\.(png|jpe?g|svg|webp|gif|bmp)$/i.test(entry.name);
      return (
        <button
          key={entry.rel_path}
          type="button"
          draggable
          onDragStart={(e) => {
            const payload = JSON.stringify({
              name: entry.name,
              path: entry.path,
              relPath: entry.rel_path,
              isFolder: false,
              isImage,
            });
            e.dataTransfer.setData('application/x-ledgervouch-item', payload);
            e.dataTransfer.setData('text/plain', entry.rel_path);
          }}
          onClick={() => openFileTab(entry.name, entry.path, isImage ? 'image' : 'file')}
          title={`${entry.rel_path} (click to view, drag to chat)`}
          className="w-full h-[28px] flex items-center gap-2 pl-5 pr-1.5 rounded-md text-left text-[12.5px] text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100/90 dark:hover:bg-white/[0.06] hover:text-zinc-950 dark:hover:text-white transition-colors cursor-pointer select-none"
        >
          <FileIcon filename={entry.name} size={13.5} className="shrink-0" />
          <span className="truncate">{entry.name}</span>
        </button>
      );
    });
  };

  return (
    <div className="flex-1 py-3 px-3 flex flex-col overflow-y-auto custom-scrollbar bg-[var(--bg-app)]">
      {/* Group 1: Audit Deliverables (Project-common: <workspace>/Audit_Deliverables/) */}
      {artifactsData.isProjectSession && (
        <div className="border-b border-zinc-200/70 dark:border-white/[0.06] pb-3 mb-3">
          <CollapsibleSection
            title="Audit Deliverables"
            count={artifactsData.deliverables.length}
            isOpen={openSections.deliverables ?? true}
            onToggle={() => toggleSection('deliverables')}
          >
            {artifactsData.deliverables.length === 0 ? (
              <div className="text-[12px] text-muted-foreground py-2 px-1 italic">
                No deliverables generated in Audit_Deliverables/ yet.
              </div>
            ) : (
              <div className="flex flex-col items-start gap-1 py-1 px-0.5">
                {artifactsData.deliverables.map((item, idx) => (
                  <FilePill
                    key={item.path || idx}
                    path={item.path}
                    label={item.name}
                    draggable
                    onDragStart={(e) => {
                      const payload = JSON.stringify({
                        name: item.name,
                        path: item.path,
                        relPath: item.path,
                        isFolder: false,
                        isImage: item.type === 'image',
                      });
                      e.dataTransfer.setData('application/x-ledgervouch-item', payload);
                      e.dataTransfer.setData('text/plain', item.path);
                    }}
                    onOpenFile={() => openFileTab(item.name, item.path, item.type === 'image' ? 'image' : 'file')}
                    className="max-w-full"
                  />
                ))}
              </div>
            )}
          </CollapsibleSection>
        </div>
      )}

      {/* Group 2: Working Papers (Session-specific: brain/<sid>/working_papers/) */}
      <div className={artifactsData.isProjectSession ? 'border-b border-zinc-200/70 dark:border-white/[0.06] pb-3 mb-3' : ''}>
        <CollapsibleSection
          title="Working Papers"
          count={artifactsData.workingPapers.length}
          isOpen={openSections.workingPapers ?? true}
          onToggle={() => toggleSection('workingPapers')}
        >
          {artifactsData.workingPapers.length === 0 ? (
            <div className="text-[12px] text-muted-foreground py-2 px-1 italic">
              No working papers generated in working_papers/ yet.
            </div>
          ) : (
            <div className="flex flex-col items-start gap-1 py-1 px-0.5">
              {artifactsData.workingPapers.map((item, idx) => (
                <FilePill
                  key={item.path || idx}
                  path={item.path}
                  label={item.name}
                  draggable
                  onDragStart={(e) => {
                    const payload = JSON.stringify({
                      name: item.name,
                      path: item.path,
                      relPath: item.path,
                      isFolder: false,
                      isImage: item.type === 'image',
                    });
                    e.dataTransfer.setData('application/x-ledgervouch-item', payload);
                    e.dataTransfer.setData('text/plain', item.path);
                  }}
                  onOpenFile={() => openFileTab(item.name, item.path, item.type === 'image' ? 'image' : 'file')}
                  className="max-w-full"
                />
              ))}
            </div>
          )}
        </CollapsibleSection>
      </div>

      {/* Group 3: Workspace Files (Project-common client source tree) */}
      {artifactsData.isProjectSession && (
        <CollapsibleSection
          title={workspaceTitle}
          count={rootEntries.length}
          isOpen={openSections.workspaceFiles ?? true}
          onToggle={() => toggleSection('workspaceFiles')}
        >
          <div className="relative mb-1.5 px-0.5">
            <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter workspace files..."
              className="w-full h-7 pl-7 pr-6 rounded-md text-[12px] bg-zinc-100/70 dark:bg-white/[0.04] border border-zinc-200/80 dark:border-white/[0.08] text-zinc-900 dark:text-zinc-100 placeholder:text-muted-foreground outline-none focus:border-zinc-400 dark:focus:border-white/25"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                aria-label="Clear file filter"
              >
                <X size={12} />
              </button>
            )}
          </div>
          <div className="flex flex-col space-y-0.5">{renderTreeNodes('', 0)}</div>
        </CollapsibleSection>
      )}
    </div>
  );
}

"use client";

import { useState, useRef, useEffect, useCallback } from 'react';
import type { KeyboardEvent, DragEvent, ClipboardEvent } from 'react';
import { BASE_URL } from '@/services/client';
import { useChatAttachments, MAX_CHAT_ATTACHMENTS, type AttachedFile } from '@/features/chat/hooks/useChatAttachments';
import { AttachedFilesList } from './composer/AttachedFilesList';
import { ComposerActions } from './composer/ComposerActions';
import type { PermissionMode } from './composer/PermissionModeSelector';

export type { AttachedFile };

export interface ChatComposerProps {
  sessionId?: string | null;
  inputPrompt?: string;
  setInputPrompt?: (val: string) => void;
  onSend: (text: string, stagedSessionId?: string) => Promise<void> | void;
  onStop: () => void;
  isStreaming: boolean;
  disabled?: boolean;
  sessionRepo?: string;
  onInvalidMedia?: (show: boolean, reason?: string) => void;
  initialAttachedFiles?: AttachedFile[];
  permissionMode?: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode) => void;
}

// DeepSeek Harness relative path normalizer - posix slashes + workspace relativization
export function relativizePath(fullPath: string, workspaceRoot?: string): string {
  const normPath = fullPath.replace(/\\/g, '/');
  if (!workspaceRoot || workspaceRoot === 'No Repo') return normPath;
  const normRoot = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normPath.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) {
    return normPath.slice(normRoot.length + 1);
  }
  return normPath;
}

export default function ChatComposer({
  sessionId,
  inputPrompt = '',
  setInputPrompt,
  onSend,
  onStop,
  isStreaming,
  disabled = false,
  sessionRepo,
  onInvalidMedia,
  initialAttachedFiles,
  permissionMode,
  onPermissionModeChange,
}: ChatComposerProps) {
  const [localPrompt, setLocalPrompt] = useState<string>(inputPrompt);
  const editorRef = useRef<HTMLDivElement>(null);
  const lastSyncedTextRef = useRef<string>(inputPrompt);
  const isSubmittingRef = useRef<boolean>(false);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);

  const {
    attachedFiles,
    isUploading,
    uploadError,
    setUploadError,
    setAttachedFiles,
    stagedSessionId,
    fileInputRef,
    handleFileChange,
    handlePaste,
    handleUploadFiles,
    removeAttachedFile,
    clearAttachments,
  } = useChatAttachments(sessionId, {
    onInvalidMedia,
    initialFiles: initialAttachedFiles,
  });

  // Serialize inline pills + plain text from the contentEditable composer
  const readComposer = useCallback((): {
    text: string;
    inlineRefs: Array<{ name: string; path: string; isFolder: boolean }>;
  } => {
    const el = editorRef.current;
    if (!el) return { text: '', inlineRefs: [] };
    const inlineRefs: Array<{ name: string; path: string; isFolder: boolean }> = [];

    const walk = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        return (node.textContent || '').replace(/\u00A0/g, ' ');
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      const elem = node as HTMLElement;
      if (elem.dataset.lvPill === '1') {
        const name = elem.dataset.name || 'file';
        const rawRef = elem.dataset.relPath || elem.dataset.path || name;
        const isFolder = elem.dataset.isFolder === 'true';
        const cleanRef = rawRef.replace(/\/+$/, '');
        const target = isFolder ? `${cleanRef}/` : cleanRef;
        inlineRefs.push({ name, path: cleanRef, isFolder });
        const safeHref = /[\s()]/.test(target) ? `<${target}>` : target;
        return `[${name}](${safeHref})`;
      }
      if (elem.tagName === 'BR') return '\n';
      let out = '';
      elem.childNodes.forEach((child) => {
        out += walk(child);
      });
      if ((elem.tagName === 'DIV' || elem.tagName === 'P') && elem.previousSibling) {
        return `\n${out}`;
      }
      return out;
    };

    let text = '';
    el.childNodes.forEach((child) => {
      text += walk(child);
    });
    return { text: text.replace(/\n+$/, ''), inlineRefs };
  }, []);

  const syncFromEditor = useCallback(() => {
    const { text } = readComposer();
    lastSyncedTextRef.current = text;
    setLocalPrompt(text);
    setInputPrompt?.(text);
  }, [readComposer, setInputPrompt]);

  const buildPillElement = useCallback(
    (item: { name: string; path: string; relPath?: string; isFolder?: boolean }) => {
      const refPath = relativizePath(item.relPath || item.path, sessionRepo).replace(/\/+$/, '');
      const isFolder = Boolean(item.isFolder);

      const pill = document.createElement('span');
      pill.contentEditable = 'false';
      pill.dataset.lvPill = '1';
      pill.dataset.name = item.name;
      pill.dataset.path = item.path;
      pill.dataset.relPath = refPath;
      pill.dataset.isFolder = String(isFolder);
      pill.title = refPath;
      pill.className =
        'inline-flex items-center gap-1 h-[22px] px-1.5 mx-0.5 rounded-[5px] align-middle select-none text-[12px] font-medium bg-zinc-100 dark:bg-white/[0.08] border border-zinc-200/90 dark:border-white/[0.12] text-zinc-800 dark:text-zinc-100';

      const ext = item.name.split('.').pop()?.toLowerCase() || '';
      const iconColor = isFolder
        ? 'text-amber-600 dark:text-amber-400'
        : ext === 'xlsx' || ext === 'xls' || ext === 'csv'
          ? 'text-emerald-600 dark:text-emerald-400'
          : ext === 'pdf'
            ? 'text-rose-600 dark:text-rose-400'
            : 'text-sky-600 dark:text-sky-400';

      const iconWrap = document.createElement('span');
      iconWrap.className = `inline-flex items-center shrink-0 ${iconColor}`;
      iconWrap.innerHTML = isFolder
        ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>'
        : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';

      const labelSpan = document.createElement('span');
      labelSpan.className = 'truncate max-w-[180px] leading-none';
      labelSpan.textContent = item.name;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className =
        'ml-0.5 text-zinc-400 hover:text-zinc-900 dark:hover:text-white leading-none cursor-pointer px-0.5';
      removeBtn.setAttribute('aria-label', `Remove ${item.name}`);
      removeBtn.textContent = '×';
      removeBtn.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        pill.remove();
        syncFromEditor();
      };

      pill.appendChild(iconWrap);
      pill.appendChild(labelSpan);
      pill.appendChild(removeBtn);
      return pill;
    },
    [sessionRepo, syncFromEditor]
  );

  // Sync only when parent changes inputPrompt externally (e.g. Undo or session switch)
  useEffect(() => {
    if (inputPrompt === lastSyncedTextRef.current) return;
    lastSyncedTextRef.current = inputPrompt;
    const el = editorRef.current;
    if (!el) {
      setLocalPrompt(inputPrompt);
      return;
    }
    const cleanedIncoming = (inputPrompt || '').replace(/<attachments>[\s\S]*?<\/attachments>/gi, '').trimEnd();
    el.innerHTML = '';
    if (cleanedIncoming) {
      const linkRegex = /\[([^\]]+)\]\((?:<([^>]+)>|([^)]+))\)/g;
      let lastIdx = 0;
      let m: RegExpExecArray | null;
      while ((m = linkRegex.exec(cleanedIncoming)) !== null) {
        if (m.index > lastIdx) {
          el.appendChild(document.createTextNode(cleanedIncoming.slice(lastIdx, m.index)));
        }
        const name = m[1];
        const rawTarget = m[2] || m[3] || '';
        const isFolder = rawTarget.endsWith('/');
        const cleanPath = rawTarget.replace(/\/+$/, '');
        el.appendChild(buildPillElement({ name, path: cleanPath, relPath: cleanPath, isFolder }));
        lastIdx = m.index + m[0].length;
      }
      if (lastIdx < cleanedIncoming.length) {
        el.appendChild(document.createTextNode(cleanedIncoming.slice(lastIdx)));
      }
    }
    const restored = readComposer().text;
    lastSyncedTextRef.current = restored;
    setLocalPrompt(restored);
  }, [inputPrompt, readComposer, buildPillElement]);

  const insertInlinePill = useCallback(
    (item: { name: string; path: string; relPath?: string; isFolder?: boolean }, clientX?: number, clientY?: number) => {
      const el = editorRef.current;
      if (!el) return;

      const pill = buildPillElement(item);
      const space = document.createTextNode('\u00A0');

      el.focus();
      const sel = window.getSelection();
      let range: Range | null = null;
      if (clientX !== undefined && clientY !== undefined && typeof document.caretRangeFromPoint === 'function') {
        const dropRange = document.caretRangeFromPoint(clientX, clientY);
        if (dropRange && el.contains(dropRange.startContainer)) {
          const startEl =
            dropRange.startContainer.nodeType === Node.ELEMENT_NODE
              ? (dropRange.startContainer as HTMLElement)
              : dropRange.startContainer.parentElement;
          const existingPill = startEl?.closest?.('[data-lv-pill="1"]');
          if (existingPill && el.contains(existingPill)) {
            const afterRange = document.createRange();
            afterRange.setStartAfter(existingPill);
            afterRange.collapse(true);
            range = afterRange;
          } else {
            range = dropRange;
          }
        }
      }
      if (!range && sel && sel.rangeCount > 0) {
        const cur = sel.getRangeAt(0);
        if (el.contains(cur.startContainer)) range = cur;
      }

      if (range) {
        range.deleteContents();
        range.insertNode(space);
        range.insertNode(pill);
        range.setStartAfter(space);
        range.collapse(true);
        sel?.removeAllRanges();
        sel?.addRange(range);
      } else {
        el.appendChild(pill);
        el.appendChild(space);
        if (sel) {
          const endRange = document.createRange();
          endRange.setStartAfter(space);
          endRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(endRange);
        }
      }

      syncFromEditor();
    },
    [buildPillElement]
  );

  const handleSendClick = async () => {
    // Synchronous submission lock to prevent double-Enter race conditions and upload races
    if (isSubmittingRef.current || isUploading) return;
    const { text: rawEditorText, inlineRefs } = readComposer();
    let text = rawEditorText.trim();
    if (!text && attachedFiles.length === 0 && inlineRefs.length === 0) return;

    const savedHtml = editorRef.current?.innerHTML || '';
    const savedPrompt = text;
    const savedAttachments = [...attachedFiles];

    // Format attachments as clean structured XML blocks with normalized POSIX paths (DeepSeek Harness convention)
    const xmlLines: string[] = [];
    for (const f of attachedFiles) {
      const relPath = relativizePath(f.path, sessionRepo);
      const kind = f.previewUrl || /\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(f.name) ? 'image' : 'document';
      xmlLines.push(`  <file path="${relPath}" name="${f.name}" kind="${kind}" size="${f.size || 0}" />`);
    }
    for (const ref of inlineRefs) {
      xmlLines.push(`  <file path="${ref.path}" name="${ref.name}" kind="${ref.isFolder ? 'folder' : 'document'}" inline="true" />`);
    }
    if (xmlLines.length > 0) {
      const attachmentBlock = `<attachments>\n${xmlLines.join('\n')}\n</attachments>`;
      text = text ? `${text}\n\n${attachmentBlock}` : `Please inspect and analyze the attached audit documents:\n${attachmentBlock}`;
      clearAttachments();
    }

    isSubmittingRef.current = true;
    lastSyncedTextRef.current = '';
    if (editorRef.current) editorRef.current.innerHTML = '';
    setLocalPrompt('');
    setInputPrompt?.('');

    try {
      await onSend(text, !sessionId ? stagedSessionId || undefined : undefined);
    } catch (_err) {
      // Acknowledgment-based restore on failure protects user drafts from disappearing
      if (editorRef.current) editorRef.current.innerHTML = savedHtml;
      setLocalPrompt(savedPrompt);
      setInputPrompt?.(savedPrompt);
      setAttachedFiles(savedAttachments);
    } finally {
      isSubmittingRef.current = false;
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Protect IME composition (Japanese, Chinese, Korean Enter-to-convert must NOT submit)
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (isUploading) {
        return;
      }
      handleSendClick();
    }
  };

  const handleEditorPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const hasFiles = e.clipboardData?.files && e.clipboardData.files.length > 0;
    if (hasFiles) {
      handlePaste(e as unknown as ClipboardEvent<HTMLTextAreaElement>);
      return;
    }
    const plain = e.clipboardData?.getData('text/plain');
    if (plain !== undefined) {
      e.preventDefault();
      document.execCommand('insertText', false, plain);
      syncFromEditor();
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = () => {
    setIsDragOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    const rawLv = e.dataTransfer.getData('application/x-ledgervouch-item');
    if (rawLv) {
      try {
        const item = JSON.parse(rawLv) as {
          name: string;
          path: string;
          relPath?: string;
          isFolder?: boolean;
          isImage?: boolean;
        };
        if (item?.isImage && item.path) {
          const previewUrl = `${BASE_URL}/files/content?path=${encodeURIComponent(item.path)}${sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : ''}`;
          setAttachedFiles((prev) => {
            if (prev.length >= MAX_CHAT_ATTACHMENTS || prev.some((p) => p.path === item.path)) return prev;
            return [...prev, { name: item.name, path: item.path, previewUrl }];
          });
          return;
        }
        if (item?.name && (item.relPath || item.path)) {
          insertInlinePill(item, e.clientX, e.clientY);
          return;
        }
      } catch {
        // ignore malformed payload
      }
    }

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleUploadFiles(e.dataTransfer.files);
    }
  };

  return (
    <div 
      onDragOver={disabled ? undefined : handleDragOver}
      onDragLeave={disabled ? undefined : handleDragLeave}
      onDrop={disabled ? undefined : handleDrop}
      className={`w-full bg-white dark:bg-[#18181b] rounded-2xl border ${
        isDragOver ? 'border-emerald-500/60 ring-2 ring-emerald-500/20' : 'border-zinc-200 dark:border-white/[0.08] focus-within:border-zinc-400 dark:focus-within:border-white/[0.2]'
      } ${disabled ? 'opacity-65 select-none' : ''} shadow-lg shadow-black/[0.03] dark:shadow-black/50 p-3 flex flex-col gap-1.5 transition-all relative`}
    >
      <input 
        type="file" 
        ref={fileInputRef} 
        onChange={handleFileChange} 
        accept="image/*,.xlsx,.xls,.csv,.pdf,.txt,.json"
        multiple 
        disabled={disabled || isUploading}
        className="hidden" 
      />

      {/* Screen Reader & Visible Upload Feedback */}
      <div aria-live="polite" className="sr-only">
        {isUploading ? "Uploading files..." : uploadError ? uploadError : ""}
      </div>
      {!onInvalidMedia && uploadError && (
        <div className="flex items-center justify-between text-xs text-rose-500 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 rounded-lg px-2.5 py-1.5 my-1">
          <span className="truncate">{uploadError}</span>
          <button 
            type="button" 
            onClick={() => setUploadError(null)} 
            className="text-rose-400 hover:text-rose-600 dark:hover:text-rose-200 font-bold ml-2 shrink-0 cursor-pointer text-sm leading-none"
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      )}

      {/* Attached Files Chips */}
      <AttachedFilesList attachedFiles={attachedFiles} onRemove={removeAttachedFile} />

      {/* Differentiation Line - Only rendered when files/folders are attached */}
      {attachedFiles.length > 0 && (
        <div className="h-[1px] bg-zinc-200/80 dark:bg-white/[0.08] my-1 mx-0.5 shrink-0" />
      )}

      {/* Main Input Composer (supports inline FilePill tokens + plain text) */}
      <div className="relative w-full">
        {!localPrompt && (
          <div className="pointer-events-none absolute inset-x-1 top-0 text-[13.5px] text-zinc-400 dark:text-zinc-500 leading-relaxed select-none truncate">
            {disabled
              ? "Loading conversation history..."
              : isDragOver
                ? "Drop files, folders, or screenshots..."
                : sessionRepo && sessionRepo !== 'No Repo'
                  ? `Ask or audit in ${sessionRepo}...`
                  : "Ask an audit question or drag workspace files..."}
          </div>
        )}
        <div
          ref={editorRef}
          role="textbox"
          aria-multiline="true"
          aria-label="Audit prompt input"
          contentEditable={!disabled}
          suppressContentEditableWarning
          onInput={syncFromEditor}
          onKeyDown={disabled ? undefined : handleKeyDown}
          onPaste={disabled ? undefined : handleEditorPaste}
          onDrop={disabled ? undefined : handleDrop}
          className={`w-full bg-transparent text-[13.5px] text-zinc-900 dark:text-zinc-100 focus:outline-none min-h-[38px] max-h-[220px] overflow-y-auto custom-scrollbar leading-relaxed px-1 whitespace-pre-wrap break-words ${disabled ? 'cursor-not-allowed' : ''}`}
        />
      </div>

      {/* Bottom Action Bar */}
      <ComposerActions
        isStreaming={isStreaming}
        isUploading={isUploading}
        disabled={disabled}
        localPrompt={localPrompt}
        attachedFilesCount={attachedFiles.length}
        fileInputRef={fileInputRef}
        onSend={handleSendClick}
        onStop={onStop}
        permissionMode={permissionMode}
        onPermissionModeChange={onPermissionModeChange}
      />
    </div>
  );
}

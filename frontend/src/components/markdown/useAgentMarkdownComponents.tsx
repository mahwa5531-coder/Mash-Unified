"use client";

import React, { useMemo, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  FilePill,
  PathPill,
  ExtensionBadge,
  WebLink
} from '@/primitives';
import CalloutBlockquote from '@/components/renderers/CalloutBlockquote';
import TableContainer from '@/components/renderers/TableContainer';
import { normalizePath } from '@/utils/normalizePath';
import { isScratchPath } from '@/features/artifacts/utils/paths';
import { BASE_URL } from '@/services/client';
import type { LightboxImageData } from '@/features/chat/components/messages/ImageLightboxModal';
import {
  extractChildText,
  formatFilePill,
  prunePathPunctuation,
  isFullFilePath,
  isFileExtension,
  isDirectoryPath,
  processTextNodes,
} from '@/features/chat/components/messages/proseHelpers';

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Unified component map for AgentMarkdown — used by BOTH chat mode and
 * artifact mode so file pills, audit badges, tables, and links behave
 * identically everywhere.
 *
 * Fenced code blocks, Mermaid diagrams, and math are owned by Streamdown's
 * plugins and custom renderers in AgentMarkdown.tsx.
 */
export interface UseAgentMarkdownComponentsOptions {
  mode: 'chat' | 'artifact';
  sessionId?: string;
  onOpenFile?: (path: string) => void;
  onImageClick?: (img: LightboxImageData) => void;
}

interface InlineMarkdownImageProps {
  src?: string;
  alt?: string;
  sessionId?: string;
  onOpenFile?: (path: string) => void;
  onImageClick?: (data: LightboxImageData) => void;
  [key: string]: any;
}

function InlineMarkdownImage({
  src,
  alt,
  sessionId,
  onImageClick,
  ...props
}: InlineMarkdownImageProps) {
  const [hasError, setHasError] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);

  let cleanPath = (src || '').trim();
  if (!cleanPath) {
    return null;
  }
  const isRemote = cleanPath.startsWith('http://') || cleanPath.startsWith('https://') || cleanPath.startsWith('data:');

  let resolvedSrc = cleanPath;
  if (cleanPath && !isRemote) {
    cleanPath = normalizePath(cleanPath);
    resolvedSrc = `${BASE_URL}/files/content?path=${encodeURIComponent(cleanPath)}${sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : ''}${retryAttempt > 0 ? `&_retry=${retryAttempt}` : ''}`;
  }

  const caption = alt && alt.trim() ? alt.trim() : null;
  const parts = cleanPath.split(/[/\\]/);
  const filename = parts.pop() || cleanPath || 'Image';

  const handleImageError = () => {
    if (!isRemote && retryAttempt < 3) {
      setTimeout(() => {
        setRetryAttempt((prev) => prev + 1);
      }, (retryAttempt + 1) * 1200);
      return;
    }
    setHasError(true);
  };

  if (hasError) {
    return (
      <span
        className="my-3.5 flex flex-col items-center w-full max-w-xl mx-auto rounded-xl border border-dashed border-zinc-300 dark:border-white/[0.14] bg-zinc-50/70 dark:bg-zinc-900/40 bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] [background-size:16px_16px] dark:bg-[radial-gradient(#27272a_1px,transparent_1px)] overflow-hidden transition-all duration-200 select-none shadow-xs"
      >
        <span className="flex flex-col items-center justify-center p-6 text-center min-h-[190px]">
          {/* Authentic Icon Shield */}
          <span className="w-12 h-12 rounded-xl bg-zinc-200/80 dark:bg-white/[0.08] border border-zinc-300/70 dark:border-white/[0.12] flex items-center justify-center text-zinc-500 dark:text-zinc-400 mb-3 shadow-2xs">
            <ImageOff size={22} strokeWidth={1.8} />
          </span>

          {/* Headline: Caption or Filename */}
          <span className="block text-sm font-semibold text-zinc-800 dark:text-zinc-200 truncate max-w-md">
            {caption || filename}
          </span>

          {/* Dynamic Path Pill */}
          <span className="mt-1.5 inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md font-mono text-[11px] bg-zinc-200/70 dark:bg-white/[0.06] text-zinc-600 dark:text-zinc-400 border border-zinc-300/50 dark:border-white/[0.08] max-w-md truncate">
            {cleanPath}
          </span>

          {/* Dynamic Explanatory Message */}
          <span className="block mt-2 text-xs text-zinc-500 dark:text-zinc-400 max-w-xs leading-relaxed">
            Image file no longer exists at this path. It may have been moved, renamed, or deleted from disk.
          </span>
        </span>
      </span>
    );
  }

  return (
    <span
      onClick={() => {
        onImageClick?.({ src: resolvedSrc || '', alt: caption || '', path: cleanPath });
      }}
      className="group/img my-3 flex flex-col items-center max-w-full cursor-pointer select-none"
      title={caption ? `Click to inspect: ${caption}` : 'Click to inspect image'}
    >
      <img
        src={resolvedSrc}
        alt={caption || 'Chart'}
        onError={handleImageError}
        className="max-w-full w-auto h-auto rounded-lg object-contain max-h-[480px] border border-zinc-200/60 dark:border-white/[0.08] transition-transform duration-200 group-hover/img:scale-[1.01]"
        loading="lazy"
        {...props}
      />
      {caption && (
        <span className="block text-center text-xs text-zinc-500 dark:text-zinc-400 mt-1.5 font-medium truncate px-1 max-w-full">
          {caption}
        </span>
      )}
    </span>
  );
}

export function useAgentMarkdownComponents({
  mode,
  sessionId,
  onOpenFile,
  onImageClick,
}: UseAgentMarkdownComponentsOptions) {
  const isChat = mode === 'chat';

  return useMemo(() => ({
    /**
     * Inline code — detects file paths / extensions / directories and
     * renders them as interactive workspace pills (FilePill feature #1).
     */
    inlineCode({ children, node: _node, ...props }: any) {
      const rawText = String(children ?? '').replace(/\n$/, '');

      if (React.isValidElement(children) && ((children as any).type === FilePill || (children as any).props?.path)) {
        return children;
      }

      const plainText = (extractChildText(children) || rawText).trim();
      const { cleanPath } = prunePathPunctuation(plainText);

      // A backtick token is only converted to an interactive FilePill if it has a concrete path structure
      // (contains a path separator like src/app.py or Audit_Deliverables/test.xlsx, or is a root dotfile like .env).
      // Bare filenames or code identifiers (like main.py or console.log) remain as clean code badges.
      const hasConcretePath = cleanPath.includes('/') || cleanPath.includes('\\') || /^\.env(?:\.[a-zA-Z0-9_-]+)?$/i.test(cleanPath);
      if (isFullFilePath(cleanPath) && hasConcretePath && !isScratchPath(cleanPath)) {
        const { filePath, display } = formatFilePill(cleanPath, cleanPath);
        return <FilePill path={filePath} label={display} onOpenFile={onOpenFile} />;
      }

      if (isFileExtension(plainText)) {
        return <ExtensionBadge extension={plainText} />;
      }

      if (isDirectoryPath(plainText)) {
        return <PathPill path={plainText} />;
      }

      return (
        <code {...props} className="bg-zinc-100 dark:bg-white/[0.06] text-zinc-800 dark:text-zinc-200 border border-zinc-200/80 dark:border-white/[0.08] px-1.5 py-0.5 mx-0.5 rounded-[4px] font-mono text-[11.5px] font-medium break-all select-text align-baseline">
          {children}
        </code>
      );
    },

    /** Audit callout styling for blockquotes (feature #3). */
    blockquote({ children, node: _node, ...props }: any) {
      return <CalloutBlockquote {...props}>{children}</CalloutBlockquote>;
    },

    p({ children, node: _node, ...props }: any) {
      return (
        <p className={isChat
          ? "mb-2.5 text-[14.5px] leading-[1.62] text-zinc-800 dark:text-[#f4f4f6] last:mb-0 [li>&]:my-0 [li>&+p]:mt-1.5 [&+ul]:mt-1.5 [&+ol]:mt-1.5"
          : "mb-2.5 text-[14.5px] leading-[1.62] text-zinc-800 dark:text-[#f4f4f6] last:mb-0 [li>&]:my-0 [li>&+p]:mt-1.5 [&+ul]:mt-1.5 [&+ol]:mt-1.5"
        } {...props}>
          {processTextNodes(children, onOpenFile)}
        </p>
      );
    },

    ul({ children, node: _node, ...props }: any) {
      return (
        <ul className="my-2.5 pl-7 list-disc text-zinc-800 dark:text-[#f4f4f6] marker:text-zinc-400 dark:marker:text-zinc-300 space-y-1.5 [&_ul]:my-1.5 [&_ul]:pl-7 [&_ol]:my-1.5 [&_ol]:pl-7" {...props}>
          {children}
        </ul>
      );
    },

    ol({ children, node: _node, ...props }: any) {
      return (
        <ol className="my-2.5 pl-7 list-decimal text-zinc-800 dark:text-[#f4f4f6] marker:font-mono marker:text-xs marker:text-zinc-400 dark:marker:text-zinc-300 space-y-2 [&_ul]:my-1.5 [&_ul]:pl-7 [&_ol]:my-1.5 [&_ol]:pl-7 [&>li]:font-semibold [&>li]:text-zinc-900 dark:[&>li]:text-white [&>li>p]:font-normal [&>li>p]:text-zinc-800 dark:[&>li>p]:text-[#f4f4f6] [&>li>ul]:font-normal [&>li>ul]:text-zinc-800 dark:[&>li>ul]:text-[#f4f4f6] [&>li>ul>li]:font-normal" {...props}>
          {children}
        </ol>
      );
    },

    hr({ node: _node, ...props }: any) {
      return (
        <hr className="my-3.5 border-t border-zinc-200/60 dark:border-white/[0.08]" {...props} />
      );
    },

    li({ children, node: _node, ...props }: any) {
      return (
        <li className="py-0.5 text-[14.5px] leading-[1.62] text-zinc-800 dark:text-[#f4f4f6]" {...props}>
          {processTextNodes(children, onOpenFile)}
        </li>
      );
    },

    h1({ children, node: _node, id: propId, ...props }: any) {
      const headingId = propId || slugifyHeading(extractChildText(children));
      return (
        <h1 id={headingId || undefined} className={isChat
          ? "mt-6 mb-3 text-[21px] font-semibold text-zinc-900 dark:text-white tracking-tight first:mt-0"
          : "mt-6 mb-3 text-[22px] font-semibold text-zinc-900 dark:text-white tracking-tight first:mt-0"
        } {...props}>
          {processTextNodes(children, onOpenFile)}
        </h1>
      );
    },

    h2({ children, node: _node, id: propId, ...props }: any) {
      const headingId = propId || slugifyHeading(extractChildText(children));
      return (
        <h2 id={headingId || undefined} className={isChat
          ? "mt-5.5 mb-2.5 text-[18px] font-semibold text-zinc-900 dark:text-white tracking-tight first:mt-0"
          : "mt-5.5 mb-2.5 text-[19px] font-semibold text-zinc-900 dark:text-white tracking-tight first:mt-0 border-b border-zinc-200/60 dark:border-white/[0.08] pb-1"
        } {...props}>
          {processTextNodes(children, onOpenFile)}
        </h2>
      );
    },

    h3({ children, node: _node, id: propId, ...props }: any) {
      const headingId = propId || slugifyHeading(extractChildText(children));
      return (
        <h3 id={headingId || undefined} className="mt-4.5 mb-2 text-[16px] font-semibold text-zinc-900 dark:text-white tracking-tight first:mt-0" {...props}>
          {processTextNodes(children, onOpenFile)}
        </h3>
      );
    },

    h4({ children, node: _node, id: propId, ...props }: any) {
      const headingId = propId || slugifyHeading(extractChildText(children));
      return (
        <h4 id={headingId || undefined} className="mt-3.5 mb-1.5 text-[14.5px] font-semibold text-zinc-800 dark:text-zinc-100 tracking-tight first:mt-0" {...props}>
          {processTextNodes(children, onOpenFile)}
        </h4>
      );
    },

    h5({ children, node: _node, id: propId, ...props }: any) {
      const headingId = propId || slugifyHeading(extractChildText(children));
      return (
        <h5 id={headingId || undefined} className="mt-2 mb-0.5 text-[12.5px] font-medium text-zinc-700 dark:text-zinc-400 tracking-tight first:mt-0" {...props}>
          {processTextNodes(children, onOpenFile)}
        </h5>
      );
    },

    h6({ children, node: _node, id: propId, ...props }: any) {
      const headingId = propId || slugifyHeading(extractChildText(children));
      return (
        <h6 id={headingId || undefined} className="mt-1.5 mb-0.5 text-[12px] font-medium text-zinc-600 dark:text-zinc-400 tracking-tight first:mt-0" {...props}>
          {processTextNodes(children, onOpenFile)}
        </h6>
      );
    },

    strong({ children, node: _node, ...props }: any) {
      return <strong className="text-zinc-950 dark:text-[#f8fafc] font-semibold" {...props}>{children}</strong>;
    },

    /** Single-source naked table via MASH Unit 15 TableContainer — zero extra card/frame, zero clutter buttons */
    table({ children, node: _node, className: _cls, ...props }: any) {
      return <TableContainer isChat={isChat} {...props}>{children}</TableContainer>;
    },

    th({ children, node: _node, className, ...props }: any) {
      const alignClass = props.align === 'right' ? 'text-right' : props.align === 'center' ? 'text-center' : 'text-left';
      return (
        <th className={cn("px-3.5 py-2.5 font-semibold text-zinc-900 dark:text-zinc-100 text-[11.5px] uppercase tracking-wider bg-zinc-100/90 dark:bg-[#18181c] border-r border-zinc-300/80 dark:border-zinc-700/80 last:border-r-0", alignClass, className)} {...props}>
          {children}
        </th>
      );
    },

    td({ children, node: _node, className, ...props }: any) {
      const isRight = props.align === 'right';
      const alignClass = isRight ? 'text-right' : props.align === 'center' ? 'text-center' : 'text-left';

      return (
        <td
          className={cn(
            "px-3.5 py-2 text-[13px] border-r border-zinc-200 dark:border-zinc-800/60 last:border-r-0 text-zinc-900 dark:text-zinc-100",
            isRight && "font-mono tabular-nums whitespace-nowrap",
            alignClass,
            className
          )}
          {...props}
        >
          {processTextNodes(children, onOpenFile)}
        </td>
      );
    },
    /** Links: file paths become FilePills, external links use WebLink (feature #1). */
    a({ href, children, node: _node, ...props }: any) {
      if (!href) return <span {...props}>{children}</span>;

      // In-document anchor links: smoothly scroll target heading into view
      if (href.startsWith('#')) {
        const targetId = href.slice(1);
        return (
          <a
            href={href}
            onClick={(e) => {
              e.preventDefault();
              const el = document.getElementById(targetId) || document.getElementById(decodeURIComponent(targetId));
              if (el) {
                el.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }
            }}
            className="text-sky-600 dark:text-sky-400 hover:text-sky-700 dark:hover:text-sky-300 underline underline-offset-2 cursor-pointer font-medium"
            {...props}
          >
            {children}
          </a>
        );
      }

      const isFileUri = href.startsWith('file:///') || href.startsWith('file://');
      const isWinPath = /^[a-zA-Z]:[/\\]/.test(href);
      const isUnixAbsPath = /^\/(?:Users|home|tmp|var|etc)\//.test(href);
      const isExternal = href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:');
      const hasFileExt = /\.(xlsx?|xlsm|xlsb|ods|csv|tsv|parquet|pdf|docx?|pptx?|py|tsx?|jsx?|mjs|json|ya?ml|toml|sql|md|txt|xml|xbrl|png|jpe?g|gif|svg|webp)$/i.test(href.split('#')[0]);
      const isFullFile = !isExternal && (isFileUri || isWinPath || isUnixAbsPath || isFullFilePath(href) || hasFileExt);

      if (isFullFile && !isScratchPath(href)) {
        const rawLabel = extractChildText(children);
        const { filePath, display } = formatFilePill(rawLabel || href, href);
        return <FilePill path={filePath} label={display} onOpenFile={onOpenFile} />;
      }

      if (!isExternal && (isDirectoryPath(href) || (href.endsWith('/') && !isFullFile))) {
        const rawLabel = extractChildText(children);
        const cleanDir = href.replace(/\/+$/, '');
        return <FilePill path={cleanDir} label={rawLabel || cleanDir.split(/[/\\]/).pop() || cleanDir} isFolder={true} isClickable={false} />;
      }

      return (
        <WebLink href={href} {...props}>
          {children}
        </WebLink>
      );
    },

    /** Images: resolve local paths via connector, single-frame lightbox on click, clean ghost on missing */
    img(props: any) {
      return (
        <InlineMarkdownImage
          sessionId={sessionId}
          onImageClick={onImageClick}
          {...props}
        />
      );
    },
  }), [isChat, sessionId, onOpenFile, onImageClick]);
}

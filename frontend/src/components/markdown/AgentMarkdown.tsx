"use client";

import React, { memo } from 'react';
import { Streamdown, defaultRehypePlugins } from 'streamdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@/lib/utils';
import type { LightboxImageData } from '@/features/chat/components/messages/ImageLightboxModal';
import { useAgentMarkdownComponents } from './useAgentMarkdownComponents';
import { escapeCurrencyInMarkdown } from '@/features/chat/components/messages/proseHelpers';
import { STREAMDOWN_PLUGINS } from './streamdownPlugins';

/**
 * AgentMarkdown — unified markdown renderer powered directly by Streamdown.
 * Custom block plugins (CodeBlock, KaTeX, Mermaid, ECharts) live in streamdownPlugins.tsx
 * so this shell stays focused strictly on Markdown parsing and sanitization.
 */

// Remark plugin ensuring code blocks without explicit language get default 'text' lang
const ensureCodeLanguagePlugin = () => (tree: any) => {
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'code' && !node.lang) {
      node.lang = 'text';
    }
    if (Array.isArray(node.children)) {
      node.children.forEach(visit);
    }
  };
  visit(tree);
};

import { safeUrlTransform } from './urlPolicy';
export { safeUrlTransform };

export interface AgentMarkdownProps {
  content: string;
  mode: 'chat' | 'artifact';
  isStreaming?: boolean;
  sessionId?: string;
  onOpenFile?: (path: string) => void;
  onImageClick?: (img: LightboxImageData) => void;
  className?: string;
}

const STREAMDOWN_REMARK_PLUGINS = [remarkGfm, ensureCodeLanguagePlugin];
const STREAMDOWN_CONTROLS = { code: { copy: true } };

const [sanitizeFn, defaultSanitizeSchema] = (Array.isArray(defaultRehypePlugins.sanitize)
  ? defaultRehypePlugins.sanitize
  : [defaultRehypePlugins.sanitize, {}]) as [any, any];

// Desktop Read Model: Omit web-forum protocol restrictions on href/src so local filesystem
// paths (C:\..., D:\..., file:///...) and inline images (data:image/...) are never stripped.
// Real security (blocking javascript:, vbscript:, untrusted data:) is strictly enforced by safeUrlTransform.
const desktopSanitizeProtocols = { ...(defaultSanitizeSchema?.protocols || {}) };
delete desktopSanitizeProtocols.href;
delete desktopSanitizeProtocols.src;

const DESKTOP_REHYPE_PLUGINS = [
  defaultRehypePlugins.raw,
  [
    sanitizeFn,
    {
      ...defaultSanitizeSchema,
      protocols: desktopSanitizeProtocols,
    }
  ]
];

export const AgentMarkdown = memo(function AgentMarkdown({
  content,
  mode,
  isStreaming = false,
  sessionId,
  onOpenFile,
  onImageClick,
  className,
}: AgentMarkdownProps) {
  const components = useAgentMarkdownComponents({ mode, sessionId, onOpenFile, onImageClick });
  const sanitizedContent = React.useMemo(() => {
    if (!content) return '';
    const withEscapedCurrency = escapeCurrencyInMarkdown(content);
    // Pre-normalize backslashes inside markdown link/image destinations to prevent CommonMark escape stripping
    return withEscapedCurrency.replace(/(!?\[.*?\]\()(.*?)(\))/g, (_match, prefix, dest, suffix) => {
      return prefix + dest.replace(/\\/g, '/') + suffix;
    });
  }, [content]);

  if (!content) return null;

  const isChat = mode === 'chat';

  return (
    <div className={cn(
      "font-sans text-zinc-900 dark:text-[#f4f4f6] text-[14.5px] leading-[1.62]",
      isChat
        ? "mt-2"
        : "p-3.5 @md:p-6 leading-[1.65] text-[14.5px] bg-[var(--bg-app)]",
      className
    )}>
      <Streamdown
        mode="streaming"
        plugins={STREAMDOWN_PLUGINS}
        remarkPlugins={STREAMDOWN_REMARK_PLUGINS}
        rehypePlugins={DESKTOP_REHYPE_PLUGINS as any}
        controls={STREAMDOWN_CONTROLS}
        components={components}
        urlTransform={safeUrlTransform}
        caret={isChat && isStreaming ? 'block' : undefined}
        codeBlockMaxHeight={0}
        tableMaxHeight={0}
      >
        {sanitizedContent}
      </Streamdown>
    </div>
  );
});

export default AgentMarkdown;

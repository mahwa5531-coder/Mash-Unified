"use client";

import React from 'react';
import katex from 'katex';
import { createMathPlugin } from '@streamdown/math';
import MermaidRenderer from '@/components/renderers/MermaidRenderer';
import EChartsRenderer from '@/components/renderers/echarts/EChartsRenderer';
import CodeBlock from '@/components/renderers/CodeBlock';

const mathPlugin = createMathPlugin({ singleDollarTextMath: true });

// Fenced ```latex / ```math / ```katex blocks render as display math
const LATEX_LANGUAGES = ['latex', 'math', 'katex'];
const SPECIAL_RENDERER_LANGUAGES = new Set(['mermaid', 'echarts', ...LATEX_LANGUAGES]);

function LatexBlock({ code: source, isIncomplete }: { code: string; isIncomplete?: boolean }) {
  if (isIncomplete) {
    return (
      <div className="my-2.5 p-3 font-mono text-xs text-zinc-500 dark:text-zinc-400 overflow-x-auto select-text whitespace-pre">
        {source}
      </div>
    );
  }
  let html: string | null = null;
  let isError = false;
  try {
    html = katex.renderToString(source, { displayMode: true, throwOnError: false, strict: false });
    if (html && html.includes('katex-error')) {
      isError = true;
    }
  } catch {
    html = null;
  }
  if (!html || isError) {
    return (
      <div className="font-mono text-xs text-rose-400 my-2 select-text p-2 rounded bg-rose-500/10 border border-rose-500/20 whitespace-pre-wrap">
        {source}
      </div>
    );
  }
  return (
    <div
      className="my-2.5 overflow-x-auto select-text custom-scrollbar py-2 text-center"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function MermaidBlock({ code: chart, isIncomplete }: { code: string; isIncomplete?: boolean }) {
  return <MermaidRenderer chart={chart} isStreaming={isIncomplete} />;
}

function EChartsBlock({ code: spec, isIncomplete }: { code: string; isIncomplete?: boolean }) {
  return <EChartsRenderer spec={spec} isStreaming={isIncomplete} variant="inline" />;
}

function StreamdownCodeBlock({
  code,
  language,
  isIncomplete,
}: {
  code: string;
  language: string;
  isIncomplete?: boolean;
}) {
  return <CodeBlock language={language || 'code'} code={code} isStreaming={isIncomplete} />;
}

// Proxy matches all languages except mermaid, echarts, and latex, routing them cleanly to CodeBlock
const allOtherLanguages = new Proxy([] as string[], {
  get(target, prop) {
    if (prop === 'includes') {
      return (lang: string) => {
        if (!lang) return true;
        return !SPECIAL_RENDERER_LANGUAGES.has(String(lang).toLowerCase().trim());
      };
    }
    return Reflect.get(target, prop);
  },
});

// Module-level stable references so Streamdown block memoization never invalidates
export const STREAMDOWN_PLUGINS = {
  math: mathPlugin,
  renderers: [
    { component: LatexBlock, language: LATEX_LANGUAGES },
    { component: MermaidBlock, language: 'mermaid' },
    { component: EChartsBlock, language: 'echarts' },
    { component: StreamdownCodeBlock, language: allOtherLanguages },
  ],
};

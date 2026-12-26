"use client";

import React from 'react';
import { AuditCallout } from '@/primitives/AuditCallout';

// ----------------------------------------------------------------------
// Strip alert/color tags from children nodes and prune empty paragraph artifacts
// ----------------------------------------------------------------------
export function cleanCalloutChildren(node: any, tag: string, title?: string, state = { stripped: false }): any {
  if (!node || state.stripped) return node;
  if (typeof node === 'string') {
    const tagEscaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const titlePattern = title ? `(?:\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})?` : '';
    const reg = new RegExp(`^\\s*\\[!?${tagEscaped}\\]${titlePattern}\\s*`, 'i');
    if (reg.test(node)) {
      state.stripped = true;
      const strippedText = node.replace(reg, '').replace(/^\n+/, '');
      return strippedText;
    }
    return node;
  }
  if (Array.isArray(node)) {
    const cleaned = node.map((child) => cleanCalloutChildren(child, tag, title, state));
    return cleaned.filter((child) => {
      if (child === '' || child === null || child === undefined) return false;
      if (React.isValidElement(child)) {
        const c = (child.props as any)?.children;
        if (c === '' || (Array.isArray(c) && c.length === 0)) return false;
      }
      return true;
    });
  }
  if (React.isValidElement(node) && (node.props as any)?.children) {
    const newChildren = cleanCalloutChildren((node.props as any).children, tag, title, state);
    if (newChildren === '' || (Array.isArray(newChildren) && newChildren.length === 0)) {
      return null;
    }
    return React.cloneElement(node as React.ReactElement<any>, {}, newChildren);
  }
  return node;
}

export function extractText(nodes: any): string {
  if (!nodes) return '';
  if (typeof nodes === 'string') return nodes;
  if (Array.isArray(nodes)) return nodes.map(extractText).join('');
  if (React.isValidElement(nodes)) {
    const tag = typeof nodes.type === 'string' ? nodes.type : '';
    const inner = extractText((nodes.props as any)?.children);
    return tag === 'p' || tag === 'div' || tag === 'li' ? `${inner}\n` : tag === 'br' ? '\n' : inner;
  }
  if (nodes.props && nodes.props.children) return extractText(nodes.props.children);
  return '';
}

function stripTrailingCite(node: any, citeText: string, state = { stripped: false }): any {
  if (!node || state.stripped) return node;
  if (typeof node === 'string') {
    const escaped = citeText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reg = new RegExp(`\\s*(?:—|--)\\s*${escaped}\\s*$`);
    if (reg.test(node)) {
      state.stripped = true;
      return node.replace(reg, '');
    }
    return node;
  }
  if (Array.isArray(node)) {
    const next = [...node];
    for (let i = next.length - 1; i >= 0; i--) {
      next[i] = stripTrailingCite(next[i], citeText, state);
      if (state.stripped) break;
    }
    return next.filter((c) => c !== '' && c !== null && c !== undefined);
  }
  if (React.isValidElement(node) && (node.props as any)?.children) {
    const cleaned = stripTrailingCite((node.props as any).children, citeText, state);
    if (state.stripped && (cleaned === '' || (Array.isArray(cleaned) && cleaned.length === 0))) {
      return null;
    }
    return state.stripped ? React.cloneElement(node as React.ReactElement<any>, {}, cleaned) : node;
  }
  return node;
}

/**
 * CalloutBlockquote
 * 
 * Markdown renderer for blockquotes (> ...).
 * Delegates directly to the canonical AuditCallout primitive from src/primitives.
 */
export function CalloutBlockquote({ children }: { children?: React.ReactNode }) {
  const rawText = extractText(children);

  // 1. Check for standard GitHub alert, statutory tags, or any unlisted [!CUSTOM_TAG] (renders as neutral callout)
  const alertMatch =
    rawText.match(/^\s*\[!?(NOTE|TIP|IMPORTANT|WARNING|CAUTION|INFO|QUESTION|TODO|SUCCESS|ERROR|DANGER|BUG|EXAMPLE|HINT|ABSTRACT|SUMMARY|EXCEPTION|MATERIAL WEAKNESS|FAIL|CONTROL DEFICIENCY|SIGNIFICANT DEFICIENCY|COMPLIANT|PASS|NO EXCEPTION|LOW RISK|HIGH RISK|MEDIUM RISK|CARO 2020|OBSERVATION|DISCLOSURE|RED|GREEN|AMBER|YELLOW|BLUE|NEUTRAL)\](?:\s*([^\n\r]+))?/i) ||
    rawText.match(/^\s*\[!([A-Z0-9][A-Z0-9 _/-]{1,30})\](?:\s*([^\n\r]+))?/i);
  if (alertMatch) {
    const tag = alertMatch[1].toUpperCase();
    const trailingTitle = alertMatch[2]?.trim();
    const cleaned = cleanCalloutChildren(children, alertMatch[1], trailingTitle);
    return (
      <AuditCallout status={tag} title={trailingTitle}>
        {cleaned}
      </AuditCallout>
    );
  }

  // 2. Standard blockquote with optional citation extraction (— Author / Ref)
  let citeText: string | undefined = undefined;
  let bodyChildren = children;
  const citeMatch = rawText.trimEnd().match(/(?:—|--)\s*([A-Za-z0-9\s,.'"-()§/]+)$/);
  if (citeMatch) {
    citeText = citeMatch[1].trim();
    bodyChildren = stripTrailingCite(children, citeText);
  }

  return (
    <blockquote className="my-3.5 pl-4 border-l-2 border-zinc-300 dark:border-zinc-700 text-[14.5px] leading-[1.62] text-zinc-600 dark:text-zinc-300 select-text [&>p:first-child]:mt-0 [&>p:last-child]:mb-0 [&>p]:my-1.5">
      {bodyChildren}
      {citeText && (
        <footer className="mt-1.5 text-[12px] text-zinc-500 dark:text-zinc-400 not-italic">
          — {citeText}
        </footer>
      )}
    </blockquote>
  );
}

export default CalloutBlockquote;

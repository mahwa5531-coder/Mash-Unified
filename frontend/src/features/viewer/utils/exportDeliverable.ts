import { chartSpecRegistry, renderEChartsSpecToPng } from '@/components/renderers/echarts/EChartsRenderer';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function collectDocumentStyles(): string {
  const chunks: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const rules = sheet.cssRules;
      if (rules) {
        chunks.push(Array.from(rules).map((r) => r.cssText).join('\n'));
      }
    } catch {
      // Skip cross-origin sheets inaccessible via CSSOM
    }
  }
  return chunks.join('\n');
}

function toChartSlug(title: string, used: Set<string>): string {
  const base = (title || 'chart').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chart';
  let candidate = `${base}.png`;
  let idx = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${idx++}.png`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Builds self-contained light-paper A4 HTML from the live viewer DOM,
 * replacing ECharts cards with 300-DPI light-theme PNG renders.
 */
export async function buildExportableHtml(viewerRoot: HTMLElement, title: string): Promise<string> {
  const origCards = Array.from(viewerRoot.querySelectorAll('[data-echarts-card="true"]'));
  // Render sequentially so only one offscreen canvas buffer exists in RAM at a time (constant memory for 30+ chart docs)
  const renderedCharts: Array<Awaited<ReturnType<typeof renderEChartsSpecToPng>>> = [];
  for (const card of origCards) {
    const spec = chartSpecRegistry.get(card);
    renderedCharts.push(spec ? await renderEChartsSpecToPng(spec, { width: 720, pixelRatio: 3 }) : null);
  }

  const cloned = viewerRoot.cloneNode(true) as HTMLElement;
  cloned.classList.remove('dark', 'overflow-auto', 'overflow-hidden', 'h-full', 'min-h-full');
  cloned.querySelectorAll('.dark').forEach((el) => el.classList.remove('dark'));
  cloned.querySelectorAll('button').forEach((btn) => {
    if (btn.closest('[data-echarts-card]')) return;
    if (btn.getAttribute('aria-label')?.includes('Copy')) btn.remove();
  });

  const clonedCards = Array.from(cloned.querySelectorAll('[data-echarts-card="true"]'));
  clonedCards.forEach((cardEl, idx) => {
    const chart = renderedCharts[idx];
    if (!chart) return;
    const figure = document.createElement('figure');
    figure.className = 'mash-print-chart';
    const captionHtml = chart.subtitle
      ? `<figcaption><strong>${escapeHtml(chart.title)}</strong> <span>· ${escapeHtml(chart.subtitle)}</span></figcaption>`
      : `<figcaption><strong>${escapeHtml(chart.title)}</strong></figcaption>`;
    figure.innerHTML = `${captionHtml}<img src="${chart.dataUrl}" alt="${escapeHtml(chart.title)}" />`;
    cardEl.replaceWith(figure);
  });

  const baseStyles = collectDocumentStyles();
  const printStyles = `
    @page { size: A4; margin: 14mm; }
    :root {
      color-scheme: light;
      --bg-app: #ffffff;
      --text-primary: #111827;
      --border-subtle: #e4e4e7;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff !important;
      color: #111827 !important;
      height: auto !important;
      overflow: visible !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .mash-print-shell { padding: 4px 0; max-width: 100%; background: #ffffff !important; color: #111827 !important; }
    .mash-print-chart {
      margin: 14px 0;
      border: 1px solid #e4e4e7;
      border-radius: 8px;
      background: #ffffff;
      overflow: hidden;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .mash-print-chart figcaption {
      padding: 7px 12px;
      background: #f8fafc;
      border-bottom: 1px solid #e4e4e7;
      font-size: 12px;
      color: #111827;
    }
    .mash-print-chart figcaption span { color: #64748b; font-weight: 400; margin-left: 4px; }
    .mash-print-chart img { display: block; width: 100%; height: auto; }
    .mash-mermaid, table, blockquote, pre { break-inside: avoid; page-break-inside: avoid; }
  `;

  return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>${baseStyles}\n${printStyles}</style>
</head>
<body>
  <main class="mash-print-shell">${cloned.outerHTML}</main>
</body>
</html>`;
}

export async function exportViewerToPdf({ title, filename }: { title: string; filename: string }): Promise<{ ok: boolean; error?: string }> {
  const viewerRoot = document.querySelector('[data-mash-viewer-root="true"]') as HTMLElement | null;
  if (!viewerRoot) return { ok: false, error: 'Nothing to export in preview' };

  const html = await buildExportableHtml(viewerRoot, title || filename);
  if (window.electronAPI?.exportPdf) {
    return window.electronAPI.exportPdf({ html, defaultFilename: filename });
  }

  // Plain browser fallback: hidden print iframe preserves main dark UI untouched
  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
  iframe.srcdoc = html;
  document.body.appendChild(iframe);
  return new Promise((resolve) => {
    iframe.onload = () => {
      try {
        const win = iframe.contentWindow;
        if (!win) throw new Error('Print window unavailable');
        const cleanup = () => { iframe.remove(); resolve({ ok: true }); };
        win.addEventListener('afterprint', cleanup, { once: true });
        win.focus();
        win.print();
        setTimeout(() => { if (document.body.contains(iframe)) cleanup(); }, 1500);
      } catch (err: any) {
        iframe.remove();
        resolve({ ok: false, error: err?.message || 'Browser print failed' });
      }
    };
  });
}

const ECHARTS_BLOCK_RE = /(^|\r?\n)```echarts[^\n]*\r?\n([\s\S]*?)\r?\n```/gi;

/**
 * Replaces fenced ```echarts specs inside Markdown with clean light-theme PNG images
 * so the exported .md renders identically outside Mash (GitHub, VS Code, Word/Pandoc).
 */
export async function exportPortableMarkdown({
  markdown,
  filename,
}: {
  markdown: string;
  filename: string;
}): Promise<{ ok: boolean; error?: string }> {
  const matches = Array.from(markdown.matchAll(ECHARTS_BLOCK_RE));
  const usedNames = new Set<string>();
  const charts: Array<{ filename: string; base64: string }> = [];
  const isElectron = Boolean(window.electronAPI?.exportPortableMarkdown);

  let outMd = markdown;
  // Render sequentially to bound offscreen canvas peak RAM, then replace in reverse offset order
  const rendered: Array<{ match: RegExpMatchArray; png: Awaited<ReturnType<typeof renderEChartsSpecToPng>> }> = [];
  for (const m of matches) {
    rendered.push({ match: m, png: await renderEChartsSpecToPng(m[2], { width: 720, pixelRatio: 2 }) });
  }

  for (let i = rendered.length - 1; i >= 0; i--) {
    const { match, png } = rendered[i];
    if (!png || match.index === undefined) continue;
    const base64 = png.dataUrl.split(',')[1] || '';
    const alt = png.subtitle ? `${png.title} (${png.subtitle})` : png.title;
    let replacement: string;

    if (isElectron) {
      const slug = toChartSlug(png.title, usedNames);
      charts.unshift({ filename: slug, base64 });
      replacement = `${match[1]}![${alt}](charts/${slug})`;
    } else {
      // Single-file browser download embeds PNG inline so no broken relative files occur
      replacement = `${match[1]}![${alt}](${png.dataUrl})`;
    }

    const start = match.index;
    const end = start + match[0].length;
    outMd = outMd.slice(0, start) + replacement + outMd.slice(end);
  }

  const base = (filename || 'Deliverable').replace(/\.[^.]+$/, '');
  const defaultFilename = `${base}_portable.md`;

  if (window.electronAPI?.exportPortableMarkdown) {
    return window.electronAPI.exportPortableMarkdown({ markdown: outMd, defaultFilename, charts });
  }

  const blob = new Blob([outMd], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = defaultFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { ok: true };
}

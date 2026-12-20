import { escapeHtml, decodeHtmlEntities, createHeadingSlugger } from './html-entities';
import {
  findAllMermaidMatches,
  getCurrentMermaidReadFormats,
  type MermaidFormat,
} from './mermaid-formats';

interface ListItem {
  indent: number;
  content: string;
  type: 'ul' | 'ol' | 'task';
  number?: number;
  checked?: boolean;
  extraContent: string[];
}

function getIndentWidth(whitespace: string): number {
  return Array.from(whitespace).reduce((width, character) => width + (character === '\t' ? 2 : 1), 0);
}

function hasListContinuationIndent(line: string): boolean {
  const leadingWhitespace = line.match(/^\s*/)?.[0] ?? '';
  return getIndentWidth(leadingWhitespace) >= 2;
}

function parseMarkdownListBlock(lines: string[], startIndex: number): { html: string; endIndex: number } {
  const items: ListItem[] = [];
  let idx = startIndex;

  while (idx < lines.length) {
    const line = lines[idx];
    // Task items must be tested before the generic bullet match — they also
    // start with "- ". Accept upper/lower "x" for the checked state.
    const taskMatch = line.match(/^(\s*)- \[([ xX])\] (.*)$/);
    const ulMatch = taskMatch ? null : line.match(/^(\s*)- (.*)$/);
    const olMatch = line.match(/^(\s*)(\d+)\. (.*)$/);

    if (taskMatch) {
      const indent = Math.floor(getIndentWidth(taskMatch[1]) / 2);
      const content = taskMatch[3].trim();
      if (content) {
        items.push({
          indent,
          content,
          type: 'task',
          checked: taskMatch[2].toLowerCase() === 'x',
          extraContent: [],
        });
      }
      idx++;
    } else if (ulMatch) {
      const indent = Math.floor(getIndentWidth(ulMatch[1]) / 2);
      const content = ulMatch[2].trim();
      if (content) {
        items.push({ indent, content, type: 'ul', extraContent: [] });
      }
      idx++;
    } else if (olMatch) {
      const indent = Math.floor(getIndentWidth(olMatch[1]) / 2);
      const content = olMatch[3].trim();
      if (content) {
        items.push({ indent, content, type: 'ol', number: parseInt(olMatch[2]), extraContent: [] });
      }
      idx++;
    } else if (items.length > 0) {
      const trimmed = line.trim();
      if (trimmed === '') {
        // Blank line - look ahead for more list items or indented continuations
        let lookAhead = idx + 1;
        while (lookAhead < lines.length && lines[lookAhead].trim() === '') {
          lookAhead++;
        }
        if (lookAhead < lines.length &&
            (/^\s*- /.test(lines[lookAhead]) || /^\s*\d+\. /.test(lines[lookAhead]) || hasListContinuationIndent(lines[lookAhead]))) {
          idx++;
          continue;
        }
        break;
      } else if (hasListContinuationIndent(line)) {
        // Indented continuation line - belongs to the previous list item
        const lastItem = items[items.length - 1];
        lastItem.extraContent.push(trimmed);
        idx++;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  if (items.length === 0) {
    return { html: '', endIndex: idx };
  }

  const wrapMissingListLevels = (html: string, type: ListItem['type'], count: number): string => {
    let wrapped = html;
    for (let level = 0; level < count; level++) {
      if (type === 'task') {
        wrapped = `<ul data-type="taskList"><li data-type="taskItem" data-checked="false">${wrapped}</li></ul>`;
      } else {
        wrapped = `<${type}><li>${wrapped}</li></${type}>`;
      }
    }
    return wrapped;
  };

  const buildNestedList = (items: ListItem[], startIdx: number, baseIndent: number): { html: string; endIdx: number } => {
    if (startIdx >= items.length) {
      return { html: '', endIdx: startIdx };
    }

    const firstItem = items[startIdx];
    if (firstItem.indent < baseIndent) {
      return { html: '', endIdx: startIdx };
    }

    const listType = firstItem.type;
    let html = listType === 'task' ? '<ul data-type="taskList">' : `<${listType}>`;
    let i = startIdx;

    while (i < items.length) {
      const item = items[i];

      if (item.indent < baseIndent) break;

      if (item.indent === baseIndent) {
        if (item.type !== listType) break;

        if (item.type === 'task') {
          const checked = item.checked ? 'true' : 'false';
          const checkedAttr = item.checked ? ' checked' : '';
          html += `<li data-type="taskItem" data-checked="${checked}"><label><input type="checkbox"${checkedAttr}></label><p>${item.content}</p>`;
        } else {
          html += `<li><p>${item.content}</p>`;
        }

        // Emit continuation content (code blocks, text paragraphs)
        for (const extra of item.extraContent) {
          if (/^__(?:CODE_BLOCK|MERMAID_BLOCK)_\d+__$/.test(extra)) {
            html += extra;
          } else {
            html += `<p>${extra}</p>`;
          }
        }

        i++;

        if (i < items.length && items[i].indent > baseIndent) {
          const nestedIndent = items[i].indent;
          const nested = buildNestedList(items, i, nestedIndent);
          html += wrapMissingListLevels(nested.html, items[i].type, nestedIndent - baseIndent - 1);
          i = nested.endIdx;
        }

        html += '</li>';
      } else if (item.indent > baseIndent) {
        const nested = buildNestedList(items, i, item.indent);
        html += nested.html;
        i = nested.endIdx;
      }
    }

    html += listType === 'task' ? '</ul>' : `</${listType}>`;
    return { html, endIdx: i };
  };

  let fullHtml = '';
  let processedIdx = 0;
  while (processedIdx < items.length) {
    const result = buildNestedList(items, processedIdx, items[processedIdx].indent);
    fullHtml += result.html;
    processedIdx = result.endIdx;
  }

  return { html: fullHtml, endIndex: idx };
}

export function parseMarkdownLists(text: string): string {
  const lines = text.split('\n');
  const result: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    // Bullets, task items ("- [ ]") and ordered items all start a list block;
    // parseMarkdownListBlock tells them apart per line.
    const isUnorderedList = /^\s*- /.test(line);
    const isOrderedList = /^\s*\d+\. /.test(line);

    if (isUnorderedList || isOrderedList) {
      const { html: listHtml, endIndex } = parseMarkdownListBlock(lines, i);
      result.push(listHtml);
      i = endIndex;
    } else {
      result.push(line);
      i++;
    }
  }

  return result.join('\n');
}

export function convertMarkdownTables(html: string): string {
  return html.replace(/^\|(.+)\|\n\|([\s\-:|]+)\|\n((?:\|.+\|\n?)*)/gim, (match) => {
    const lines = match.trim().split('\n');
    if (lines.length < 2) return match;

    let result = '<table class="editor-table">';

    const headerCells = lines[0].split('|').slice(1, -1);
    result += '<thead><tr>';
    headerCells.forEach(cell => {
      result += `<th><p>${cell.trim()}</p></th>`;
    });
    result += '</tr></thead>';

    if (lines.length > 2) {
      result += '<tbody>';
      for (let i = 2; i < lines.length; i++) {
        const cells = lines[i].split('|').slice(1, -1);
        if (cells.length > 0) {
          result += '<tr>';
          cells.forEach(cell => {
            result += `<td><p>${cell.trim()}</p></td>`;
          });
          result += '</tr>';
        }
      }
      result += '</tbody>';
    }

    result += '</table>';
    return result;
  });
}

/**
 * Visible text of a heading, as a reader sees it — the basis for its slug.
 *
 * Two reasons this can't just be the raw ATX line body. The line arrives here
 * already HTML-escaped (`escapeHtml` runs earlier in the pipeline), so "Q&A" is
 * "Q&amp;A" and would slug to `qampa`. And headers are converted *before*
 * inline formatting, so `## [Getting Started](./setup.md) notes` would otherwise
 * slug the URL into the id.
 *
 * Only the inline syntax `convertMarkdownFormatting` actually handles is
 * stripped. Underscores are deliberately left alone: they're legal in slugs
 * (`api_key_rotation`), this converter has never treated `_` as emphasis, and
 * CommonMark forbids intraword `_` emphasis anyway.
 */
export function headingDisplayText(escapedContent: string): string {
  let text = escapedContent.includes('&') ? decodeHtmlEntities(escapedContent) : escapedContent;

  // Code spans are opaque in CommonMark — their contents are literal and must
  // never be reinterpreted as other inline syntax. Mask them before anything
  // else runs, or `` `1 * 2 * 3` `` loses its asterisks to the emphasis rule
  // and `` `[not a link](x)` `` loses its target to the link rule.
  // NUL-delimited: a bare-digit marker would be clobbered on restore by a
  // heading that contains its own numbers, e.g. "Step 1 of 3".
  const codeSpans: string[] = [];
  if (text.includes('`')) {
    text = text.replace(/`([^`]+)`/g, (_, code: string) => `\u0000${codeSpans.push(code) - 1}\u0000`);
  }

  if (text.includes('[')) {
    text = text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')                    // images -> alt text
      // One level of nested brackets is allowed: `[a [b] c](url)` is valid
      // CommonMark, and a `[^\]]+` link text would fail to match it and leak
      // the whole raw link — URL included — into the slug.
      .replace(/\[((?:[^[\]]|\[[^\]]*\])*)\]\([^)]*\)/g, '$1');    // links  -> link text
  }
  if (text.includes('*')) {
    text = text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1');
  }
  if (text.includes('~~')) {
    text = text.replace(/~~([^~]+)~~/g, '$1');
  }

  return (codeSpans.length
    ? text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codeSpans[Number(i)])
    : text
  ).trim();
}

/**
 * One top-to-bottom pass over every heading level. It has to be a single pass:
 * duplicate-id numbering must follow document order, and the previous
 * level-by-level passes (h6 first, h1 last) numbered them in level order, so
 * `# Foo` above `## Foo` got the suffix rather than the heading below it.
 *
 * `slugger` defaults to a fresh instance per call, which is the correct scope —
 * one document conversion.
 */
export function convertMarkdownHeaders(html: string, slugger = createHeadingSlugger(), tagPlaceholder?: RegExp): string {
  return html.replace(/^(#{1,6}) (.*)$/gm, (_, hashes: string, content: string) => {
    const level = hashes.length;
    // `tagPlaceholder` matches the stand-ins for protected inline HTML tags. They
    // are not heading text: `## <a id="x"></a>Title` must slug to "title".
    const id = slugger.slug(headingDisplayText(tagPlaceholder ? content.replace(tagPlaceholder, '') : content));
    return `<h${level} id="${id}">${content}</h${level}>`;
  });
}

export function convertMarkdownFormatting(html: string): string {
  let result = html;
  result = result.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  result = result.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  result = result.replace(/~~([^~]+)~~/g, '<s>$1</s>');
  result = result.replace(/`([^`]+)`/g, '<code>$1</code>');
  return result;
}

export function convertMarkdownLinksAndImages(html: string): string {
  let result = html;
  // A quote in a target must not close the attribute and start a new one (onerror=…).
  const attr = (value: string) => value.replace(/"/g, '&quot;');
  // Images: ![alt](url) or ![alt](url "title") — .+? supports paths with spaces
  result = result.replace(/!\[([^\]]*)\]\((.+?)(?:\s+"([^"]*)")?\s*\)/g, (_match, alt: string, rawSrc: string, title: string) => {
    const src = attr(rawSrc);
    alt = attr(alt);
    const titleAttr = title ? ` title="${attr(title)}"` : '';
    // For local file paths, preserve the original path in data-original-src so it
    // survives blob URL resolution roundtrips (the image-resolver replaces src with
    // a blob URL for display, and data-original-src ensures htmlToMarkdown can
    // recover the real path).
    const isLocalPath = !(/^(https?:|data:|blob:)/i.test(src));
    const originalSrcAttr = isLocalPath ? ` data-original-src="${src}"` : '';
    return `<img class="editor-image" src="${src}" alt="${alt}"${titleAttr}${originalSrcAttr} />`;
  });
  // Runs before paragraphs are split: a stray "[" must not open a link that
  // closes at a "](url)" further down, across blank lines and other blocks.
  result = result.replace(/\[((?:[^[\]\n]|\n(?![ \t]*\n))+)\]\(([^)\n]+)\)/g, (_match, text: string, href: string) => `<a class="editor-link" href="${attr(href)}">${text}</a>`);
  return result;
}

export function extractPageBreaks(md: string): string {
  // Replace raw HTML page break patterns with a div that survives escaping
  return md.replace(/<div\s+style\s*=\s*["'][^"']*page-break-(?:after|before)\s*:\s*always[^"']*["'][^>]*>\s*<\/div>/gi,
    '__PAGE_BREAK__');
}

function buildMermaidPlaceholder(code: string, attrStr: string | undefined, index: number): { placeholder: string; node: string } {
  const placeholder = `__MERMAID_BLOCK_${index}__`;
  const safeCode = code.trim().replace(/<br\s*\/?>/gi, '__BR__');
  const attrs: string[] = [`data-type="mermaid"`, `data-code="${encodeURIComponent(safeCode)}"`];
  if (attrStr) {
    const pairs = attrStr.split(',').map((p) => p.trim()).filter(Boolean);
    for (const pair of pairs) {
      const [k, v] = pair.split('=');
      if (!k || !v) continue;
      if (k === 'userWidth') {
        const n = parseInt(v, 10);
        if (Number.isFinite(n) && n > 0) attrs.push(`data-user-width="${n}"`);
      } else if (k === 'printScale') {
        const n = parseInt(v, 10);
        if (Number.isFinite(n) && n > 0) attrs.push(`data-print-scale="${n}"`);
      } else if (k === 'splitRatio') {
        const n = parseInt(v, 10);
        if (Number.isFinite(n) && n >= 20 && n <= 80) attrs.push(`data-split-ratio="${n}"`);
      }
    }
  }
  return { placeholder, node: `<div ${attrs.join(' ')}></div>` };
}

export interface ExtractedBlocks {
  html: string;
  codeBlocks: string[];
  /** Format ids found in the document, in order of first occurrence. Caller
   *  may persist the first entry to keep round-trip stable. */
  detectedMermaidFormatIds: string[];
}

function fencedCodeRanges(md: string): Array<{ contentStart: number; end: number }> {
  const ranges: Array<{ contentStart: number; end: number }> = [];
  const fences = /^( {0,3})(`{3,}|~{3,})([^\n]*)\n/gm;
  let fence: RegExpExecArray | null;
  while ((fence = fences.exec(md))) {
    const close = new RegExp(`^ {0,3}${fence[2][0]}{${fence[2].length},}[ \\t]*(?=\\n|$)`, 'gm');
    close.lastIndex = fences.lastIndex;
    const end = close.exec(md);
    const blockEnd = end ? end.index + end[0].length : md.length;
    ranges.push({ contentStart: fences.lastIndex, end: blockEnd });
    fences.lastIndex = blockEnd;
  }
  return ranges;
}

export function extractCodeBlocks(
  md: string,
  readFormats: MermaidFormat[] = getCurrentMermaidReadFormats(),
): ExtractedBlocks {
  const codeBlocks: string[] = [];
  const detectedIds: string[] = [];

  // Mermaid blocks first. An optional `<!--mermaid-attrs:...-->` HTML comment
  // immediately preceding the fence is written by `htmlToMarkdown` to persist
  // per-diagram node attributes (user-resized width, print scale) — parse it
  // back into `data-*` attributes so the TipTap node restores its state on
  // reload. Multi-format aware: a single document may mix `\`\`\`mermaid`,
  // `:::mermaid`, `~~~mermaid` and the user's custom pair, so iterate over
  // every enabled format and merge matches by position.
  // A mermaid fence shown as an example inside another code block is code.
  const codeRanges = fencedCodeRanges(md);
  const matches = findAllMermaidMatches(md, readFormats)
    .filter(m => !codeRanges.some(r => m.start >= r.contentStart && m.start < r.end));
  let html = '';
  let cursor = 0;
  for (const m of matches) {
    html += md.slice(cursor, m.start);
    if (!detectedIds.includes(m.formatId)) detectedIds.push(m.formatId);
    const { placeholder, node } = buildMermaidPlaceholder(m.code, m.attrs, codeBlocks.length);
    codeBlocks.push(node);
    html += placeholder;
    cursor = m.end;
  }
  html += md.slice(cursor);

  // Generic fenced code blocks (\`\`\`lang ... \`\`\`). These run after mermaid
  // extraction so a remaining standard fence that happens to also be enabled
  // as a read format never reaches this pass.
  const fences = /^( {0,3})(`{3,}|~{3,})([^\n]*)\n/gm;
  let fencedHtml = '';
  let fenceCursor = 0;
  let fence: RegExpExecArray | null;
  while ((fence = fences.exec(html))) {
    const close = new RegExp(`^ {0,3}${fence[2][0]}{${fence[2].length},}[ \\t]*(?=\\n|$)`, 'gm');
    close.lastIndex = fences.lastIndex;
    const end = close.exec(html);
    const code = html.slice(fences.lastIndex, end?.index ?? html.length);
    const lang = /^[\w-]+/.exec(fence[3].trim())?.[0] ?? 'plaintext';
    const placeholder = `__CODE_BLOCK_${codeBlocks.length}__`;
    const escapedCode = escapeHtml(code);
    codeBlocks.push(`<pre><code class="language-${lang}">${escapedCode}</code></pre>`);
    fencedHtml += html.slice(fenceCursor, fence.index) + fence[1] + placeholder;
    fenceCursor = end ? end.index + end[0].length : html.length;
    fences.lastIndex = fenceCursor;
  }
  html = fencedHtml + html.slice(fenceCursor);

  html = extractIndentedCodeBlocks(html, codeBlocks);

  return { html, codeBlocks, detectedMermaidFormatIds: detectedIds };
}

// Indented code blocks (CommonMark: lines with 4+ spaces / tab). Runs after
// fence extraction so leftover indented fence placeholders are never
// re-captured. A block starts only after a blank line (indented code cannot
// interrupt a paragraph) and never inside a list, where indentation means
// item continuation (issues #33/#95).
const BLOCK_PLACEHOLDER = /^__(?:CODE_BLOCK|MERMAID_BLOCK)_\d+__$/;
const INDENTED_LINE = /^(?: {4}|\t)/;

function isListItemLine(line: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s/.test(line);
}

export function computeListContexts(lines: string[]): boolean[] {
  const contexts = new Array<boolean>(lines.length);
  let inList = false;
  for (let i = 0; i < lines.length; i++) {
    contexts[i] = inList;
    const line = lines[i];
    if (line.trim() === '') continue;
    if (isListItemLine(line)) { inList = true; continue; }
    if (hasListContinuationIndent(line)) continue;
    inList = false;
  }
  return contexts;
}

function extractIndentedCodeBlocks(text: string, codeBlocks: string[]): string {
  const lines = text.split('\n');
  const listContexts = computeListContexts(lines);
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const isCandidate = INDENTED_LINE.test(line)
      && line.trim() !== ''
      && !BLOCK_PLACEHOLDER.test(line.trim());
    const prevBlankOrStart = out.length === 0 || out[out.length - 1].trim() === '';

    if (isCandidate && prevBlankOrStart && !listContexts[i]) {
      let j = i;
      let lastContent = i;
      while (j < lines.length) {
        const l = lines[j];
        if (l.trim() === '') { j++; continue; }
        if (INDENTED_LINE.test(l) && !BLOCK_PLACEHOLDER.test(l.trim())) {
          lastContent = j;
          j++;
          continue;
        }
        break;
      }

      const content = lines
        .slice(i, lastContent + 1)
        .map(l => l.replace(INDENTED_LINE, ''))
        .join('\n');
      const placeholder = `__CODE_BLOCK_${codeBlocks.length}__`;
      codeBlocks.push(`<pre data-indented="true"><code class="language-plaintext">${escapeHtml(content)}</code></pre>`);
      out.push(placeholder);
      i = lastContent + 1;
    } else {
      out.push(line);
      i++;
    }
  }

  return out.join('\n');
}

export function restoreCodeBlocks(html: string, codeBlocks: string[]): string {
  return html.replace(
    /__(?:CODE_BLOCK|MERMAID_BLOCK)_(\d+)__/g,
    (match, index) => codeBlocks[Number(index)] ?? match,
  );
}

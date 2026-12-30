export interface KatexLike {
  renderToString(
    tex: string,
    options?: {
      displayMode?: boolean;
      throwOnError?: boolean;
      strict?: boolean | string;
      trust?: boolean;
    },
  ): string;
}

const SAFE_LANG_RE = /^[a-zA-Z0-9_+-]{1,32}$/;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function resolveKatex(explicit?: KatexLike): KatexLike | undefined {
  if (explicit) return explicit;
  const g = globalThis as { katex?: KatexLike };
  return g.katex && typeof g.katex.renderToString === "function" ? g.katex : undefined;
}

function renderMath(tex: string, displayMode: boolean, katex?: KatexLike): string {
  const trimmed = tex.trim();
  if (!trimmed) return "";
  const engine = resolveKatex(katex);
  if (engine) {
    try {
      const rendered = engine.renderToString(trimmed, {
        displayMode,
        throwOnError: false,
        strict: "ignore",
        trust: false,
      });
      return displayMode
        ? `<div class="math-block">${rendered}</div>`
        : `<span class="math-inline">${rendered}</span>`;
    } catch {
      // Fall through to escaped fallback
    }
  }
  const safe = escapeHtml(trimmed);
  return displayMode
    ? `<div class="math-block math-fallback"><code>${safe}</code></div>`
    : `<span class="math-inline math-fallback"><code>${safe}</code></span>`;
}

function parseTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
  const cells = trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
  return cells.length >= 2 ? cells : null;
}

function isTableSeparator(line: string): boolean {
  const cells = parseTableRow(line);
  return Boolean(cells && cells.every((cell) => /^:?-{2,}:?$/.test(cell)));
}

/**
 * Formats inline content:
 * 1. Protects escaped chars, inline code, and LaTeX math ($...$, \(...\), $$...$$, \[...\])
 *    before markdown & HTML escaping so `*` / `_` inside formulas or code never break.
 * 2. Protects currency amounts like `$100`, `$5 - $10`, `$5-$10` from being parsed as math.
 * 3. Escapes all plain text to prevent XSS.
 */
export function formatInline(raw: string, katex?: KatexLike): string {
  const tokens: string[] = [];
  const hold = (html: string): string => {
    const id = tokens.length;
    tokens.push(html);
    return `\u0000T${id}\u0000`;
  };

  let out = "";
  let i = 0;
  const n = raw.length;

  while (i < n) {
    const ch = raw[i]!;

    // 1. Backslash escapes & \(...\) / \[...\]
    if (ch === "\\" && i + 1 < n) {
      const next = raw[i + 1]!;
      if (next === "(") {
        const end = raw.indexOf("\\)", i + 2);
        if (end !== -1) {
          const expr = raw.slice(i + 2, end);
          if (expr.trim()) {
            out += hold(renderMath(expr, false, katex));
            i = end + 2;
            continue;
          }
        }
      }
      if (next === "[") {
        const end = raw.indexOf("\\]", i + 2);
        if (end !== -1) {
          const expr = raw.slice(i + 2, end);
          if (expr.trim()) {
            out += hold(renderMath(expr, true, katex));
            i = end + 2;
            continue;
          }
        }
      }
      if ("\\*_$[]()~`#<>".includes(next)) {
        out += hold(escapeHtml(next));
        i += 2;
        continue;
      }
    }

    // 2. Inline code (`...`)
    if (ch === "`") {
      let tickCount = 1;
      while (i + tickCount < n && raw[i + tickCount] === "`") tickCount += 1;
      const delim = "`".repeat(tickCount);
      const end = raw.indexOf(delim, i + tickCount);
      if (end !== -1) {
        const code = raw.slice(i + tickCount, end);
        out += hold(`<code>${escapeHtml(code)}</code>`);
        i = end + tickCount;
        continue;
      }
    }

    // 3. Display math $$...$$ inside a line
    if (ch === "$" && raw[i + 1] === "$") {
      const end = raw.indexOf("$$", i + 2);
      if (end !== -1) {
        const expr = raw.slice(i + 2, end);
        if (expr.trim()) {
          out += hold(renderMath(expr, true, katex));
          i = end + 2;
          continue;
        }
      }
    }

    // 4. Inline math $...$ (with currency protection)
    if (ch === "$" && raw[i + 1] !== "$") {
      const prev = i > 0 ? raw[i - 1]! : "";
      const afterOpen = i + 1 < n ? raw[i + 1]! : "";
      // Do not open inline math if preceded by a digit (e.g. 100$) or followed by whitespace
      if (!/\d/.test(prev) && afterOpen && !/\s/.test(afterOpen)) {
        let end = i + 1;
        let found = -1;
        while (end < n) {
          if (raw[end] === "\\" && end + 1 < n) {
            end += 2;
            continue;
          }
          if (raw[end] === "\n") break;
          if (raw[end] === "$") {
            found = end;
            break;
          }
          end += 1;
        }
        if (found > i + 1) {
          const inner = raw.slice(i + 1, found);
          const beforeClose = raw[found - 1]!;
          const afterClose = found + 1 < n ? raw[found + 1]! : "";
          const looksLikeCurrency = /\d/.test(afterClose) || /^\d[\d\s.,]*$/.test(inner);
          if (!/\s/.test(beforeClose) && !looksLikeCurrency) {
            out += hold(renderMath(inner, false, katex));
            i = found + 1;
            continue;
          }
        }
      }
    }

    out += ch;
    i += 1;
  }

  // Escape all remaining plain text (prevents XSS)
  let safe = escapeHtml(out);

  // Inline markdown on escaped text (placeholders contain \u0000 so they are untouched)
  safe = safe.replace(/\*\*([^\n*](?:[^\n]*?[^\n*])?)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/(?<![a-zA-Z0-9])__([^\n_](?:[^\n]*?[^\n_])?)__(?![a-zA-Z0-9])/g, "<strong>$1</strong>");
  safe = safe.replace(/~~([^\n~](?:[^\n]*?[^\n~])?)~~/g, "<del>$1</del>");
  safe = safe.replace(/\*([^\n*](?:[^\n*]*?[^\n*])?)\*/g, "<em>$1</em>");
  safe = safe.replace(/(?<![a-zA-Z0-9])_([^\n_](?:[^\n_]*?[^\n_])?)_(?![a-zA-Z0-9])/g, "<em>$1</em>");

  // Restore protected tokens
  return safe.replace(/\u0000T(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] ?? "");
}

interface ListLevel {
  tag: "ul" | "ol";
  indent: number;
}

function isDisplayDollarBlock(trimmed: string): boolean {
  if (!trimmed.startsWith("$$")) return false;
  const closeIdx = trimmed.indexOf("$$", 2);
  return closeIdx === -1 || (trimmed.length >= 4 && closeIdx === trimmed.length - 2);
}

function isDisplayBracketBlock(trimmed: string): boolean {
  if (!trimmed.startsWith("\\[")) return false;
  const closeIdx = trimmed.indexOf("\\]", 2);
  return closeIdx === -1 || (trimmed.length >= 4 && closeIdx === trimmed.length - 2);
}

export function renderAnswerHtml(raw: string, katex?: KatexLike): string {
  if (!raw) return "";
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];

  let i = 0;
  const n = lines.length;

  const listStack: ListLevel[] = [];
  const openListItem: boolean[] = [];

  const closeListsTo = (targetDepth: number): void => {
    while (listStack.length > targetDepth) {
      if (openListItem.pop()) blocks.push("</li>");
      const popped = listStack.pop()!;
      blocks.push(`</${popped.tag}>`);
    }
  };

  while (i < n) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      closeListsTo(0);
      i += 1;
      continue;
    }

    // 1. Fenced code block (```lang ... ```)
    const fenceMatch = trimmed.match(/^```([^\s`]*)\s*$/);
    if (fenceMatch) {
      closeListsTo(0);
      const langRaw = fenceMatch[1] ?? "";
      const langClass = SAFE_LANG_RE.test(langRaw) ? ` class="language-${langRaw}"` : "";
      const codeLines: string[] = [];
      i += 1;
      while (i < n && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < n) i += 1; // consume closing fence
      blocks.push(`<pre><code${langClass}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // 2. Display math block ($$...$$ or \[...\] occupying the whole line or spanning multiple lines)
    if (isDisplayDollarBlock(trimmed)) {
      closeListsTo(0);
      if (trimmed.length >= 4 && trimmed.endsWith("$$")) {
        const expr = trimmed.slice(2, -2);
        blocks.push(renderMath(expr, true, katex));
        i += 1;
        continue;
      }
      const mathLines: string[] = [];
      const firstRest = trimmed.slice(2);
      if (firstRest) mathLines.push(firstRest);
      i += 1;
      while (i < n) {
        const cur = lines[i]!;
        const curTrim = cur.trim();
        if (curTrim.endsWith("$$")) {
          const before = curTrim.slice(0, -2);
          if (before) mathLines.push(before);
          i += 1;
          break;
        }
        mathLines.push(cur);
        i += 1;
      }
      blocks.push(renderMath(mathLines.join("\n"), true, katex));
      continue;
    }

    if (isDisplayBracketBlock(trimmed)) {
      closeListsTo(0);
      if (trimmed.length >= 4 && trimmed.endsWith("\\]")) {
        const expr = trimmed.slice(2, -2);
        blocks.push(renderMath(expr, true, katex));
        i += 1;
        continue;
      }
      const mathLines: string[] = [];
      const firstRest = trimmed.slice(2);
      if (firstRest) mathLines.push(firstRest);
      i += 1;
      while (i < n) {
        const cur = lines[i]!;
        const curTrim = cur.trim();
        if (curTrim.endsWith("\\]")) {
          const before = curTrim.slice(0, -2);
          if (before) mathLines.push(before);
          i += 1;
          break;
        }
        mathLines.push(cur);
        i += 1;
      }
      blocks.push(renderMath(mathLines.join("\n"), true, katex));
      continue;
    }

    // 3. Markdown table
    const headerCells = parseTableRow(trimmed);
    if (headerCells && i + 1 < n && isTableSeparator(lines[i + 1]!)) {
      closeListsTo(0);
      const headHtml = headerCells.map((cell) => `<th>${formatInline(cell, katex)}</th>`).join("");
      const bodyRows: string[] = [];
      i += 2;
      while (i < n) {
        const rowCells = parseTableRow(lines[i]!);
        if (!rowCells) break;
        bodyRows.push(`<tr>${rowCells.map((cell) => `<td>${formatInline(cell, katex)}</td>`).join("")}</tr>`);
        i += 1;
      }
      blocks.push(`<table><thead><tr>${headHtml}</tr></thead><tbody>${bodyRows.join("")}</tbody></table>`);
      continue;
    }

    // 4. Headings (# .. ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeListsTo(0);
      const tag = headingMatch[1]!.length >= 4 ? "h4" : "h3";
      blocks.push(`<${tag}>${formatInline(headingMatch[2]!, katex)}</${tag}>`);
      i += 1;
      continue;
    }

    // 5. Blockquotes (> ...)
    if (trimmed.startsWith(">")) {
      closeListsTo(0);
      const quoteLines: string[] = [];
      while (i < n && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(`<blockquote>${renderAnswerHtml(quoteLines.join("\n"), katex)}</blockquote>`);
      continue;
    }

    // 6. Horizontal rule (--- / ***)
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      closeListsTo(0);
      blocks.push("<hr>");
      i += 1;
      continue;
    }

    // 7. Lists (unordered & ordered, including nested lists)
    const indent = line.length - line.trimStart().length;
    const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    const olMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (ulMatch || olMatch) {
      const tag: "ul" | "ol" = ulMatch ? "ul" : "ol";
      const content = (ulMatch ? ulMatch[1] : olMatch![1])!;

      // Pop deeper levels
      while (listStack.length > 0 && indent < listStack[listStack.length - 1]!.indent) {
        if (openListItem.pop()) blocks.push("</li>");
        const popped = listStack.pop()!;
        blocks.push(`</${popped.tag}>`);
      }

      const top = listStack[listStack.length - 1];
      if (!top || indent > top.indent) {
        listStack.push({ tag, indent });
        openListItem.push(false);
        blocks.push(`<${tag}>`);
      } else if (top.tag !== tag) {
        if (openListItem.pop()) blocks.push("</li>");
        listStack.pop();
        blocks.push(`</${top.tag}>`);
        listStack.push({ tag, indent });
        openListItem.push(false);
        blocks.push(`<${tag}>`);
      } else if (openListItem[openListItem.length - 1]) {
        blocks.push("</li>");
        openListItem[openListItem.length - 1] = false;
      }

      blocks.push(`<li>${formatInline(content, katex)}`);
      openListItem[openListItem.length - 1] = true;
      i += 1;
      continue;
    }

    // 8. Paragraph (collect consecutive plain lines)
    closeListsTo(0);
    const paraLines: string[] = [formatInline(trimmed, katex)];
    i += 1;
    while (i < n) {
      const nextRaw = lines[i]!;
      const nextTrim = nextRaw.trim();
      if (
        !nextTrim
        || nextTrim.startsWith("```")
        || isDisplayDollarBlock(nextTrim)
        || isDisplayBracketBlock(nextTrim)
        || nextTrim.startsWith(">")
        || /^#{1,4}\s+/.test(nextTrim)
        || /^[-*•]\s+/.test(nextTrim)
        || /^\d+[.)]\s+/.test(nextTrim)
        || /^(?:-{3,}|\*{3,}|_{3,})$/.test(nextTrim)
        || (parseTableRow(nextTrim) !== null && i + 1 < n && isTableSeparator(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(formatInline(nextTrim, katex));
      i += 1;
    }
    blocks.push(`<p>${paraLines.join("<br>")}</p>`);
  }

  closeListsTo(0);
  return blocks.join("");
}

export function renderFormattedAnswer(container: HTMLElement, text: string, katex?: KatexLike): void {
  if (!text) {
    container.replaceChildren();
    return;
  }
  container.innerHTML = renderAnswerHtml(text, katex);
}

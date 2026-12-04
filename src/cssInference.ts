import { braceDelta, stripComments, pruneStack } from "./textScan";
import { AMP_SELECTOR_RE, CLASS_SELECTOR_RE } from "./constants";
import { parseScssVariables, resolveInterpolation, extractClassName } from "./scssVariables";

export function buildOpenSelectorStack(
  lines: string[],
  lineNo: number,
  variables?: Map<string, string>
): Array<{ text: string; depth: number; line: number }> {
  let depth = 0;
  const stack: Array<{ text: string; depth: number; line: number }> = [];

  for (let i = 0; i <= lineNo; i++) {
    const raw = lines[i] ?? "";
    const line = stripComments(raw);
    const depthBefore = depth;

    // Find the opening brace for a block, but skip interpolation braces #{...}
    let braceIdx = -1;
    let searchFrom = 0;
    while (true) {
      const idx = line.indexOf("{", searchFrom);
      if (idx < 0) break;
      
      // Check if this is part of interpolation #{ ... }
      if (idx > 0 && line[idx - 1] === "#") {
        // Find the closing }
        const closeIdx = line.indexOf("}", idx);
        if (closeIdx >= 0) {
          searchFrom = closeIdx + 1;
          continue;
        }
      }
      
      // This is a block opening brace
      braceIdx = idx;
      break;
    }

    if (braceIdx >= 0) {
      let sel = line.slice(0, braceIdx).trim();
      
      // Resolve SCSS interpolation if variables provided
      if (variables && sel.includes("#{")) {
        const resolved = resolveInterpolation(sel, variables);
        if (resolved) {
          sel = resolved;
        }
      }
      
      if (sel.length > 0) {
        stack.push({ text: sel, depth: depthBefore + 1, line: i });
      }
    }

    depth += braceDelta(raw);
    pruneStack(stack, depth);
  }

  return stack;
}

export function inferCssClassNameAtLine(
  lines: string[], 
  lineNo: number,
  variables?: Map<string, string>
): string | null {
  const stack = buildOpenSelectorStack(lines, lineNo, variables);

  // Find the LAST (most recent) class selector in the stack
  // This handles cases where #{$aux} creates a new base selector
  let baseIdx = -1;
  let baseClass: string | null = null;
  for (let i = stack.length - 1; i >= 0; i--) {
    const t = stack[i]?.text ?? "";
    const m = CLASS_SELECTOR_RE.exec(t);
    if (m) {
      baseIdx = i;
      baseClass = m[1];
      break;
    }
  }
  if (!baseClass) return null;

  // Combine base class with all following & segments
  let outName = baseClass;
  for (let i = baseIdx + 1; i < stack.length; i++) {
    const t = stack[i]?.text ?? "";
    const m = AMP_SELECTOR_RE.exec(t);
    if (!m) continue;
    const seg = m[0].slice(1);
    if (!/^[A-Za-z0-9_-]+$/.test(seg)) continue;
    outName += seg;
  }
  return outName;
}

export type CssClassSelector = {
  className: string;
  line: number;
  start: number;
  end: number;
};

const INTERPOLATED_NAME = String.raw`#\{\$[A-Za-z0-9_-]+\}`;
const NAME_PART = "[A-Za-z0-9_-]|" + INTERPOLATED_NAME;
const SELECTOR_TOKEN_RE = new RegExp(
  "(?:[.&](?:" + NAME_PART + ")+|" + INTERPOLATED_NAME + "(?:" + NAME_PART + ")*|&)",
  "g"
);
const SIMPLE_INTERPOLATION_RE = new RegExp("^" + INTERPOLATED_NAME + "$");

// Nested comma lists can multiply parent alternatives on every block. Keep
// written selectors in wide headers, without returning a partial expansion.
const MAX_RESOLVED_SELECTORS_PER_BLOCK = 64;

function skipQuote(source: string, start: number): number {
  const quote = source[start];
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === quote) return i + 1;
  }
  return source.length;
}

function skipBlockComment(source: string, start: number): number {
  const end = source.indexOf("*/", start + 2);
  return end < 0 ? source.length : end + 2;
}

function skipBalanced(source: string, start: number, close: string): number {
  const open = source[start];
  let depth = 1;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") i++;
    else if (ch === "'" || ch === '"') i = skipQuote(source, i) - 1;
    else if (ch === "/" && source[i + 1] === "*") i = skipBlockComment(source, i) - 1;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i + 1;
  }
  return source.length;
}

/**
 * Find class and nesting tokens at their original, half-open UTF-16 ranges.
 * Walk headers in source order so mutations of the open stack after a selector
 * (including another selector on the same line) do not affect its meaning.
 */
export function collectCssClassSelectors(
  lines: string[],
  variables?: Map<string, string>
): CssClassSelector[] {
  const source = lines.join("\n");
  const masked = source.split("");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }

  const frames: string[][] = [];
  const selectors: CssClassSelector[] = [];
  let headerStart = 0;
  let line = 0;

  function add(className: string, offset: number, length: number): void {
    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line++;
    const start = offset - lineStarts[line];
    selectors.push({ className, line, start, end: start + length });
  }

  function readHeader(end: number): string[] {
    let selectorStart = headerStart;
    let header = masked.slice(headerStart, end).join("");
    const parents = frames[frames.length - 1] ?? [];
    if (header.trimStart().startsWith("@")) {
      // A plain explicit @at-root selector becomes the new parent. Keep the
      // original source offset and leave the parenthesized control form alone.
      const atRoot = /^\s*@at-root\s+(?=\.[A-Za-z0-9_-]+\s*$)/.exec(source.slice(headerStart, end));
      if (!atRoot) return parents;
      selectorStart += atRoot[0].length;
      header = header.slice(atRoot[0].length);
    }

    let nextParents: Set<string> | undefined = new Set();
    const pending: Array<{ name: string; offset: number; length: number; generated: boolean }> = [];
    let generatedCount = 0;
    let branchStart = selectorStart;
    for (const branch of header.split(",")) {
      let branchClasses: string[] = [];
      for (const found of branch.matchAll(SELECTOR_TOKEN_RE)) {
        const raw = found[0];
        const expanded = variables && raw.includes("#{") ? resolveInterpolation(raw, variables) : raw;
        if (!expanded) continue;
        const absolute = branchStart + found.index!;
        if (expanded.startsWith("&")) {
          const suffix = expanded.slice(1);
          if (!/^[A-Za-z0-9_-]*$/.test(suffix)) continue;
          if (!suffix) {
            branchClasses = parents;
            continue;
          }
          if (!nextParents) continue;
          if (parents.length > MAX_RESOLVED_SELECTORS_PER_BLOCK - generatedCount) {
            nextParents = undefined;
            continue;
          }
          branchClasses = parents.map(parent => parent + suffix);
          generatedCount += branchClasses.length;
          for (const name of branchClasses) {
            pending.push({ name, offset: absolute, length: raw.length, generated: true });
          }
        } else {
          const name = extractClassName(expanded);
          if (!name) continue;
          pending.push({ name, offset: absolute, length: raw.length, generated: false });
          branchClasses = [name];
        }
      }
      for (const name of branchClasses) {
        if (!nextParents) break;
        if (!nextParents.has(name) && nextParents.size === MAX_RESOLVED_SELECTORS_PER_BLOCK) {
          nextParents = undefined;
          break;
        }
        nextParents.add(name);
      }
      branchStart += branch.length + 1;
    }
    for (const match of pending) {
      if (nextParents || !match.generated) add(match.name, match.offset, match.length);
    }
    return nextParents ? [...nextParents] : [];
  }

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    let skipTo = i;
    if (ch === "#" && source[i + 1] === "{") {
      skipTo = skipBalanced(source, i + 1, "}");
      if (SIMPLE_INTERPOLATION_RE.test(source.slice(i, skipTo))) {
        i = skipTo - 1;
        continue;
      }
    } else if (ch === "/" && source[i + 1] === "/") {
      const newline = source.indexOf("\n", i + 2);
      skipTo = newline < 0 ? source.length : newline;
    } else if (ch === "/" && source[i + 1] === "*") {
      skipTo = skipBlockComment(source, i);
    } else if (ch === "'" || ch === '"') {
      skipTo = skipQuote(source, i);
    } else if (ch === "(" || ch === "[") {
      skipTo = skipBalanced(source, i, ch === "(" ? ")" : "]");
    } else if (ch === "\\") {
      skipTo = Math.min(i + 2, source.length);
    }
    if (skipTo > i) {
      masked.fill(" ", i, skipTo);
      // Preserve a literal Vue deep selector without exposing the argument's
      // punctuation to the surrounding header or block parser.
      if (ch === "(" && i >= headerStart + 5 && masked.slice(i - 5, i).join("") === ":deep") {
        const deep = /^\((\s*)(\.[A-Za-z0-9_-]+)\s*\)$/.exec(source.slice(i, skipTo));
        if (deep) {
          const start = i + 1 + deep[1].length;
          for (let j = 0; j < deep[2].length; j++) masked[start + j] = deep[2][j];
        }
      }
      i = skipTo - 1;
    } else if (ch === "{") {
      frames.push(readHeader(i));
      headerStart = i + 1;
    } else if (ch === "}" || ch === ";") {
      if (ch === "}") frames.pop();
      headerStart = i + 1;
    }
  }
  return selectors;
}

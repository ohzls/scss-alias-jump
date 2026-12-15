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
// Masked scope parentheses are kept distinct from ordinary selector syntax so
// that a functional :global() lasts only for its argument.
const GLOBAL_SCOPE_OPEN = "\x01";
const LOCAL_SCOPE_OPEN = "\x02";
const MODULE_SCOPE_CLOSE = "\x03";
const SELECTOR_FUNCTION_OPEN = "\x04";
const MODULE_SCOPE_FUNCTION = /:(?:global|local|is|where|not|has|matches|nth-child|nth-last-child|slotted|host|host-context)$/i;
const MODULE_SCOPE_FUNCTION_LOOKBACK = ":nth-last-child".length;
const MODULE_SELECTOR_TOKEN_RE = new RegExp(
  String.raw`:(?:global|local)(?=\s|$)|[\x01-\x04]|` + SELECTOR_TOKEN_RE.source,
  "g"
);
const LOCAL_MEMBER_TOKEN_RE = new RegExp(MODULE_SELECTOR_TOKEN_RE.source + "|#[A-Za-z_][A-Za-z0-9_-]*", "g");

// Nested comma lists can multiply parent alternatives on every block. Keep
// written selectors in wide headers, without returning a partial expansion.
const MAX_RESOLVED_SELECTORS_PER_BLOCK = 64;

// Charge for each suffix check so an ambiguous query can't monopolize the
// editor while the surrounding async workspace scan is waiting to cancel.
const MAX_NESTED_MATCH_WORK = 256 * 1024;

type TargetScope = {
  literals: ReadonlySet<string>;
  suffixes: readonly string[];
  parent: TargetScope | undefined;
  minLength: number;
  maxLength: number;
};

type MatchBudget = { remaining: number };

function targetScope(
  parent: TargetScope | undefined, literals: Set<string>, suffixes: Set<string>, limit: number
): TargetScope | undefined {
  const inherited = parent ? [...suffixes].filter(suffix => parent.minLength + suffix.length <= limit) : [];
  if (!literals.size && !inherited.length) return undefined;
  if (!literals.size && inherited.length === 1 && inherited[0] === "") return parent;

  let minLength = Infinity;
  let maxLength = 0;
  for (const name of literals) {
    minLength = Math.min(minLength, name.length);
    maxLength = Math.max(maxLength, name.length);
  }
  if (parent) {
    for (const suffix of inherited) {
      minLength = Math.min(minLength, parent.minLength + suffix.length);
      maxLength = Math.max(maxLength, parent.maxLength + suffix.length);
    }
  }
  return { literals, suffixes: inherited, parent, minLength, maxLength };
}

class TargetSelectorLookup {
  private readonly matches = new WeakMap<TargetScope, Map<number, boolean>>();
  private readThrough = 0;
  exhausted = false;

  constructor(
    readonly target: string,
    private readonly budget: MatchBudget = { remaining: MAX_NESTED_MATCH_WORK }
  ) {}

  advanceSource(offset: number): void {
    // A previous complicated header cannot consume the credit earned by
    // reading later source. Total credit grows only linearly with input size.
    this.budget.remaining = Math.min(MAX_NESTED_MATCH_WORK, Math.max(0, this.budget.remaining) + offset - this.readThrough);
    this.readThrough = offset;
  }

  private known(scope: TargetScope, length: number): boolean | undefined {
    if (length < scope.minLength || length > scope.maxLength) return false;
    if (scope.literals.size && scope.literals.has(this.target.slice(0, length))) return true;
    if (!scope.suffixes.length) return false;
    return this.matches.get(scope)?.get(length);
  }

  private save(scope: TargetScope, length: number, result: boolean): void {
    let lengths = this.matches.get(scope);
    if (!lengths) {
      lengths = new Map();
      this.matches.set(scope, lengths);
    }
    lengths.set(length, result);
  }

  matchesSuffix(parent: TargetScope | undefined, suffix: string): boolean {
    if (!parent || !this.target.endsWith(suffix)) return false;
    const prefixLength = this.target.length - suffix.length;
    const known = this.known(parent, prefixLength);
    if (known !== undefined) return known;

    // Follow authored suffixes backwards. Each state is a source scope and
    // a position in one name, rather than a list of generated selectors.
    const stack = [{ scope: parent, length: prefixLength, next: 0 }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const part = frame.scope.suffixes[frame.next++];
      const outer = frame.scope.parent;
      if (part === undefined || !outer) {
        this.save(frame.scope, frame.length, false);
        stack.pop();
        continue;
      }

      this.budget.remaining -= part.length + 1;
      if (this.budget.remaining < 0) {
        this.exhausted = true;
        return false;
      }

      const length = frame.length - part.length;
      if (length < outer.minLength || length > outer.maxLength || !this.target.startsWith(part, length)) continue;
      const match = this.known(outer, length);
      if (match === true) {
        for (const state of stack) this.save(state.scope, state.length, true);
        return true;
      }
      if (match === undefined) stack.push({ scope: outer, length, next: 0 });
    }
    return false;
  }
}

type SelectorFrame = { names: string[]; target?: TargetScope; globalDescendants?: boolean };
type SelectorCursor = { line: number; character: number };
type NestedToken = { scope: TargetScope; suffix: string };

export type NestedClassMatcher = { suffix: string; matches(name: string): boolean };

function singleNestedClass({ scope, suffix }: NestedToken): string | null {
  const parts = [suffix];
  for (let current: TargetScope | undefined = scope; current; current = current.parent) {
    if (current.literals.size + current.suffixes.length !== 1) return null;
    if (current.literals.size) {
      const [literal] = current.literals;
      return literal + parts.reverse().join("");
    }
    parts.push(current.suffixes[0]);
  }
  return null;
}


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

function skipIndentedComment(source: string, start: number, commentIndent: number, block: boolean): number {
  for (let position = start; position < source.length;) {
    const newline = source.indexOf("\n", position);
    const end = newline < 0 ? source.length : newline;
    const line = source.slice(position, end);
    const indent = line.search(/\S/);
    if (position !== start && indent >= 0 && indent <= commentIndent) return position;
    const close = block ? line.indexOf("*/") : -1;
    if (close >= 0) return position + close + 2;
    position = end + 1;
  }
  return source.length;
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
  variables?: Map<string, string>,
  targetClassName?: string,
  syntax: "scss" | "sass" = "scss",
  globalOnly = false
): CssClassSelector[] {
  return scanCssClassSelectors(lines, variables, targetClassName, undefined, syntax, globalOnly ? "global" : "all").selectors;
}

// CSS Modules export local class and ID names. Keep this scope separate
// from template lookups, where a module exposes only :global selectors.
export function collectScssModuleMembers(lines: string[], variables: Map<string, string>): CssClassSelector[] {
  return scanCssClassSelectors(lines, variables, undefined, undefined, "scss", "local").selectors;
}

export function cssClassSelectorAt(
  lines: string[], variables: Map<string, string>, cursor: SelectorCursor
): { className: string | null; nestedClass?: NestedClassMatcher } {
  const { selectors, nested } = scanCssClassSelectors(lines, variables, undefined, cursor);
  if (!nested) return { className: selectors[0]?.className ?? null };
  const direct = singleNestedClass(nested);
  if (direct !== null) return { className: direct };

  // All names observed during a reverse scan share this budget. The source
  // selector is parsed once, irrespective of the number of usage names.
  const budget = { remaining: MAX_NESTED_MATCH_WORK };
  const cache = new Map<string, boolean>();
  let fallback: Set<string> | undefined;
  return {
    className: null,
    nestedClass: {
      suffix: nested.suffix,
      matches(name) {
        if (!name.endsWith(nested.suffix)) return false;
        const cached = cache.get(name);
        if (cached !== undefined) return cached;
        const lookup = new TargetSelectorLookup(name, budget);
        let result = lookup.matchesSuffix(nested.scope, nested.suffix);
        if (lookup.exhausted) {
          fallback ??= new Set(collectCssClassSelectors(lines, variables)
            .filter(item => item.line === cursor.line && item.start <= cursor.character && cursor.character < item.end)
            .map(item => item.className));
          result ||= fallback.has(name);
        }
        if (cache.size < MAX_RESOLVED_SELECTORS_PER_BLOCK) cache.set(name, result);
        return result;
      },
    },
  };
}

function scanCssClassSelectors(
  lines: string[], variables: Map<string, string> | undefined, targetClassName?: string, cursor?: SelectorCursor,
  syntax: "scss" | "sass" = "scss", scope: "all" | "global" | "local" = "all"
): { selectors: CssClassSelector[]; nested?: NestedToken } {
  const selectorTokens = scope === "local" ? LOCAL_MEMBER_TOKEN_RE :
    scope === "global" ? MODULE_SELECTOR_TOKEN_RE : SELECTOR_TOKEN_RE;
  const source = lines.join("\n");
  const masked = source.split("");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }

  const lookup = targetClassName === undefined ? undefined : new TargetSelectorLookup(targetClassName);
  const cursorOffset = cursor === undefined ? undefined : lineStarts[cursor.line] + cursor.character;
  let nested: NestedToken | undefined;
  const cursorOnToken = (offset: number, length: number) =>
    cursorOffset !== undefined && offset <= cursorOffset && cursorOffset < offset + length;
  const frames: SelectorFrame[] = [];
  const selectors: CssClassSelector[] = [];
  let headerStart = 0;
  let line = 0;
  const indented = syntax === "sass";
  const frameIndents: number[] = [];
  let headerIndent = 0;
  let indentedHeaderEnd = -1;
  let inIndentedHeader = false;
  let indentedLineStart = 0;
  let sourceLine = 0;
  let sourceIndent = lines[0]?.match(/^[ \t]*/)?.[0].length ?? 0;

  function indentationAt(offset: number): number {
    const previousLine = sourceLine;
    while (sourceLine + 1 < lineStarts.length && lineStarts[sourceLine + 1] <= offset) sourceLine++;
    if (previousLine !== sourceLine) sourceIndent = lines[sourceLine].match(/^[ \t]*/)?.[0].length ?? 0;
    return sourceIndent;
  }
  let moduleScopeDepth = 0;

  function add(className: string, offset: number, length: number): void {
    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line++;
    const start = offset - lineStarts[line];
    selectors.push({ className, line, start, end: start + length });
  }

  function readHeader(end: number): SelectorFrame {
    lookup?.advanceSource(end);
    let selectorStart = headerStart;
    let header = masked.slice(headerStart, end).join("");
    const parentFrame: SelectorFrame = frames[frames.length - 1] ?? { names: [] };
    const parents = parentFrame.names;
    let inheritedGlobal = parentFrame.globalDescendants ?? false;
    if (header.trimStart().startsWith("@")) {
      // Explicit selector lists use the same tokens as ordinary headers.
      // The bare and parenthesized forms retain the lexical parent for &.
      const atRoot = /^\s*@at-root(?:\s+|$)/.exec(header);
      if (!atRoot || atRoot[0].length === header.length || source[headerStart + atRoot[0].length] === "(") {
        return parentFrame;
      }
      selectorStart += atRoot[0].length;
      header = header.slice(atRoot[0].length);
      inheritedGlobal = false;
    }

    let nextParents: Set<string> | undefined = new Set();
    const pending: Array<{ name: string; offset: number; length: number; generated: boolean }> = [];
    const targetLiterals = lookup || cursor ? new Set<string>() : undefined;
    const targetSuffixes = lookup || cursor ? new Set<string>() : undefined;
    let generatedCount = 0;
    let globalDescendants = false;
    let branchStart = selectorStart;
    for (const branch of header.split(",")) {
      let branchClasses: string[] = [];
      let targetBranch: { literal: string } | { suffix: string } | undefined;
      let terminalTokenEnd = 0;
      let branchGlobal = inheritedGlobal;
      const functionScopes: boolean[] = [];
      for (const found of branch.matchAll(selectorTokens)) {
        const raw = found[0];
        const scopeIndex = functionScopes.length - 1;
        const functionGlobal = functionScopes[scopeIndex];
        if (raw === ":global" || raw === ":local") {
          if (scopeIndex >= 0) functionScopes[scopeIndex] = raw === ":global";
          else branchGlobal = raw === ":global";
          continue;
        }
        if (raw === GLOBAL_SCOPE_OPEN || raw === LOCAL_SCOPE_OPEN || raw === SELECTOR_FUNCTION_OPEN) {
          functionScopes.push(raw === SELECTOR_FUNCTION_OPEN ? (functionGlobal ?? branchGlobal) : raw === GLOBAL_SCOPE_OPEN);
          continue;
        }
        if (raw === MODULE_SCOPE_CLOSE) {
          functionScopes.pop();
          continue;
        }
        const visible = scope === "all" || (functionGlobal ?? branchGlobal) === (scope === "global");
        const expanded = variables && raw.includes("#{") ? resolveInterpolation(raw, variables) : raw;
        if (!expanded) continue;
        const absolute = branchStart + found.index!;
        if (expanded.startsWith("&")) {
          const suffix = expanded.slice(1);
          if (!/^[A-Za-z0-9_-]*$/.test(suffix)) continue;
          terminalTokenEnd = found.index! + raw.length;
          if (!visible) {
            targetBranch = undefined;
            branchClasses = [];
            continue;
          }
          if (targetSuffixes) {
            targetBranch = { suffix };
            if (suffix && lookup?.matchesSuffix(parentFrame.target, suffix)) {
              add(lookup.target, absolute, raw.length);
            }
            if (suffix && parentFrame.target && cursorOnToken(absolute, raw.length)) {
              nested = { scope: parentFrame.target, suffix };
            }
            continue;
          }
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
          const name = scope === "local" && expanded.startsWith("#") ? expanded.slice(1) : extractClassName(expanded);
          if (!name) continue;
          terminalTokenEnd = found.index! + raw.length;
          if (targetLiterals) {
            targetBranch = visible && (!lookup || lookup.target.startsWith(name)) ? { literal: name } : undefined;
            if (visible && (name === lookup?.target || cursorOnToken(absolute, raw.length))) add(name, absolute, raw.length);
          } else {
            if (visible) pending.push({ name, offset: absolute, length: raw.length, generated: false });
            branchClasses = visible ? [name] : [];
          }
        }
      }
      globalDescendants ||= branchGlobal;
      // &-suffix appends to the last simple selector. A trailing type, ID,
      // attribute or pseudo selector cannot extend an earlier class name.
      if (branch.slice(terminalTokenEnd).trim()) {
        branchStart += branch.length + 1;
        continue;
      }
      if (targetBranch && "literal" in targetBranch) targetLiterals?.add(targetBranch.literal);
      if (targetBranch && "suffix" in targetBranch) targetSuffixes?.add(targetBranch.suffix);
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
    return {
      names: nextParents ? [...nextParents] : [],
      globalDescendants,
      target: targetLiterals && targetSuffixes
        ? targetScope(parentFrame.target, targetLiterals, targetSuffixes, lookup?.target.length ?? Infinity)
        : undefined,
    };
  }

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const comment = ch === "/" && (source[i + 1] === "/" || source[i + 1] === "*");
    if (indented && moduleScopeDepth === 0 && ch === "\n") {
      if (inIndentedHeader) {
        let last = i - 1;
        while (last >= indentedLineStart && /\s/.test(masked[last])) last--;
        if (last >= indentedLineStart && masked[last] !== ",") {
          indentedHeaderEnd = i;
          inIndentedHeader = false;
        }
      }
      indentedLineStart = i + 1;
      continue;
    }
    if (indented && !inIndentedHeader && !comment && /\S/.test(ch)) {
      const indent = indentationAt(i);
      // A statement owns a block only when the next code is deeper. Closing
      // frames at the next statement keeps positions in the authored source.
      if (indentedHeaderEnd >= 0 && indent > headerIndent) {
        frames.push(readHeader(indentedHeaderEnd));
        frameIndents.push(headerIndent);
      }
      while (frameIndents.length && frameIndents[frameIndents.length - 1] >= indent) {
        frameIndents.pop();
        frames.pop();
      }
      headerStart = i;
      headerIndent = indent;
      indentedHeaderEnd = -1;
      inIndentedHeader = true;
    }
    if (moduleScopeDepth && ch === ")") {
      masked[i] = MODULE_SCOPE_CLOSE;
      moduleScopeDepth--;
      continue;
    }
    if (moduleScopeDepth && ",{};".includes(ch)) {
      // A shorthand mode stays in effect across arguments in the same pseudo.
      masked[i] = "\0";
      continue;
    }
    let skipTo = i;
    if (ch === "#" && source[i + 1] === "{") {
      skipTo = skipBalanced(source, i + 1, "}");
      if (SIMPLE_INTERPOLATION_RE.test(source.slice(i, skipTo))) {
        i = skipTo - 1;
        continue;
      }
    } else if (ch === "/" && source[i + 1] === "/") {
      if (indented) {
        const indent = indentationAt(i);
        if (i === lineStarts[sourceLine] + indent) skipTo = skipIndentedComment(source, i, indent, false);
      }
      if (skipTo === i) {
        const newline = source.indexOf("\n", i + 2);
        skipTo = newline < 0 ? source.length : newline;
      }
    } else if (ch === "/" && source[i + 1] === "*") {
      if (indented) {
        const indent = indentationAt(i);
        if (i === lineStarts[sourceLine] + indent) skipTo = skipIndentedComment(source, i, indent, true);
      }
      if (skipTo === i) skipTo = skipBlockComment(source, i);
    } else if (ch === "'" || ch === '"') {
      skipTo = skipQuote(source, i);
    } else if (ch === "(" || ch === "[") {
      if (scope !== "all" && ch === "(") {
        const modifier = MODULE_SCOPE_FUNCTION.exec(
          masked.slice(Math.max(headerStart, i - MODULE_SCOPE_FUNCTION_LOOKBACK), i).join("")
        )?.[0];
        if (modifier) {
          masked[i] = modifier === ":global" ? GLOBAL_SCOPE_OPEN :
            modifier === ":local" ? LOCAL_SCOPE_OPEN : SELECTOR_FUNCTION_OPEN;
          moduleScopeDepth++;
          continue;
        }
      }
      skipTo = skipBalanced(source, i, ch === "(" ? ")" : "]");
    } else if (ch === "\\") {
      skipTo = Math.min(i + 2, source.length);
    }
    if (skipTo > i) {
      masked.fill(" ", i, skipTo);
      // Mask tokens without treating selector syntax as trailing whitespace.
      if (ch !== "/") masked[i] = masked[skipTo - 1] = "\0";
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
    } else if (!indented && ch === "{") {
      frames.push(readHeader(i));
      if (cursorOffset !== undefined && i >= cursorOffset) break;
      headerStart = i + 1;
    } else if (!indented && (ch === "}" || ch === ";")) {
      if (cursorOffset !== undefined && i >= cursorOffset) break;
      if (ch === "}") frames.pop();
      headerStart = i + 1;
    }
  }
  if (lookup?.exhausted) {
    // Keep any definitions that the original bounded enumeration could find.
    const seen = new Set(selectors.map(item => `${item.line}:${item.start}`));
    for (const match of collectCssClassSelectors(lines, variables, undefined, syntax, scope === "global")) {
      const position = `${match.line}:${match.start}`;
      if (match.className !== lookup.target || seen.has(position)) continue;
      seen.add(position);
      selectors.push(match);
    }
    selectors.sort((left, right) => left.line - right.line || left.start - right.start);
  }
  return { selectors, nested };
}

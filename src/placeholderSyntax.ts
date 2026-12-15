import * as path from "path";
import { styleRegions } from "./styleSelectors";

export type StylesheetLanguage = "scss" | "sass" | "css";

export type DirectiveImport =
  | { kind: "use"; importPath: string; namespace: string }
  | { kind: "forward"; importPath: string; asPrefix: string; hide: ReadonlySet<string>; show: ReadonlySet<string> | null }
  | { kind: "import"; importPath: string };

export type PlaceholderDef = {
  name: string;
  line: number;
  ch: number;
  endCh: number;
};

export type InterpolatedPlaceholderDef = {
  prefix: string;
  line: number;
  ch: number;
  endCh: number;
};

export type MixinRelativeDef = {
  suffix: string;
  line: number;
  ch: number;
  endCh: number;
};

export type MixinIncludeSite = {
  namespace: string | null;
  mixinName: string;
  absolutePrefixes: readonly string[];
  mixinRelativePrefixes: readonly string[];
  line: number;
  ch: number;
};

export type MixinDecl = {
  name: string;
  line: number;
  ch: number;
  relativeDefs: MixinRelativeDef[];
  absoluteDefs: PlaceholderDef[];
  relativeInterpolatedDefs: InterpolatedPlaceholderDef[];
  absoluteInterpolatedDefs: InterpolatedPlaceholderDef[];
  includes: MixinIncludeSite[];
};

export type ExtendOccurrence = {
  name: string;
  line: number;
  startCh: number;
  endCh: number;
  containerText: string | null;
  containerLine: number | null;
};

export type ParsedPlaceholderStylesheet = {
  imports: DirectiveImport[];
  directDefs: PlaceholderDef[];
  interpolatedDefs: InterpolatedPlaceholderDef[];
  mixins: Map<string, MixinDecl[]>;
  includes: MixinIncludeSite[];
  extends: ExtendOccurrence[];
};

export type PlaceholderCursorTarget =
  | { kind: "absolute"; names: string[] }
  | { kind: "mixin-relative"; mixinName: string; suffixes: string[] };

const MAX_ACTIVE_PREFIXES = 32;
const TRANSPARENT_AT_RULES = new Set([
  "media",
  "supports",
  "container",
  "layer",
  "document",
  "scope",
  "starting-style",
  "if",
  "else",
  "for",
  "each",
  "while",
  "content",
]);

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts: readonly number[], offset: number): { line: number; ch: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, ch: offset - lineStarts[line] };
}

function isWhitespaceOnlyBeforeOnLine(text: string, lineStart: number, pos: number): boolean {
  for (let i = lineStart; i < pos; i++) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function skipIndentedSassComment(text: string, lineStarts: readonly number[], start: number, block: boolean): number {
  const { line: startLine } = offsetToLineCol(lineStarts, start);
  const lineStart = lineStarts[startLine];
  const indent = start - lineStart;

  let pos = start;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 ? text.length : nl;
    const rawLine = text.slice(pos, end);
    if (pos !== start) {
      const firstNonWs = rawLine.search(/\S/);
      if (firstNonWs >= 0 && firstNonWs <= indent) return pos;
    }
    if (block) {
      const close = rawLine.indexOf("*/");
      if (close >= 0) return pos + close + 2;
    }
    pos = end + 1;
  }
  return text.length;
}

function scanBalancedInterpolationEnd(text: string, startAfterBrace: number): number {
  let depth = 1;
  let k = startAfterBrace;
  while (k < text.length) {
    const c = text[k];
    if (c === "\\") {
      k += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      k = scanQuotedStringEnd(text, k);
      continue;
    }
    if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) return k + 1;
    }
    k++;
  }
  return text.length;
}

function scanQuotedStringEnd(text: string, start: number): number {
  const quote = text[start];
  let j = start + 1;
  while (j < text.length) {
    if (text[j] === "\\") {
      j += 2;
      continue;
    }
    if (text[j] === "#" && text[j + 1] === "{") {
      j = scanBalancedInterpolationEnd(text, j + 2);
      continue;
    }
    if (text[j] === quote) {
      return j + 1;
    }
    j++;
  }
  return text.length;
}

function scanUnquotedUrlBodyEnd(text: string, openParen: number): number | null {
  let k = openParen + 1;
  while (k < text.length && /[ \t\r\n]/.test(text[k])) k++;
  if (k < text.length && (text[k] === "'" || text[k] === '"')) {
    return null;
  }
  let parenDepth = 1;
  while (k < text.length) {
    const c = text[k];
    if (c === "\\") {
      k += 2;
      continue;
    }
    if (c === "(") {
      parenDepth++;
    } else if (c === ")") {
      parenDepth--;
      if (parenDepth === 0) return k;
    } else if (c === "\n") {
      return k;
    }
    k++;
  }
  return text.length;
}

function maskCommentsAndStrings(
  text: string,
  language: StylesheetLanguage,
  lineStarts: readonly number[],
  checkCancel?: () => void
): { noComments: string; codeText: string } {
  const noCommentsChars = text.split("");
  const codeChars = text.split("");
  const indented = language === "sass";
  let lineIdx = 0;

  const maskRange = (chars: string[], from: number, to: number) => {
    for (let k = from; k < to; k++) {
      if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
    }
  };

  for (let i = 0; i < text.length; i++) {
    if ((i & 4095) === 0) checkCancel?.();
    const ch = text[i];
    if (ch === "\n") {
      lineIdx++;
      continue;
    }

    if (
      (ch === "u" || ch === "U") &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(text[i - 1])) &&
      /^url\s*\(/i.test(text.slice(i, i + 16))
    ) {
      const openParen = text.indexOf("(", i);
      const urlBodyEnd = openParen >= 0 ? scanUnquotedUrlBodyEnd(text, openParen) : null;
      if (urlBodyEnd !== null) {
        maskRange(codeChars, openParen + 1, urlBodyEnd);
        while (lineIdx + 1 < lineStarts.length && lineStarts[lineIdx + 1] <= urlBodyEnd) lineIdx++;
        i = Math.max(openParen, urlBodyEnd - 1);
        continue;
      }
    }

    if (ch === "/" && text[i + 1] === "*") {
      let end = text.length;
      if (indented && isWhitespaceOnlyBeforeOnLine(text, lineStarts[lineIdx], i)) {
        end = skipIndentedSassComment(text, lineStarts, i, true);
      } else {
        const close = text.indexOf("*/", i + 2);
        end = close < 0 ? text.length : close + 2;
      }
      maskRange(noCommentsChars, i, end);
      maskRange(codeChars, i, end);
      while (lineIdx + 1 < lineStarts.length && lineStarts[lineIdx + 1] <= end) lineIdx++;
      i = end - 1;
      continue;
    }

    if (language !== "css" && ch === "/" && text[i + 1] === "/") {
      let end = text.length;
      if (indented && isWhitespaceOnlyBeforeOnLine(text, lineStarts[lineIdx], i)) {
        end = skipIndentedSassComment(text, lineStarts, i, false);
      } else {
        const nl = text.indexOf("\n", i + 2);
        end = nl < 0 ? text.length : nl;
      }
      maskRange(noCommentsChars, i, end);
      maskRange(codeChars, i, end);
      while (lineIdx + 1 < lineStarts.length && lineStarts[lineIdx + 1] <= end) lineIdx++;
      i = end - 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const j = scanQuotedStringEnd(text, i);
      maskRange(codeChars, i, j);
      while (lineIdx + 1 < lineStarts.length && lineStarts[lineIdx + 1] <= j) lineIdx++;
      i = j - 1;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 < text.length && text[i + 1] !== "\n") i++;
    }
  }

  return {
    noComments: noCommentsChars.join(""),
    codeText: codeChars.join(""),
  };
}

function defaultUseNamespace(importPath: string): string {
  const cleaned = importPath.trim().replace(/\.(scss|sass|css)$/i, "");
  const base = path.posix.basename(cleaned);
  return base.replace(/^_/, "");
}

function stripWithClause(rest: string): string {
  const m = /\bwith\s*\(/.exec(rest);
  return m ? rest.slice(0, m.index) : rest;
}

function parseIdentifierList(raw: string): Set<string> {
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("$")) continue;
    const m = /^([A-Za-z0-9_-]+)/.exec(trimmed);
    if (m) out.add(m[1]);
  }
  return out;
}

function tryParseDirectiveImport(stmtNoComments: string): DirectiveImport[] {
  const trimmed = stmtNoComments.trim();
  if (!trimmed.startsWith("@") && !trimmed.startsWith("+")) return [];

  const loadCssMatch = /^(?:@include\s+|\+(?=[A-Za-z0-9_-]))(?:[A-Za-z0-9_-]+\s*\.\s*)?load-css\s*\(\s*(['"])([^'"]+)\1/.exec(trimmed);
  if (loadCssMatch) {
    return [{ kind: "import", importPath: loadCssMatch[2] }];
  }

  if (!trimmed.startsWith("@")) return [];

  const useMatch = /^@use\s+(['"])([^'"]+)\1([\s\S]*)$/.exec(trimmed);
  if (useMatch) {
    const importPath = useMatch[2];
    const tail = stripWithClause(useMatch[3]);
    const asMatch = /^\s*as\s+(\*|[A-Za-z0-9_-]+)/.exec(tail);
    const namespace = asMatch ? asMatch[1] : defaultUseNamespace(importPath);
    return [{ kind: "use", importPath, namespace }];
  }

  const fwdMatch = /^@forward\s+(['"])([^'"]+)\1([\s\S]*)$/.exec(trimmed);
  if (fwdMatch) {
    const importPath = fwdMatch[2];
    let tail = stripWithClause(fwdMatch[3]);
    let asPrefix = "";
    const asMatch = /^\s*as\s+([A-Za-z0-9_-]+)\*([\s\S]*)$/.exec(tail);
    if (asMatch) {
      asPrefix = asMatch[1];
      tail = asMatch[2];
    }
    let hide: Set<string> = new Set();
    let show: Set<string> | null = null;
    const hideMatch = /\bhide\b([\s\S]*)$/.exec(tail);
    if (hideMatch) {
      hide = parseIdentifierList(hideMatch[1]);
    } else {
      const showMatch = /\bshow\b([\s\S]*)$/.exec(tail);
      if (showMatch) {
        show = parseIdentifierList(showMatch[1]);
      }
    }
    return [{ kind: "forward", importPath, asPrefix, hide, show }];
  }

  if (/^@import\b/.test(trimmed)) {
    const imports: DirectiveImport[] = [];
    const quoteRe = /(['"])([^'"]+)\1/g;
    let qm: RegExpExecArray | null;
    while ((qm = quoteRe.exec(trimmed))) {
      imports.push({ kind: "import", importPath: qm[2] });
    }
    return imports;
  }

  return [];
}

function splitTopLevelCommas(slice: string): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;

  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      out.push({ text: slice.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  out.push({ text: slice.slice(start), offset: start });
  return out;
}

function trimWithOffsets(raw: string, baseOffset: number): { text: string; start: number; end: number } {
  const leading = /^\s*/.exec(raw)?.[0].length ?? 0;
  const trailing = /\s*$/.exec(raw)?.[0].length ?? 0;
  const start = baseOffset + leading;
  const end = Math.max(start, baseOffset + raw.length - trailing);
  return { text: raw.slice(leading, raw.length - trailing), start, end };
}

function normalizeContainerText(raw: string): string | null {
  const single = raw.replace(/\s+/g, " ").trim();
  return single.length > 0 ? single : null;
}

function pushUniqueBounded(target: string[], value: string): void {
  if (target.length >= MAX_ACTIVE_PREFIXES) return;
  if (!target.includes(value)) target.push(value);
}

type Frame = {
  depth: number;
  indent: number;
  absolutePrefixes: string[];
  mixinRelativePrefixes: string[];
  enclosingMixin: MixinDecl | null;
  containerText: string | null;
  containerLine: number | null;
};

function pickExtendContainer(stack: readonly Frame[]): { containerText: string | null; containerLine: number | null } {
  for (let i = stack.length - 1; i >= 0; i--) {
    const frame = stack[i];
    if (frame.containerText) {
      return { containerText: frame.containerText, containerLine: frame.containerLine };
    }
  }
  return { containerText: null, containerLine: null };
}

function extractExtendOccurrences(
  stmtCode: string,
  stmtOffset: number,
  lineStarts: readonly number[],
  stack: readonly Frame[],
  out: ExtendOccurrence[]
): void {
  const lead = /^\s*@extend\b/.exec(stmtCode);
  if (!lead) return;

  let bodyStart = stmtOffset + lead[0].length;
  let body = stmtCode.slice(lead[0].length);
  const opt = /\s*!optional\s*$/i.exec(body);
  if (opt) body = body.slice(0, opt.index);

  const { containerText, containerLine } = pickExtendContainer(stack);
  for (const part of splitTopLevelCommas(body)) {
    const trimmed = trimWithOffsets(part.text, bodyStart + part.offset);
    if (!/^%[A-Za-z0-9_-]+$/.test(trimmed.text)) continue;
    const name = trimmed.text.slice(1);
    const startPos = offsetToLineCol(lineStarts, trimmed.start);
    out.push({
      name,
      line: startPos.line,
      startCh: startPos.ch,
      endCh: startPos.ch + trimmed.text.length,
      containerText,
      containerLine,
    });
  }
}

function parseIncludeCall(stmtCode: string, stmtOffset: number, lineStarts: readonly number[]): {
  namespace: string | null;
  mixinName: string;
  line: number;
  ch: number;
} | null {
  const m = /^\s*(?:@include\s+|\+(?=[A-Za-z0-9_-]))(?:([A-Za-z0-9_-]+)\s*\.\s*)?([A-Za-z0-9_-]+)(?=\s*(?:\(|$|;|\{|using\b))/.exec(
    stmtCode
  );
  if (!m) return null;
  const leadLen = /^\s*/.exec(stmtCode)?.[0].length ?? 0;
  const pos = offsetToLineCol(lineStarts, stmtOffset + leadLen);
  return {
    namespace: m[1] ?? null,
    mixinName: m[2],
    line: pos.line,
    ch: pos.ch,
  };
}

function parseMixinHeader(headerCode: string, headerOffset: number, lineStarts: readonly number[]): {
  name: string;
  line: number;
  ch: number;
} | null {
  const m = /^\s*(?:@mixin\s+|=\s*)([A-Za-z0-9_-]+)(?=\s*(?:\(|$))/.exec(headerCode);
  if (!m) return null;
  const nameStart = headerOffset + m[0].lastIndexOf(m[1]);
  const pos = offsetToLineCol(lineStarts, nameStart);
  return { name: m[1], line: pos.line, ch: pos.ch };
}

function processBlockHeader(
  headerCode: string,
  headerNoComments: string,
  headerOffset: number,
  depth: number,
  indent: number,
  lineStarts: readonly number[],
  stack: Frame[],
  result: ParsedPlaceholderStylesheet
): Frame {
  const parent = stack[stack.length - 1];
  const parentAbs = parent?.absolutePrefixes ?? [];
  const parentRel = parent?.mixinRelativePrefixes ?? [];
  const parentMixin = parent?.enclosingMixin ?? null;
  const headerTrimmed = headerCode.trimStart();

  // 1) @mixin / =name declaration
  const mixinHeader = parseMixinHeader(headerCode, headerOffset, lineStarts);
  if (mixinHeader) {
    const decl: MixinDecl = {
      name: mixinHeader.name,
      line: mixinHeader.line,
      ch: mixinHeader.ch,
      relativeDefs: [],
      absoluteDefs: [],
      relativeInterpolatedDefs: [],
      absoluteInterpolatedDefs: [],
      includes: [],
    };
    const existing = result.mixins.get(decl.name);
    if (existing) existing.push(decl);
    else result.mixins.set(decl.name, [decl]);

    return {
      depth,
      indent,
      absolutePrefixes: [],
      mixinRelativePrefixes: [""],
      enclosingMixin: decl,
      containerText: null,
      containerLine: null,
    };
  }

  // 2) @include ... { content } block
  const includeCall = parseIncludeCall(headerCode, headerOffset, lineStarts);
  if (includeCall) {
    const site: MixinIncludeSite = {
      namespace: includeCall.namespace,
      mixinName: includeCall.mixinName,
      absolutePrefixes: parentAbs,
      mixinRelativePrefixes: parentRel,
      line: includeCall.line,
      ch: includeCall.ch,
    };
    if (parentMixin) parentMixin.includes.push(site);
    else result.includes.push(site);

    return {
      depth,
      indent,
      absolutePrefixes: parentAbs,
      mixinRelativePrefixes: parentRel,
      enclosingMixin: parentMixin,
      containerText: null,
      containerLine: null,
    };
  }

  // 3) At-rules
  let selectorCode = headerCode;
  let selectorNoComments = headerNoComments;
  let selectorOffset = headerOffset;
  let baseAbs = parentAbs;
  let baseRel = parentRel;

  if (headerTrimmed.startsWith("@")) {
    const atMatch = /^@([A-Za-z0-9_-]+)/.exec(headerTrimmed);
    const atName = atMatch?.[1]?.toLowerCase() ?? "";
    if (TRANSPARENT_AT_RULES.has(atName)) {
      return {
        depth,
        indent,
        absolutePrefixes: parentAbs,
        mixinRelativePrefixes: parentRel,
        enclosingMixin: parentMixin,
        containerText: null,
        containerLine: null,
      };
    }
    if (atName === "at-root") {
      const atRootMatch = /^\s*@at-root(?:\s+|$)/.exec(headerCode);
      if (!atRootMatch || atRootMatch[0].length === headerCode.length || headerCode[atRootMatch[0].length] === "(") {
        return {
          depth,
          indent,
          absolutePrefixes: parentAbs,
          mixinRelativePrefixes: parentRel,
          enclosingMixin: parentMixin,
          containerText: null,
          containerLine: null,
        };
      }
      selectorCode = headerCode.slice(atRootMatch[0].length);
      selectorNoComments = headerNoComments.slice(atRootMatch[0].length);
      selectorOffset = headerOffset + atRootMatch[0].length;
      baseAbs = [];
      baseRel = [];
    } else {
      return {
        depth,
        indent,
        absolutePrefixes: [],
        mixinRelativePrefixes: [],
        enclosingMixin: parentMixin,
        containerText: null,
        containerLine: null,
      };
    }
  }

  // 4) Selector header
  const nextAbs: string[] = [];
  const nextRel: string[] = [];

  for (const part of splitTopLevelCommas(selectorCode)) {
    const trimmed = trimWithOffsets(part.text, selectorOffset + part.offset);
    if (!trimmed.text) continue;

    const combPlaceholder = /^(?:[\s\S]*?[\s>+~])?(%[A-Za-z0-9_-]+)$/.exec(trimmed.text);
    if (combPlaceholder) {
      const tokenText = combPlaceholder[1];
      const name = tokenText.slice(1);
      const tokenOffset = trimmed.start + trimmed.text.length - tokenText.length;
      const pos = offsetToLineCol(lineStarts, tokenOffset);
      const def: PlaceholderDef = { name, line: pos.line, ch: pos.ch, endCh: pos.ch + tokenText.length };
      if (parentMixin) parentMixin.absoluteDefs.push(def);
      else result.directDefs.push(def);
      pushUniqueBounded(nextAbs, name);
      continue;
    }

    const interpPlaceholder = /^%([A-Za-z0-9_-]*)#\{/.exec(trimmed.text);
    if (interpPlaceholder) {
      const pos = offsetToLineCol(lineStarts, trimmed.start);
      const def: InterpolatedPlaceholderDef = {
        prefix: interpPlaceholder[1],
        line: pos.line,
        ch: pos.ch,
        endCh: pos.ch + trimmed.text.length,
      };
      if (parentMixin) parentMixin.absoluteInterpolatedDefs.push(def);
      else result.interpolatedDefs.push(def);
      continue;
    }

    if (trimmed.text === "&") {
      for (const p of baseAbs) pushUniqueBounded(nextAbs, p);
      if (parentMixin) {
        for (const rel of baseRel) pushUniqueBounded(nextRel, rel);
      }
      continue;
    }

    if (/^&[A-Za-z0-9_-]+$/.test(trimmed.text)) {
      const suffix = trimmed.text.slice(1);
      const pos = offsetToLineCol(lineStarts, trimmed.start);
      const endCh = pos.ch + trimmed.text.length;
      for (const p of baseAbs) {
        const fullName = `${p}${suffix}`;
        const def: PlaceholderDef = { name: fullName, line: pos.line, ch: pos.ch, endCh };
        if (parentMixin) parentMixin.absoluteDefs.push(def);
        else result.directDefs.push(def);
        pushUniqueBounded(nextAbs, fullName);
      }
      if (parentMixin) {
        for (const rel of baseRel) {
          const fullSuffix = `${rel}${suffix}`;
          parentMixin.relativeDefs.push({ suffix: fullSuffix, line: pos.line, ch: pos.ch, endCh });
          pushUniqueBounded(nextRel, fullSuffix);
        }
      }
      continue;
    }

    const interpAmp = /^&([A-Za-z0-9_-]*)#\{/.exec(trimmed.text);
    if (interpAmp) {
      const pos = offsetToLineCol(lineStarts, trimmed.start);
      const endCh = pos.ch + trimmed.text.length;
      for (const p of baseAbs) {
        const def: InterpolatedPlaceholderDef = {
          prefix: `${p}${interpAmp[1]}`,
          line: pos.line,
          ch: pos.ch,
          endCh,
        };
        if (parentMixin) parentMixin.absoluteInterpolatedDefs.push(def);
        else result.interpolatedDefs.push(def);
      }
      if (parentMixin) {
        for (const rel of baseRel) {
          parentMixin.relativeInterpolatedDefs.push({
            prefix: `${rel}${interpAmp[1]}`,
            line: pos.line,
            ch: pos.ch,
            endCh,
          });
        }
      }
    }
  }

  const trimmedContainer = trimWithOffsets(selectorNoComments, selectorOffset);
  const containerStartPos = offsetToLineCol(lineStarts, trimmedContainer.start);
  const containerText = normalizeContainerText(trimmedContainer.text);
  return {
    depth,
    indent,
    absolutePrefixes: nextAbs,
    mixinRelativePrefixes: nextRel,
    enclosingMixin: parentMixin,
    containerText,
    containerLine: containerText ? containerStartPos.line : null,
  };
}

function handleStatement(
  stmtCode: string,
  stmtNoComments: string,
  stmtOffset: number,
  lineStarts: readonly number[],
  stack: readonly Frame[],
  result: ParsedPlaceholderStylesheet
): void {
  if (!stmtNoComments.trim()) return;
  const imports = tryParseDirectiveImport(stmtNoComments);
  if (imports.length > 0) {
    result.imports.push(...imports);
    return;
  }

  if (/^\s*@extend\b/.test(stmtCode)) {
    extractExtendOccurrences(stmtCode, stmtOffset, lineStarts, stack, result.extends);
    return;
  }

  const inc = parseIncludeCall(stmtCode, stmtOffset, lineStarts);
  if (inc) {
    const parent = stack[stack.length - 1];
    const site: MixinIncludeSite = {
      namespace: inc.namespace,
      mixinName: inc.mixinName,
      absolutePrefixes: parent?.absolutePrefixes ?? [],
      mixinRelativePrefixes: parent?.mixinRelativePrefixes ?? [],
      line: inc.line,
      ch: inc.ch,
    };
    if (parent?.enclosingMixin) parent.enclosingMixin.includes.push(site);
    else result.includes.push(site);
  }
}

function parseScss(
  noComments: string,
  codeText: string,
  lineStarts: readonly number[],
  result: ParsedPlaceholderStylesheet,
  checkCancel?: () => void
): void {
  const stack: Frame[] = [];
  let depth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let interpBraceDepth = 0;
  let stmtStart = 0;

  for (let i = 0; i < codeText.length; i++) {
    if ((i & 4095) === 0) checkCancel?.();
    const ch = codeText[i];

    if (interpBraceDepth > 0) {
      if (ch === "{") interpBraceDepth++;
      else if (ch === "}") interpBraceDepth--;
      continue;
    }

    if (ch === "#" && codeText[i + 1] === "{") {
      interpBraceDepth = 1;
      i++;
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) bracketDepth--;
      continue;
    }

    if (parenDepth > 0 || bracketDepth > 0) continue;

    if (ch === ";") {
      handleStatement(
        codeText.slice(stmtStart, i),
        noComments.slice(stmtStart, i),
        stmtStart,
        lineStarts,
        stack,
        result
      );
      stmtStart = i + 1;
      continue;
    }

    if (ch === "{") {
      depth++;
      const frame = processBlockHeader(
        codeText.slice(stmtStart, i),
        noComments.slice(stmtStart, i),
        stmtStart,
        depth,
        0,
        lineStarts,
        stack,
        result
      );
      stack.push(frame);
      stmtStart = i + 1;
      continue;
    }

    if (ch === "}") {
      handleStatement(
        codeText.slice(stmtStart, i),
        noComments.slice(stmtStart, i),
        stmtStart,
        lineStarts,
        stack,
        result
      );
      depth = Math.max(0, depth - 1);
      while (stack.length > 0 && stack[stack.length - 1].depth > depth) {
        stack.pop();
      }
      stmtStart = i + 1;
    }
  }

  if (stmtStart < codeText.length) {
    handleStatement(
      codeText.slice(stmtStart),
      noComments.slice(stmtStart),
      stmtStart,
      lineStarts,
      stack,
      result
    );
  }
}

function isSassStatementCallOrDirective(trimmedCode: string, trimmedNoComments: string): boolean {
  if (/^@(?:use|forward|import|extend|include)\b/.test(trimmedNoComments)) return true;
  if (/^\+[A-Za-z0-9_-]/.test(trimmedCode)) return true;
  return false;
}

function parseSassIndented(
  noComments: string,
  codeText: string,
  lineStarts: readonly number[],
  result: ParsedPlaceholderStylesheet,
  checkCancel?: () => void
): void {
  const stack: Frame[] = [];
  let pendingStart = -1;
  let pendingIndent = 0;

  const flushLogical = (endOffset: number, indent: number) => {
    if (pendingStart < 0) return;
    const stmtCode = codeText.slice(pendingStart, endOffset);
    const stmtNoComments = noComments.slice(pendingStart, endOffset);
    const startOffset = pendingStart;
    pendingStart = -1;

    if (!stmtNoComments.trim()) return;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    const trimmedCode = stmtCode.trimStart();
    const trimmedNoComments = stmtNoComments.trimStart();
    if (isSassStatementCallOrDirective(trimmedCode, trimmedNoComments)) {
      handleStatement(stmtCode, stmtNoComments, startOffset, lineStarts, stack, result);
      if (/^(?:@include\b|\+[A-Za-z0-9_-])/.test(trimmedCode)) {
        const parent = stack[stack.length - 1];
        stack.push({
          depth: 0,
          indent,
          absolutePrefixes: parent?.absolutePrefixes ?? [],
          mixinRelativePrefixes: parent?.mixinRelativePrefixes ?? [],
          enclosingMixin: parent?.enclosingMixin ?? null,
          containerText: null,
          containerLine: null,
        });
      }
      return;
    }

    const frame = processBlockHeader(
      stmtCode,
      stmtNoComments,
      startOffset,
      0,
      indent,
      lineStarts,
      stack,
      result
    );
    stack.push(frame);
  };

  for (let lineIdx = 0; lineIdx < lineStarts.length; lineIdx++) {
    if ((lineIdx & 127) === 0) checkCancel?.();
    const lineStart = lineStarts[lineIdx];
    const nextLineStart = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1] : codeText.length;
    const lineEnd = nextLineStart > lineStart && codeText[nextLineStart - 1] === "\n" ? nextLineStart - 1 : nextLineStart;
    const lineNoComments = noComments.slice(lineStart, lineEnd);
    const lineCode = codeText.slice(lineStart, lineEnd);

    if (!lineNoComments.trim()) continue;

    const indentMatch = /^[ \t]*/.exec(lineNoComments);
    const indent = indentMatch?.[0].length ?? 0;

    if (pendingStart < 0) {
      pendingStart = lineStart;
      pendingIndent = indent;
    }

    const trimmed = lineCode.trimEnd();
    if (!trimmed.endsWith(",")) {
      flushLogical(lineEnd, pendingIndent);
    }
  }

  if (pendingStart >= 0) {
    flushLogical(codeText.length, pendingIndent);
  }
}

export function parseStylesheetPlaceholders(
  text: string,
  language: StylesheetLanguage,
  checkCancel?: () => void
): ParsedPlaceholderStylesheet {
  const result: ParsedPlaceholderStylesheet = {
    imports: [],
    directDefs: [],
    interpolatedDefs: [],
    mixins: new Map(),
    includes: [],
    extends: [],
  };
  if (language === "css") return result;

  const lineStarts = buildLineStarts(text);
  const { noComments, codeText } = maskCommentsAndStrings(text, language, lineStarts, checkCancel);

  if (language === "sass") {
    parseSassIndented(noComments, codeText, lineStarts, result, checkCancel);
  } else {
    parseScss(noComments, codeText, lineStarts, result, checkCancel);
  }

  return result;
}

function mapRegionCol(regionLine: number, regionColumn: number, col: number): number {
  return regionLine === 0 ? regionColumn + col : col;
}

export function parseDocumentPlaceholders(
  text: string,
  language: string,
  checkCancel?: () => void
): ParsedPlaceholderStylesheet {
  const merged: ParsedPlaceholderStylesheet = {
    imports: [],
    directDefs: [],
    interpolatedDefs: [],
    mixins: new Map(),
    includes: [],
    extends: [],
  };

  for (const region of styleRegions(text, language)) {
    if (region.language === "css") continue;
    const parsed = parseStylesheetPlaceholders(region.text, region.language, checkCancel);
    merged.imports.push(...parsed.imports);

    for (const def of parsed.directDefs) {
      merged.directDefs.push({
        name: def.name,
        line: region.line + def.line,
        ch: mapRegionCol(def.line, region.column, def.ch),
        endCh: mapRegionCol(def.line, region.column, def.endCh),
      });
    }
    for (const idef of parsed.interpolatedDefs) {
      merged.interpolatedDefs.push({
        prefix: idef.prefix,
        line: region.line + idef.line,
        ch: mapRegionCol(idef.line, region.column, idef.ch),
        endCh: mapRegionCol(idef.line, region.column, idef.endCh),
      });
    }
    for (const [name, decls] of parsed.mixins.entries()) {
      const mappedDecls = decls.map((decl) => ({
        name: decl.name,
        line: region.line + decl.line,
        ch: mapRegionCol(decl.line, region.column, decl.ch),
        relativeDefs: decl.relativeDefs.map((r) => ({
          suffix: r.suffix,
          line: region.line + r.line,
          ch: mapRegionCol(r.line, region.column, r.ch),
          endCh: mapRegionCol(r.line, region.column, r.endCh),
        })),
        absoluteDefs: decl.absoluteDefs.map((d) => ({
          name: d.name,
          line: region.line + d.line,
          ch: mapRegionCol(d.line, region.column, d.ch),
          endCh: mapRegionCol(d.line, region.column, d.endCh),
        })),
        relativeInterpolatedDefs: decl.relativeInterpolatedDefs.map((d) => ({
          prefix: d.prefix,
          line: region.line + d.line,
          ch: mapRegionCol(d.line, region.column, d.ch),
          endCh: mapRegionCol(d.line, region.column, d.endCh),
        })),
        absoluteInterpolatedDefs: decl.absoluteInterpolatedDefs.map((d) => ({
          prefix: d.prefix,
          line: region.line + d.line,
          ch: mapRegionCol(d.line, region.column, d.ch),
          endCh: mapRegionCol(d.line, region.column, d.endCh),
        })),
        includes: decl.includes.map((inc) => ({
          ...inc,
          line: region.line + inc.line,
          ch: mapRegionCol(inc.line, region.column, inc.ch),
        })),
      }));
      const existing = merged.mixins.get(name);
      if (existing) existing.push(...mappedDecls);
      else merged.mixins.set(name, mappedDecls);
    }
    for (const inc of parsed.includes) {
      merged.includes.push({
        ...inc,
        line: region.line + inc.line,
        ch: mapRegionCol(inc.line, region.column, inc.ch),
      });
    }
    for (const occ of parsed.extends) {
      merged.extends.push({
        name: occ.name,
        line: region.line + occ.line,
        startCh: mapRegionCol(occ.line, region.column, occ.startCh),
        endCh: mapRegionCol(occ.line, region.column, occ.endCh),
        containerText: occ.containerText,
        containerLine: occ.containerLine === null ? null : region.line + occ.containerLine,
      });
    }
  }

  return merged;
}

export function extendPlaceholderAtCursor(
  text: string,
  language: string,
  line: number,
  character: number,
  checkCancel?: () => void
): string | null {
  for (const region of styleRegions(text, language)) {
    if (region.language === "css") continue;
    const regionLine = line - region.line;
    if (regionLine < 0) break;
    const parsed = parseStylesheetPlaceholders(region.text, region.language, checkCancel);
    for (const occ of parsed.extends) {
      if (occ.line !== regionLine) continue;
      const startCh = mapRegionCol(regionLine, region.column, occ.startCh);
      const endCh = mapRegionCol(regionLine, region.column, occ.endCh);
      if (character >= startCh && character <= endCh) return occ.name;
    }
  }
  return null;
}

export function placeholderDeclarationAtCursor(
  text: string,
  language: string,
  line: number,
  character: number,
  checkCancel?: () => void
): PlaceholderCursorTarget | null {
  for (const region of styleRegions(text, language)) {
    if (region.language === "css") continue;
    const regionLine = line - region.line;
    if (regionLine < 0) break;
    const parsed = parseStylesheetPlaceholders(region.text, region.language, checkCancel);

    const absoluteNames: string[] = [];
    for (const def of parsed.directDefs) {
      if (def.line !== regionLine) continue;
      const startCh = mapRegionCol(regionLine, region.column, def.ch);
      const endCh = mapRegionCol(regionLine, region.column, def.endCh);
      if (character >= startCh && character <= endCh && !absoluteNames.includes(def.name)) {
        absoluteNames.push(def.name);
      }
    }
    for (const decls of parsed.mixins.values()) {
      for (const decl of decls) {
        for (const def of decl.absoluteDefs) {
          if (def.line !== regionLine) continue;
          const startCh = mapRegionCol(regionLine, region.column, def.ch);
          const endCh = mapRegionCol(regionLine, region.column, def.endCh);
          if (character >= startCh && character <= endCh && !absoluteNames.includes(def.name)) {
            absoluteNames.push(def.name);
          }
        }
      }
    }
    if (absoluteNames.length > 0) {
      return { kind: "absolute", names: absoluteNames };
    }

    for (const [mixinName, decls] of parsed.mixins.entries()) {
      const suffixes: string[] = [];
      for (const decl of decls) {
        for (const def of decl.relativeDefs) {
          if (def.line !== regionLine) continue;
          const startCh = mapRegionCol(regionLine, region.column, def.ch);
          const endCh = mapRegionCol(regionLine, region.column, def.endCh);
          if (character >= startCh && character <= endCh && !suffixes.includes(def.suffix)) {
            suffixes.push(def.suffix);
          }
        }
      }
      if (suffixes.length > 0) {
        return { kind: "mixin-relative", mixinName, suffixes };
      }
    }
  }
  return null;
}

export function scanExtendUsagesInDocument(
  text: string,
  language: string,
  placeholderName: string,
  checkCancel?: () => void
): ExtendOccurrence[] {
  const out: ExtendOccurrence[] = [];
  for (const region of styleRegions(text, language)) {
    if (region.language === "css") continue;
    const parsed = parseStylesheetPlaceholders(region.text, region.language, checkCancel);
    for (const occ of parsed.extends) {
      if (occ.name !== placeholderName) continue;
      out.push({
        name: occ.name,
        line: region.line + occ.line,
        startCh: mapRegionCol(occ.line, region.column, occ.startCh),
        endCh: mapRegionCol(occ.line, region.column, occ.endCh),
        containerText: occ.containerText,
        containerLine: occ.containerLine === null ? null : region.line + occ.containerLine,
      });
    }
  }
  return out;
}

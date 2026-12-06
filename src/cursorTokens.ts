import * as path from "path";
import * as vscode from "vscode";
import { USE_FORWARD_IMPORT_RE } from "./constants";
import { ensureNoExt } from "./sassResolve";
import { splitLines } from "./strings";
import { firstNonCommentIdx } from "./textScan";

export function getPlaceholderNameUnderCursor(
  document: vscode.TextDocument,
  position: vscode.Position
): string | null {
  const lineText = document.lineAt(position.line).text;
  const commentIdx = lineText.indexOf("//");
  if (commentIdx >= 0 && position.character >= commentIdx) return null;

  const pctRange = document.getWordRangeAtPosition(position, /%[A-Za-z0-9_-]+/);
  if (pctRange) {
    const t = document.getText(pctRange);
    if (t.startsWith("%") && t.length > 1) return t.slice(1);
  }
  return null;
}

export function getAmpSegmentUnderCursor(
  document: vscode.TextDocument,
  position: vscode.Position
): string | null {
  const lineText = document.lineAt(position.line).text;
  const commentIdx = lineText.indexOf("//");
  if (commentIdx >= 0 && position.character >= commentIdx) return null;

  const r = document.getWordRangeAtPosition(position, /&[A-Za-z0-9_-]+/);
  if (!r) return null;
  const t = document.getText(r);
  if (t.startsWith("&") && t.length > 1) return t.slice(1);
  return null;
}

/**
 * Check if cursor is on & selector (returns full token including &)
 */
export function isOnAmpSelector(
  document: vscode.TextDocument,
  position: vscode.Position
): boolean {
  return getAmpSegmentUnderCursor(document, position) !== null;
}

/**
 * Extract CSS Module class reference (styles.className, layout.className, or $style.className)
 * Returns className and the import variable name
 */
export function getCssModuleClassUnderCursor(
  document: vscode.TextDocument,
  position: vscode.Position,
  allowedImportVars?: readonly string[]
): { className: string; importVar: string } | null {
  const lineText = document.lineAt(position.line).text;
  const allowed = allowedImportVars ? new Set(allowedImportVars) : null;
  
  // Match any imported CSS Module namespace (`styles.foo`, `layout.foo`,
  // `appLayout.foo`, `styles["foo-bar"]`) and Vue's built-in `$style.foo`
  // namespace. Whether the namespace is actually a CSS Module import is
  // validated by the provider before this helper is called.
  const patterns = [
    { re: /(^|[^A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z0-9_-]+)/g, classNameGroup: 3 },
    { re: /(^|[^A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*\[\s*(['"])([A-Za-z0-9_-]+)\3\s*\]/g, classNameGroup: 4 },
  ];
  
  for (const { re: pattern, classNameGroup } of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    
    while ((match = pattern.exec(lineText))) {
      const importVar = match[2];
      const className = match[classNameGroup];
      const matchStart = match.index + match[1].length;
      const matchEnd = match.index + match[0].length;
      if (allowed && !allowed.has(importVar)) continue;
      
      // Allow cursor anywhere in the match (styles.fileItem)
      // User can click on 'styles', '.', or 'fileItem' - all should work
      if (position.character >= matchStart && position.character <= matchEnd) {
        return { className, importVar };
      }
    }
  }
  
  return null;
}

export function getNamespacedVarRefUnderCursor(
  document: vscode.TextDocument,
  position: vscode.Position
): { namespace: string; varName: string; range: vscode.Range } | null {
  const lineText = document.lineAt(position.line).text;
  const commentIdx = lineText.indexOf("//");
  if (commentIdx >= 0 && position.character >= commentIdx) return null;

  const range = document.getWordRangeAtPosition(position, /[A-Za-z0-9_-]+\.\$[A-Za-z0-9_-]+/);
  if (!range) return null;
  const t = document.getText(range);
  const m = /^([A-Za-z0-9_-]+)\.\$([A-Za-z0-9_-]+)$/.exec(t);
  if (!m) return null;
  return { namespace: m[1], varName: m[2], range };
}

export function getImportPathUnderCursorOnLine(
  line: string,
  positionCh: number
): { importPath: string; startIdx: number; endIdx: number } | null {
  const commentIdx = firstNonCommentIdx(line);
  if (positionCh >= commentIdx) return null;

  const searchableLine = line.slice(0, commentIdx);
  USE_FORWARD_IMPORT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = USE_FORWARD_IMPORT_RE.exec(searchableLine))) {
    const full = match[0];
    const importPath = match[3];
    const q = match[2];
    const q1 = match.index + full.indexOf(q);
    const q2 = match.index + full.lastIndexOf(q);
    // Prefer linking/selecting just the path inside quotes to avoid overlapping generic link providers.
    const startIdx = q1 >= 0 ? q1 + 1 : match.index + full.indexOf(importPath);
    const endIdx = q2 >= 0 ? q2 : match.index + full.indexOf(importPath) + importPath.length;
    if (positionCh >= startIdx && positionCh <= endIdx) {
      return { importPath, startIdx, endIdx }; // endIdx is exclusive for vscode.Range
    }
  }
  return null;
}

export function deriveDefaultNamespace(importPath: string) {
  const p = ensureNoExt(importPath.trim());
  const base = path.posix.basename(p);
  return base.replace(/^_/, "");
}

export function parseUseNamespaceMap(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = splitLines(text);
  const re = /@use\s+(['"])([^'"]+)\1(?:\s+as\s+([A-Za-z0-9_-]+|\*))?/;

  for (const raw of lines) {
    const idx = raw.indexOf("//");
    const line = raw.slice(0, idx >= 0 ? idx : raw.length);
    if (!line.includes("@use")) continue;
    const m = re.exec(line);
    if (!m) continue;
    const importPath = m[2];
    const asName = m[3];
    if (asName === "*") continue;
    const ns = asName && asName.length > 0 ? asName : deriveDefaultNamespace(importPath);
    map.set(ns, importPath);
  }

  return map;
}

export function getCssClassUnderCursor(
  document: vscode.TextDocument,
  position: vscode.Position
): { className: string; range: vscode.Range } | null {
  const lineText = document.lineAt(position.line).text;
  const commentIdx = lineText.indexOf("//");
  if (commentIdx >= 0 && position.character >= commentIdx) return null;

  const range = document.getWordRangeAtPosition(position, /\.[A-Za-z0-9_-]+/);
  if (!range) return null;
  const t = document.getText(range);
  if (!t.startsWith(".") || t.length <= 1) return null;
  return { className: t.slice(1), range };
}

/**
 * Extract class name from template class attribute (Vue/Svelte)
 * Supports: class="foo", className="foo", class={"foo"} (Svelte),
 * Vue bound class literal expressions, and class:foo (Svelte).
 */
export function getClassNameUnderCursor(line: string, character: number): string | null {
  for (const { className, start, end, inclusiveEnd } of templateClassNamesOnLine(line)) {
    if (character >= start && (character < end || (inclusiveEnd && character === end))) return className;
  }
  return null;
}

export type TemplateClassName = { className: string; start: number; end: number; inclusiveEnd?: boolean };

export function* templateClassNamesOnLine(line: string): Generator<TemplateClassName> {
  // Dynamic bindings must run before static attributes. Otherwise the static
  // `class="..."` matcher can see the `class` substring inside `:class="..."`.
  const boundClassAttr = /(?::class|v-bind:class)\s*=\s*(["'])(.*?)\1/g;
  let boundMatch: RegExpExecArray | null;
  while ((boundMatch = boundClassAttr.exec(line))) {
    const quote = boundMatch[0].indexOf(boundMatch[1], boundMatch[0].indexOf("=") + 1);
    yield* classNamesInBoundExpression(boundMatch[2], boundMatch.index + quote + 1);
  }

  const staticPatterns = [
    /((?:^|[\s<{])(?:class|className)\s*=\s*)(["'])([^"']*)\2/g,
    /((?:^|[\s<{])(?:class|className)\s*=\s*\{\s*)(["'])([^"']*)\2\s*\}/g,
  ];

  for (const pattern of staticPatterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line))) {
      const valueStart = match.index + match[1].length + 1;
      yield* classNamesInValue(match[3], valueStart);
    }
  }

  const svelteDirective = /((?:^|[\s<{])class:)([A-Za-z0-9_-]+)/g;
  let directiveMatch: RegExpExecArray | null;
  while ((directiveMatch = svelteDirective.exec(line))) {
    const className = directiveMatch[2];
    const start = directiveMatch.index + directiveMatch[1].length;
    yield { className, start, end: start + className.length };
  }
}

export function* classNamesInValue(value: string, valueStart: number): Generator<TemplateClassName> {
  const classToken = /\S+/g;
  let tokenMatch: RegExpExecArray | null;
  while ((tokenMatch = classToken.exec(value))) {
    const className = tokenMatch[0];
    const start = valueStart + tokenMatch.index;
    yield { className, start, end: start + className.length };
  }
}

export function* classNamesInBoundExpression(expression: string, expressionStart: number): Generator<TemplateClassName> {
  const bareObjectKey = /(^|[{\[,]\s*)([A-Za-z_$][\w$-]*)\s*:/g;
  let bareKeyMatch: RegExpExecArray | null;
  while ((bareKeyMatch = bareObjectKey.exec(expression))) {
    const className = bareKeyMatch[2];
    const start = expressionStart + bareKeyMatch.index + bareKeyMatch[1].length;
    yield { className, start, end: start + className.length, inclusiveEnd: true };
  }

  const stringLiteral = /(['"])([^'"]*)\1/g;
  const objectColon = /\s*:/y;
  let scanned = 0;
  let previousNonSpace = "";
  let firstColon = Infinity;
  let firstQuestion = Infinity;
  let stringMatch: RegExpExecArray | null;
  while ((stringMatch = stringLiteral.exec(expression))) {
    // Follow the current object segment once as literals advance through it.
    while (scanned < stringMatch.index) {
      const char = expression[scanned];
      if (char === "{" || char === ",") {
        firstColon = firstQuestion = Infinity;
      } else if (char === ":") {
        firstColon = Math.min(firstColon, scanned);
      } else if (char === "?") {
        firstQuestion = Math.min(firstQuestion, scanned);
      }
      if (/\S/.test(char)) previousNonSpace = char;
      scanned++;
    }
    objectColon.lastIndex = stringMatch.index + stringMatch[0].length;
    const quotedKey = objectColon.test(expression);
    if (!quotedKey && (/[=<>!]/.test(previousNonSpace) || firstColon < firstQuestion)) continue;
    yield* classNamesInValue(stringMatch[2], expressionStart + stringMatch.index + 1);
  }
}

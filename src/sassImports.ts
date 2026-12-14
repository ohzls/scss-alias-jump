import * as vscode from "vscode";
import { styleLanguage, styleRegions } from "./styleSelectors";

type ImportReference = { importPath: string; start: number; end: number };

function quotedEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === text[start]) return i;
  }
  return text.length;
}

function lineEnd(text: string, start: number): number {
  const end = text.indexOf("\n", start);
  return end < 0 ? text.length : end;
}

function indentedCommentEnd(text: string, start: number, block: boolean): number {
  const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart, start))![0].length;
  for (let pos = start; pos < text.length;) {
    const end = lineEnd(text, pos);
    const line = text.slice(pos, end);
    if (pos !== start && line.trim() && /^[ \t]*/.exec(line)![0].length <= indent) return pos;
    const close = block ? line.indexOf("*/") : -1;
    if (close >= 0) return pos + close + 2;
    pos = end + 1;
  }
  return text.length;
}

export function* scanImports(text: string, language: string, token?: vscode.CancellationToken): Generator<ImportReference> {
  const directive = /@(use|forward|import)\b/y;
  // Only @import can continue after a comma. Comments count as whitespace.
  let expect: "single" | "list" | "comma" | undefined;
  for (let i = 0; i < text.length && !token?.isCancellationRequested;) {
    const char = text[i];
    const block = char === "/" && text[i + 1] === "*";
    const silent = language !== "css" && char === "/" && text[i + 1] === "/";
    if (block || silent) {
      if (language === "sass") {
        i = indentedCommentEnd(text, i, block);
      } else if (block) {
        const close = text.indexOf("*/", i + 2);
        i = close < 0 ? text.length : close + 2;
      } else {
        i = lineEnd(text, i) + 1;
      }
    } else if (expect && /\s/.test(char)) {
      i++;
    } else if (char === "," && expect === "comma") {
      expect = "list";
      i++;
    } else if (char === "'" || char === '"') {
      const start = i + 1;
      const end = quotedEnd(text, i);
      if ((expect === "single" || expect === "list") && end < text.length && end > start) {
        yield { importPath: text.slice(start, end), start, end };
      }
      expect = expect === "list" ? "comma" : undefined;
      i = end + 1;
    } else if (char === "@") {
      directive.lastIndex = i;
      const match = directive.exec(text);
      expect = !match ? undefined : match[1] === "import" && language !== "css" ? "list" : "single";
      i = match ? directive.lastIndex : i + 1;
    } else {
      expect = undefined;
      i += char === "\\" ? 2 : 1;
    }
  }
}

export function* documentImports(document: vscode.TextDocument, fsPath: string, token?: vscode.CancellationToken) {
  if (token?.isCancellationRequested) return;
  for (const region of styleRegions(document.getText(), styleLanguage(document.languageId, fsPath))) {
    if (token?.isCancellationRequested) return;
    const offset = region.line === 0 ? region.column : document.offsetAt(new vscode.Position(region.line, region.column));
    for (const { importPath, start, end } of scanImports(region.text, region.language, token)) {
      yield { importPath, start: offset + start, end: offset + end };
    }
  }
}

export function importAtOffset(matches: Iterable<ImportReference>, offset: number, lineStart = 0) {
  for (const { importPath, start, end } of matches) {
    if (start > offset) break;
    if (offset < end) return { importPath, startIdx: start - lineStart, endIdx: end - lineStart };
  }
  return null;
}

export function importAtCursor(document: vscode.TextDocument, fsPath: string, position: vscode.Position, token?: vscode.CancellationToken) {
  const offset = document.offsetAt(position);
  return importAtOffset(documentImports(document, fsPath, token), offset, offset - position.character);
}

import * as path from "path";
import * as vscode from "vscode";
import { getAliases, isDebugLoggingEnabled } from "../settings";
import { getDocFsPath } from "../docPath";
import { resolveSassPathCached } from "../sassResolve";
import { resolveSassAliasToAbsolute } from "../aliasResolve";
import { debug as dbg } from "../output";
import { styleLanguage, styleRegions } from "../styleSelectors";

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

function collectImports(text: string, language: string, token: vscode.CancellationToken): ImportReference[] {
  const matches: ImportReference[] = [];
  const directive = /@(?:use|forward|import)\s+(['"])/y;
  for (let i = 0; i < text.length && !token.isCancellationRequested;) {
    const char = text[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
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
    } else if (char === "'" || char === '"') {
      i = quotedEnd(text, i) + 1;
    } else if (char === "@") {
      directive.lastIndex = i;
      if (!directive.test(text)) {
        i++;
        continue;
      }
      const start = directive.lastIndex;
      const end = quotedEnd(text, start - 1);
      const importPath = text.slice(start, end);
      if (end < text.length && importPath && !importPath.startsWith("sass:")) {
        matches.push({ importPath, start, end });
      }
      i = end + 1;
    } else {
      i++;
    }
  }
  return matches;
}

export class ScssAliasDocumentLinkProvider implements vscode.DocumentLinkProvider {
  constructor(private out: vscode.OutputChannel) {}

  // Resolve link to ensure our target always wins over other providers
  async resolveDocumentLink(
    link: vscode.DocumentLink,
    token: vscode.CancellationToken
  ): Promise<vscode.DocumentLink | null> {
    if (token.isCancellationRequested) return null;
    
    // If link has our marker, set target
    const storedTarget = (link as any).scssAliasJumpTarget;
    if (storedTarget && typeof storedTarget === "string") {
      link.target = vscode.Uri.file(storedTarget);
    }
    
    return link;
  }

  private async mapLimit<T, R>(
    items: readonly T[],
    limit: number,
    fn: (item: T) => Promise<R>
  ): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let idx = 0;
    const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
      while (true) {
        const cur = idx++;
        if (cur >= items.length) return;
        results[cur] = await fn(items[cur]);
      }
    });
    await Promise.all(workers);
    return results;
  }

  private pushResolvedLink(
    links: vscode.DocumentLink[],
    seen: Set<string>,
    document: vscode.TextDocument,
    start: number,
    end: number,
    resolved: string
  ): void {
    if (end <= start) return;

    const range = new vscode.Range(document.positionAt(start), document.positionAt(end));
    const key = `${range.start.line}:${range.start.character}-${range.end.character}:${resolved}`;
    if (seen.has(key)) return;
    seen.add(key);

    const link = new vscode.DocumentLink(range, vscode.Uri.file(resolved));
    link.tooltip = `SCSS Alias Jump: Open ${path.basename(resolved)}`;

    // Keep the resolved path for resolveDocumentLink as a defensive fallback.
    (link as any).scssAliasJumpTarget = resolved;
    links.push(link);
  }

  async provideDocumentLinks(
    document: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<vscode.DocumentLink[]> {
    // Debug logging removed for performance
    
    const docFsPath = getDocFsPath(document);
    if (!docFsPath) {
      return [];
    }

    const aliases = getAliases(document.uri);
    const text = document.getText();
    const matches: ImportReference[] = [];
    for (const region of styleRegions(text, styleLanguage(document.languageId, docFsPath))) {
      if (token.isCancellationRequested) break;
      const offset = document.offsetAt(new vscode.Position(region.line, region.column));
      for (const match of collectImports(region.text, region.language, token)) {
        matches.push({ ...match, start: offset + match.start, end: offset + match.end });
      }
    }

    const seen = new Set<string>();
    const links: vscode.DocumentLink[] = [];

    // Resolve targets in parallel to avoid cancellation/timeouts on large Vue files.
    const resolvedItems = await this.mapLimit(matches, 8, async (it) => {
      if (token.isCancellationRequested) return null;
      const abs = await resolveSassAliasToAbsolute(it.importPath, docFsPath, aliases, document.uri, token);
      if (!abs) return null;
      const resolved = await resolveSassPathCached(abs);
      if (!resolved) return null;
      return { ...it, resolved };
    });

    for (const it of resolvedItems) {
      if (!it) continue;
      if (token.isCancellationRequested) break;

      if (path.resolve(it.resolved) === path.resolve(docFsPath)) continue;

      this.pushResolvedLink(links, seen, document, it.start, it.end, it.resolved);

      // Some built-in Sass document-link providers claim only the basename
      // segment (for example `button` in `@/scss/button`). Add a more specific
      // same-target link on that basename so our resolved absolute target can
      // win when the user Cmd/Ctrl-clicks the visible filename segment.
      const basenameStartInImport = it.importPath.lastIndexOf("/") + 1;
      if (basenameStartInImport > 0 && basenameStartInImport < it.importPath.length) {
        this.pushResolvedLink(
          links,
          seen,
          document,
          it.start + basenameStartInImport,
          it.end,
          it.resolved
        );
      }
    }

    return links;
  }
}

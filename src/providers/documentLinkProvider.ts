import * as path from "path";
import * as vscode from "vscode";
import { getAliases, getScanMaxFiles, isDebugLoggingEnabled } from "../settings";
import { getDocFsPath } from "../docPath";
import { resolveSassPathCached } from "../sassResolve";
import { resolveSassAliasToAbsolute } from "../aliasResolve";
import { debug as dbg } from "../output";
import { documentImports, scanImports } from "../sassImports";
import { readCssModuleReferences } from "../cssModuleReferences";
import { resolveCssModulePath } from "../cssModules";
import { collectScssModuleMembers } from "../cssInference";
import { parseScssVariables } from "../scssVariables";
import { splitLines } from "../strings";
import { readTextFile } from "../fsText";

async function readScssMembers(uri: vscode.Uri, token: vscode.CancellationToken) {
  const open = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === "file" && doc.uri.fsPath === uri.fsPath);
  const source = open?.getText() ?? await readTextFile(uri, { token });
  if (!source || token.isCancellationRequested) return;

  // Prefer the first explicit selector over a generated nested selector.
  const lines = splitLines(source);
  const members = new Map<string, vscode.Uri>();
  const direct = new Set<string>();
  for (const { className, line, start } of collectScssModuleMembers(lines, parseScssVariables(source))) {
    const explicit = /^[.#][\w-]/.test(lines[line].slice(start, start + 2));
    if (direct.has(className) || (!explicit && members.has(className))) continue;
    if (explicit) direct.add(className);
    members.set(className, uri.with({ fragment: `L${line + 1},${start + (explicit ? 2 : 1)}` }));
  }
  return { source, members };
}

// CSS emitted by a directly imported partial also belongs to this module.
// Never guess between two partials, or search unrelated workspace files.
async function importedMembers(
  uri: vscode.Uri, source: string, missing: Set<string>, token: vscode.CancellationToken
) {
  const found = new Map<string, vscode.Uri | null>();
  const seen = new Set<string>([uri.fsPath]);
  const aliases = getAliases(uri);
  const limit = getScanMaxFiles(uri);
  for (const { importPath } of scanImports(source, "scss", token)) {
    if (/^[a-z][\w+.-]*:/i.test(importPath)) continue;
    const abs = await resolveSassAliasToAbsolute(importPath, uri.fsPath, aliases, uri, token);
    if (!abs || token.isCancellationRequested) continue;
    const file = await resolveSassPathCached(abs);
    if (!file?.endsWith(".scss") || seen.has(file)) continue;
    if (seen.size > limit) return new Map<string, vscode.Uri | null>();
    seen.add(file);
    const partial = await readScssMembers(vscode.Uri.file(file), token);
    if (!partial) continue;
    for (const [name, target] of partial.members) {
      if (missing.has(name)) found.set(name, found.has(name) ? null : target);
    }
  }
  return found;
}

// A TS definition can also point to Vite's index signature. Link a bound
// member straight to its selector, leaving ordinary symbol navigation intact.
async function tsxModuleLinks(
  document: vscode.TextDocument, file: string, token: vscode.CancellationToken
): Promise<vscode.DocumentLink[]> {
  const text = document.getText();
  if (token.isCancellationRequested || !text.includes(".module")) return [];
  const { imports, references } = readCssModuleReferences(text, ".tsx", name => name.length > 0);
  const used = new Map<string, Set<string>>();
  for (const { name, className } of references) {
    if (!used.has(name)) used.set(name, new Set());
    used.get(name)!.add(className);
  }
  const targets = new Map<string, Map<string, vscode.Uri>>();
  for (const binding of imports) {
    if (token.isCancellationRequested) return [];
    const names = used.get(binding.name);
    if (!names || !/\.module(?:\.scss)?$/.test(binding.path)) continue;
    const resolved = await resolveCssModulePath(binding.path, file, getAliases(document.uri), document.uri, token);
    if (!resolved?.endsWith(".module.scss")) continue;
    const uri = vscode.Uri.file(resolved);
    const sheet = await readScssMembers(uri, token);
    if (!sheet) continue;
    const missing = new Set([...names].filter(name => !sheet.members.has(name)));
    if (missing.size) {
      for (const [name, target] of await importedMembers(uri, sheet.source, missing, token)) {
        if (target) sheet.members.set(name, target);
      }
    }
    targets.set(binding.name, sheet.members);
  }

  const links: vscode.DocumentLink[] = [];
  for (const { name, className, offset } of references) {
    if (token.isCancellationRequested) return [];
    const target = targets.get(name)?.get(className);
    if (!target) continue;
    const prefix = name + ".";
    const start = text.startsWith(prefix, offset - prefix.length) ? offset - prefix.length : offset;
    const range = new vscode.Range(document.positionAt(start), document.positionAt(offset + className.length));
    links.push(new vscode.DocumentLink(range, target));
  }
  return links;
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
    if (document.languageId === "typescriptreact") {
      return tsxModuleLinks(document, docFsPath, token);
    }

    const aliases = getAliases(document.uri);
    const matches = Array.from(documentImports(document, docFsPath, token))
      .filter(it => !it.importPath.startsWith("sass:"));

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

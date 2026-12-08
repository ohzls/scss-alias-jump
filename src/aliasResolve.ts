import * as path from "path";
import * as vscode from "vscode";
import type { AliasMap } from "./settings";
import { isPathInsideOrEqual, normalizeFsPath, resolveWorkspaceViteAlias } from "./viteWorkspaceAliases";

function pickWorkspaceFolderForDocPath(docFsPath: string): string | null {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0 || !docFsPath || !path.isAbsolute(docFsPath)) return null;
  let best: string | null = null;
  let bestLen = -1;
  for (const f of folders) {
    if (isPathInsideOrEqual(docFsPath, f.uri.fsPath)) {
      const normLen = normalizeFsPath(f.uri.fsPath).length;
      if (normLen > bestLen) {
        best = f.uri.fsPath;
        bestLen = normLen;
      }
    }
  }
  return best;
}

function getWorkspaceFolderFsPathFor(uri: vscode.Uri, name?: string): string | null {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;

  if (name) {
    const byName =
      folders.find((f) => f.name === name) ??
      folders.find((f) => path.basename(f.uri.fsPath) === name);
    if (byName) return byName.uri.fsPath;
  }

  const byUri = vscode.workspace.getWorkspaceFolder(uri);
  if (byUri) return byUri.uri.fsPath;

  return folders[0].uri.fsPath;
}

export function expandVars(p: string, uriForWorkspace: vscode.Uri): string {
  return p.replace(/\$\{workspaceFolder(?::([^}]+))?\}/g, (_full, name: string | undefined) => {
    const ws = getWorkspaceFolderFsPathFor(uriForWorkspace, name);
    return ws ?? _full;
  });
}

export function expandVarsWithDocWorkspace(
  p: string,
  uriForWorkspace: vscode.Uri,
  docWorkspaceFsPath: string | null
): string {
  const base = docWorkspaceFsPath ? p.replace(/\$\{workspaceFolder\}/g, docWorkspaceFsPath) : p;
  return base.replace(/\$\{workspaceFolder:([^}]+)\}/g, (_full: string, name: string) => {
    const ws = getWorkspaceFolderFsPathFor(uriForWorkspace, name);
    return ws ?? _full;
  });
}

function resolveConfiguredAlias(
  p: string,
  aliases: AliasMap,
  uriForWorkspace: vscode.Uri,
  wsFsPath: string | null
): string | null {
  const keys = Object.keys(aliases).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const variants = key.endsWith("/") ? [key, key.slice(0, -1)] : [key];
    let matched: string | null = null;
    for (const v of variants) {
      if (v.length === 0) continue;
      if (p === v || p.startsWith(v + "/")) {
        matched = v;
        break;
      }
    }
    if (matched) {
      const targetRoot = expandVarsWithDocWorkspace(aliases[key], uriForWorkspace, wsFsPath);
      const rest =
        p === matched
          ? ""
          : p.startsWith(matched + "/")
            ? p.slice(matched.length + 1)
            : p.slice(matched.length);

      return path.resolve(targetRoot, rest);
    }
  }
  return null;
}

function resolveDefaultPath(p: string, docFsPath: string, wsFsPath: string | null): string | null {
  // Common frontend convention: @/ points at the current workspace src folder.
  // Keep explicit scssAliasJump.aliases authoritative; this fallback only runs
  // when no configured alias matched above.
  if ((p === "@" || p.startsWith("@/")) && wsFsPath) {
    const rest = p === "@" ? "" : p.slice(2);
    return path.resolve(wsFsPath, "src", rest);
  }

  // Common vendored SCSS convention used by Vite projects: @scss/ points at
  // the current workspace's vendored shared SCSS root.
  if ((p === "@scss" || p.startsWith("@scss/")) && wsFsPath) {
    const rest = p === "@scss" ? "" : p.slice("@scss/".length);
    return path.resolve(wsFsPath, "vendor", "_assets", "scss", rest);
  }

  if (p.startsWith(".")) {
    return path.resolve(path.dirname(docFsPath), p);
  }

  if (p.startsWith("/")) {
    const ws = wsFsPath;
    if (ws) return path.resolve(ws, "." + p);
  }

  return null;
}

export function resolveAliasToAbsolute(
  importPath: string,
  docFsPath: string,
  aliases: AliasMap,
  uriForWorkspace: vscode.Uri
): string | null {
  const p = importPath.trim();
  const wsFsPath = pickWorkspaceFolderForDocPath(docFsPath) ?? getWorkspaceFolderFsPathFor(uriForWorkspace);
  return resolveConfiguredAlias(p, aliases, uriForWorkspace, wsFsPath) ?? resolveDefaultPath(p, docFsPath, wsFsPath);
}

export async function resolveSassAliasToAbsolute(
  importPath: string,
  docFsPath: string,
  aliases: AliasMap,
  uriForWorkspace: vscode.Uri,
  token?: vscode.CancellationToken
): Promise<string | null> {
  const p = importPath.trim();
  if (!p) return null;
  const owningFolder = pickWorkspaceFolderForDocPath(docFsPath);
  const wsFsPath = owningFolder ?? getWorkspaceFolderFsPathFor(uriForWorkspace);
  const configured = resolveConfiguredAlias(p, aliases, uriForWorkspace, wsFsPath);
  if (configured !== null) return configured;

  // Local Sass paths keep their existing resolution, including a missing target.
  if (!owningFolder || p.startsWith(".") || p.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(p)) {
    return resolveDefaultPath(p, docFsPath, wsFsPath);
  }

  const inferred = await resolveWorkspaceViteAlias(owningFolder, docFsPath, p, token);
  switch (inferred.kind) {
    case "matched":
      return inferred.target;
    case "indeterminate":
      return null;
    case "no-match":
      return resolveDefaultPath(p, docFsPath, inferred.configDir);
    case "no-config":
      return resolveDefaultPath(p, docFsPath, wsFsPath);
  }
}

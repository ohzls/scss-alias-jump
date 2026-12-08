import * as path from "path";
import * as vscode from "vscode";
import type { ViteAliasLookup } from "./viteAliasSyntax";

const CONFIG_FILES = ["vite.config.js", "vite.config.mjs", "vite.config.ts", "vite.config.cjs", "vite.config.mts", "vite.config.cts"];
const MAX_CONFIG_BYTES = 256 * 1024;
// undefined means no config; null means a config exists but could not be read or inferred.
type WorkspaceAliases = ViteAliasLookup | null | undefined;
const aliasesByFolder = new Map<string, Promise<WorkspaceAliases>>();

async function readWorkspaceAliases(folder: string): Promise<WorkspaceAliases> {
  for (const filename of CONFIG_FILES) {
    const filePath = path.join(folder, filename);
    const uri = vscode.Uri.file(filePath);
    let stat: vscode.FileStat;
    try {
      stat = await vscode.workspace.fs.stat(uri);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "FileNotFound" || code === "ENOENT") continue;
      return null;
    }
    if ((stat.type & vscode.FileType.File) === 0 || stat.size > MAX_CONFIG_BYTES) return null;
    try {
      const content = await vscode.workspace.fs.readFile(uri);
      if (content.byteLength > MAX_CONFIG_BYTES) return null;
      const { parseViteAliases } = await import("./viteAliasSyntax");
      return parseViteAliases(Buffer.from(content).toString("utf8"), filePath);
    } catch {
      return null;
    }
  }
  return undefined;
}

export async function resolveWorkspaceViteAlias(
  folder: string, importPath: string, token?: vscode.CancellationToken
): Promise<string | null | undefined> {
  if (token?.isCancellationRequested) return null;
  let pending = aliasesByFolder.get(folder);
  if (!pending) {
    pending = readWorkspaceAliases(folder);
    aliasesByFolder.set(folder, pending);
  }
  const aliases = await pending;
  if (token?.isCancellationRequested) return null;
  return aliases ? aliases(importPath) : aliases;
}

export function clearWorkspaceViteAliasCache(): void {
  aliasesByFolder.clear();
}

export function registerViteAliasCacheInvalidation(context: vscode.ExtensionContext): void {
  const watcher = vscode.workspace.createFileSystemWatcher("**/vite.config.{js,mjs,ts,cjs,mts,cts}");
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(clearWorkspaceViteAliasCache),
    watcher.onDidChange(clearWorkspaceViteAliasCache),
    watcher.onDidDelete(clearWorkspaceViteAliasCache),
    vscode.workspace.onDidChangeWorkspaceFolders(clearWorkspaceViteAliasCache)
  );
}

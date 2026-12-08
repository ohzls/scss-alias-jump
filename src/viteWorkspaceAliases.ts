import * as path from "path";
import * as vscode from "vscode";
import type { ViteAliasLookup } from "./viteAliasSyntax";

const CONFIG_FILES = ["vite.config.js", "vite.config.mjs", "vite.config.ts", "vite.config.cjs", "vite.config.mts", "vite.config.cts"];
const CONFIG_FILE_SET = new Set(CONFIG_FILES);
const MAX_CONFIG_BYTES = 256 * 1024;
export const MAX_CACHED_DIRS = 256;
export const MAX_GENERATION_RETRIES = 4;

export type PathBoundaryApi = Pick<typeof path, "resolve" | "relative" | "isAbsolute" | "sep">;
export type ViteAliasResolution =
  | { kind: "matched"; target: string; configDir: string }
  | { kind: "no-match"; configDir: string }
  | { kind: "indeterminate"; configDir?: string }
  | { kind: "no-config" };

// undefined means no config; null means a config exists but could not be read or parsed.
type DirectoryAliases = ViteAliasLookup | null | undefined;
const aliasesByDir = new Map<string, Promise<DirectoryAliases>>();
let cacheGeneration = 0;

export function normalizeFsPath(p: string, pathApi: Pick<typeof path, "resolve"> = path): string {
  const resolved = pathApi.resolve(p);
  return /^[A-Za-z]:/.test(resolved)
    ? resolved[0].toLowerCase() + resolved.slice(1)
    : resolved;
}

export function isPathInsideOrEqual(
  candidate: string,
  root: string,
  pathApi: PathBoundaryApi = path
): boolean {
  if (!candidate || !root || !pathApi.isAbsolute(candidate) || !pathApi.isAbsolute(root)) {
    return false;
  }
  const normCandidate = normalizeFsPath(candidate, pathApi);
  const normRoot = normalizeFsPath(root, pathApi);
  const rel = pathApi.relative(normRoot, normCandidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(".." + pathApi.sep) && !pathApi.isAbsolute(rel))
  );
}

async function readDirectoryViteAliases(dir: string): Promise<DirectoryAliases> {
  const fileBit = vscode.FileType?.File ?? 1;
  for (const filename of CONFIG_FILES) {
    const filePath = path.join(dir, filename);
    const uri = vscode.Uri.file(filePath);
    let stat: vscode.FileStat;
    try {
      stat = await vscode.workspace.fs.stat(uri);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "FileNotFound" || code === "ENOENT") continue;
      return null;
    }
    if ((stat.type & fileBit) === 0 || stat.size > MAX_CONFIG_BYTES) return null;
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

function getDirectoryAliases(dir: string): Promise<DirectoryAliases> {
  const existing = aliasesByDir.get(dir);
  if (existing) {
    aliasesByDir.delete(dir);
    aliasesByDir.set(dir, existing);
    return existing;
  }
  while (aliasesByDir.size >= MAX_CACHED_DIRS) {
    const oldest = aliasesByDir.keys().next().value;
    if (oldest === undefined) break;
    aliasesByDir.delete(oldest);
  }
  let resolvePending!: (value: DirectoryAliases) => void;
  const pending = new Promise<DirectoryAliases>((resolve) => {
    resolvePending = resolve;
  });
  aliasesByDir.set(dir, pending);
  void readDirectoryViteAliases(dir).then(resolvePending, () => resolvePending(null));
  return pending;
}

async function walkViteConfigs(
  normalizedOwning: string,
  startDir: string,
  importPath: string,
  token?: vscode.CancellationToken
): Promise<ViteAliasResolution> {
  let currentDir = startDir;
  while (true) {
    if (token?.isCancellationRequested) return { kind: "indeterminate" };
    const aliases = await getDirectoryAliases(currentDir);
    if (token?.isCancellationRequested) return { kind: "indeterminate" };
    if (aliases === null) return { kind: "indeterminate", configDir: currentDir };
    if (typeof aliases === "function") {
      const matched = aliases(importPath);
      if (typeof matched === "string") return { kind: "matched", target: matched, configDir: currentDir };
      if (matched === null) return { kind: "indeterminate", configDir: currentDir };
      return { kind: "no-match", configDir: currentDir };
    }
    if (currentDir === normalizedOwning) break;
    const parentDir = normalizeFsPath(path.dirname(currentDir));
    if (parentDir === currentDir || !isPathInsideOrEqual(parentDir, normalizedOwning)) break;
    currentDir = parentDir;
  }
  return { kind: "no-config" };
}

export async function resolveWorkspaceViteAlias(
  owningFolder: string,
  docFsPath: string,
  importPath: string,
  token?: vscode.CancellationToken
): Promise<ViteAliasResolution> {
  if (token?.isCancellationRequested) return { kind: "indeterminate" };
  if (!isPathInsideOrEqual(docFsPath, owningFolder)) return { kind: "no-config" };
  const normalizedOwning = normalizeFsPath(owningFolder);
  const normalizedDoc = normalizeFsPath(docFsPath);
  const startDir =
    normalizedDoc === normalizedOwning ? normalizedOwning : normalizeFsPath(path.dirname(normalizedDoc));
  if (!isPathInsideOrEqual(startDir, normalizedOwning)) return { kind: "no-config" };

  for (let attempt = 0; attempt < MAX_GENERATION_RETRIES; attempt += 1) {
    if (token?.isCancellationRequested) return { kind: "indeterminate" };
    const generation = cacheGeneration;
    const result = await walkViteConfigs(normalizedOwning, startDir, importPath, token);
    if (token?.isCancellationRequested) return { kind: "indeterminate" };
    if (generation === cacheGeneration) {
      return result;
    }
  }
  return { kind: "indeterminate" };
}

export function clearWorkspaceViteAliasCache(): void {
  cacheGeneration += 1;
  aliasesByDir.clear();
}

function isViteConfigPath(filePath?: string): boolean {
  if (!filePath) return false;
  const base = path.basename(filePath);
  return CONFIG_FILE_SET.has(process.platform === "win32" ? base.toLowerCase() : base);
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
  if (typeof vscode.workspace.onDidSaveTextDocument === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (isViteConfigPath(doc?.uri?.fsPath ?? doc?.fileName)) {
          clearWorkspaceViteAliasCache();
        }
      })
    );
  }
  if (typeof vscode.workspace.onDidCreateFiles === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidCreateFiles((event) => {
        if (event.files.some((uri) => isViteConfigPath(uri.fsPath))) {
          clearWorkspaceViteAliasCache();
        }
      })
    );
  }
  if (typeof vscode.workspace.onDidDeleteFiles === "function") {
    context.subscriptions.push(vscode.workspace.onDidDeleteFiles(clearWorkspaceViteAliasCache));
  }
  if (typeof vscode.workspace.onDidRenameFiles === "function") {
    context.subscriptions.push(vscode.workspace.onDidRenameFiles(clearWorkspaceViteAliasCache));
  }
}

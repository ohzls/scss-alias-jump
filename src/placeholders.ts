import * as path from "path";
import * as vscode from "vscode";
import { readTextFile } from "./fsText";
import { debug as dbg } from "./output";
import { MAX_DEFINITION_RESULTS, SCAN_LINE_CANCELLATION_INTERVAL } from "./constants";
import { resolveSassAliasToAbsolute } from "./aliasResolve";
import { resolveSassPathCached } from "./sassResolve";
import { getDocFsPath } from "./docPath";
import { getAliases, getScanMaxFileSizeBytes, getScanMaxFiles, isHoverWorkspaceScanEnabled } from "./settings";
import { styleLanguage } from "./styleSelectors";
import { normalizeFsPath } from "./viteWorkspaceAliases";
import {
  InterpolatedPlaceholderDef,
  MixinDecl,
  MixinIncludeSite,
  ParsedPlaceholderStylesheet,
  parseDocumentPlaceholders,
  parseStylesheetPlaceholders,
  placeholderDeclarationAtCursor,
} from "./placeholderSyntax";
import {
  findWorkspaceFiles,
  runDedupedCancellableScan,
  scanCacheKey,
  throwIfCancellationRequested,
  WorkspaceScanOptions,
  yieldToExtensionHostIfNeeded,
} from "./scan";

const MAX_GRAPH_FILES = 256;
const MAX_EXTERNAL_FILES = 128;
const MAX_NEIGHBOR_FILES = 64;
const MAX_IMPORT_DEPTH = 8;
const MAX_MIXIN_DEPTH = 6;
const MAX_REVERSE_CALLER_DEPTH = 4;

type StylesheetCache = Map<string, ParsedPlaceholderStylesheet | null>;
type RawTextCache = Map<string, string | null>;
type InterpolatedHit = { prefix: string; location: vscode.Location };
type ResolvedMixin = { uri: vscode.Uri; parsed: ParsedPlaceholderStylesheet; decl: MixinDecl };

export function inferNestedPlaceholderNameAtLine(lines: string[], lineNo: number): string | null {
  const parsed = parseStylesheetPlaceholders(lines.join("\n"), "scss");
  return parsed.directDefs.find((def) => def.line === lineNo)?.name ?? null;
}

export function inferPlaceholderNameFromOpenStack(lines: string[], lineNo: number): string | null {
  return inferNestedPlaceholderNameAtLine(lines, lineNo);
}

function getWorkspaceFoldersInSearchOrder(forUri?: vscode.Uri): readonly vscode.WorkspaceFolder[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length <= 1 || !forUri) return folders;

  const primary = vscode.workspace.getWorkspaceFolder?.(forUri);
  if (!primary) return folders;

  return [primary, ...folders.filter((f) => f.uri.toString() !== primary.uri.toString())];
}

function makeCheckCancel(token?: vscode.CancellationToken): () => void {
  return () => {
    throwIfCancellationRequested(token);
  };
}

function findOpenDocumentText(uri: vscode.Uri): string | null | undefined {
  const targetNorm = normalizeFsPath(uri.fsPath);
  for (const doc of vscode.workspace.textDocuments ?? []) {
    if (doc.uri.scheme !== "file") continue;
    if (normalizeFsPath(doc.uri.fsPath) !== targetNorm) continue;
    const text = doc.getText();
    if (Buffer.byteLength(text, "utf8") <= getScanMaxFileSizeBytes(uri)) {
      return text;
    }
    return null;
  }
  return undefined;
}

async function readRawStylesheetText(
  uri: vscode.Uri,
  rawCache: RawTextCache,
  token?: vscode.CancellationToken
): Promise<string | null> {
  throwIfCancellationRequested(token);
  const key = normalizeFsPath(uri.fsPath);
  if (rawCache.has(key)) return rawCache.get(key) ?? null;

  const openText = findOpenDocumentText(uri);
  const text = openText !== undefined ? openText : await readTextFile(uri, { token });
  rawCache.set(key, text);
  return text;
}

async function readParsedStylesheet(
  uri: vscode.Uri,
  rawCache: RawTextCache,
  parsedCache: StylesheetCache,
  token?: vscode.CancellationToken
): Promise<ParsedPlaceholderStylesheet | null> {
  throwIfCancellationRequested(token);
  const key = normalizeFsPath(uri.fsPath);
  if (parsedCache.has(key)) return parsedCache.get(key) ?? null;

  const text = await readRawStylesheetText(uri, rawCache, token);
  if (text === null) {
    parsedCache.set(key, null);
    return null;
  }

  const parsed = parseDocumentPlaceholders(text, styleLanguage("", uri.fsPath), makeCheckCancel(token));
  parsedCache.set(key, parsed);
  return parsed;
}

async function resolveImportTarget(
  importPath: string,
  fromFsPath: string,
  fallbackWorkspaceUri: vscode.Uri,
  token?: vscode.CancellationToken
): Promise<vscode.Uri | null> {
  const trimmed = importPath.trim();
  if (!trimmed || trimmed.startsWith("sass:") || /^[a-z][\w+.-]*:/i.test(trimmed)) {
    return null;
  }

  const fromUri = vscode.Uri.file(fromFsPath);
  const inWorkspace = vscode.workspace.getWorkspaceFolder?.(fromUri);
  const useLocal = trimmed.startsWith(".") || trimmed.startsWith("/") || Boolean(inWorkspace);
  const ctxFsPath = useLocal ? fromFsPath : fallbackWorkspaceUri.fsPath;
  const ctxUri = useLocal ? fromUri : fallbackWorkspaceUri;

  const abs = await resolveSassAliasToAbsolute(trimmed, ctxFsPath, getAliases(ctxUri), ctxUri, token);
  if (abs) {
    throwIfCancellationRequested(token);
    const resolved = await resolveSassPathCached(abs);
    throwIfCancellationRequested(token);
    if (resolved) return vscode.Uri.file(resolved);
  }

  // Fallback for bare relative Sass imports (e.g. `@forward '__placeholders';`)
  if (!trimmed.startsWith(".") && !trimmed.startsWith("/")) {
    const relCandidate = path.resolve(path.dirname(fromFsPath), trimmed);
    const resolvedRel = await resolveSassPathCached(relCandidate);
    throwIfCancellationRequested(token);
    if (resolvedRel) return vscode.Uri.file(resolvedRel);
  }

  return null;
}

async function resolveExportedMixin(
  fileUri: vscode.Uri,
  parsed: ParsedPlaceholderStylesheet,
  exportedName: string,
  fallbackWorkspaceUri: vscode.Uri,
  rawCache: RawTextCache,
  parsedCache: StylesheetCache,
  token: vscode.CancellationToken | undefined,
  depth: number,
  visited: Set<string>
): Promise<ResolvedMixin[]> {
  throwIfCancellationRequested(token);
  if (depth > MAX_IMPORT_DEPTH) return [];

  const visitKey = `${normalizeFsPath(fileUri.fsPath)}::${exportedName}`;
  if (visited.has(visitKey)) return [];
  visited.add(visitKey);

  const out: ResolvedMixin[] = [];
  for (const decl of parsed.mixins.get(exportedName) ?? []) {
    out.push({ uri: fileUri, parsed, decl });
  }

  for (const imp of parsed.imports) {
    if (imp.kind !== "forward" && imp.kind !== "import") continue;
    let targetName = exportedName;
    if (imp.kind === "forward") {
      if (imp.asPrefix) {
        if (!exportedName.startsWith(imp.asPrefix)) continue;
        targetName = exportedName.slice(imp.asPrefix.length);
      }
      if (imp.hide.has(targetName)) continue;
      if (imp.show && !imp.show.has(targetName)) continue;
    }
    const nextUri = await resolveImportTarget(imp.importPath, fileUri.fsPath, fallbackWorkspaceUri, token);
    if (!nextUri) continue;
    const nextParsed = await readParsedStylesheet(nextUri, rawCache, parsedCache, token);
    if (!nextParsed) continue;
    const nested = await resolveExportedMixin(
      nextUri,
      nextParsed,
      targetName,
      fallbackWorkspaceUri,
      rawCache,
      parsedCache,
      token,
      depth + 1,
      visited
    );
    out.push(...nested);
  }

  return out;
}

async function resolveMixinDeclaration(
  fromUri: vscode.Uri,
  fromParsed: ParsedPlaceholderStylesheet,
  namespace: string | null,
  mixinName: string,
  fallbackWorkspaceUri: vscode.Uri,
  rawCache: RawTextCache,
  parsedCache: StylesheetCache,
  token: vscode.CancellationToken | undefined
): Promise<ResolvedMixin[]> {
  const out: ResolvedMixin[] = [];
  const visited = new Set<string>();

  if (namespace !== null) {
    for (const imp of fromParsed.imports) {
      if (imp.kind !== "use" || imp.namespace !== namespace) continue;
      const targetUri = await resolveImportTarget(imp.importPath, fromUri.fsPath, fallbackWorkspaceUri, token);
      if (!targetUri) continue;
      const targetParsed = await readParsedStylesheet(targetUri, rawCache, parsedCache, token);
      if (!targetParsed) continue;
      out.push(
        ...(await resolveExportedMixin(
          targetUri,
          targetParsed,
          mixinName,
          fallbackWorkspaceUri,
          rawCache,
          parsedCache,
          token,
          0,
          visited
        ))
      );
    }
    return out;
  }

  for (const decl of fromParsed.mixins.get(mixinName) ?? []) {
    out.push({ uri: fromUri, parsed: fromParsed, decl });
  }

  for (const imp of fromParsed.imports) {
    const isWildcardUse = imp.kind === "use" && imp.namespace === "*";
    if (!isWildcardUse && imp.kind !== "import") continue;
    const targetUri = await resolveImportTarget(imp.importPath, fromUri.fsPath, fallbackWorkspaceUri, token);
    if (!targetUri) continue;
    const targetParsed = await readParsedStylesheet(targetUri, rawCache, parsedCache, token);
    if (!targetParsed) continue;
    out.push(
      ...(await resolveExportedMixin(
        targetUri,
        targetParsed,
        mixinName,
        fallbackWorkspaceUri,
        rawCache,
        parsedCache,
        token,
        0,
        visited
      ))
    );
  }

  return out;
}

async function expandIncludeForDefinition(
  callerUri: vscode.Uri,
  callerParsed: ParsedPlaceholderStylesheet,
  includeSite: MixinIncludeSite,
  inheritedAbsPrefixes: readonly string[],
  placeholderName: string,
  fallbackWorkspaceUri: vscode.Uri,
  rawCache: RawTextCache,
  parsedCache: StylesheetCache,
  token: vscode.CancellationToken | undefined,
  depth: number,
  visited: Set<string>,
  pushExact: (loc: vscode.Location) => void,
  interpolatedOut: InterpolatedHit[]
): Promise<void> {
  throwIfCancellationRequested(token);
  if (depth > MAX_MIXIN_DEPTH) return;

  const resolvedMixins = await resolveMixinDeclaration(
    callerUri,
    callerParsed,
    includeSite.namespace,
    includeSite.mixinName,
    fallbackWorkspaceUri,
    rawCache,
    parsedCache,
    token
  );

  for (const resolved of resolvedMixins) {
    const sortedPrefixes = [...inheritedAbsPrefixes].sort();
    const visitKey = `${normalizeFsPath(resolved.uri.fsPath)}::${resolved.decl.name}:${resolved.decl.line}:${sortedPrefixes.join(",")}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    for (const def of resolved.decl.absoluteDefs) {
      if (def.name === placeholderName) {
        pushExact(new vscode.Location(resolved.uri, new vscode.Position(def.line, def.ch)));
      }
    }

    for (const prefix of inheritedAbsPrefixes) {
      if (!placeholderName.startsWith(prefix)) continue;
      for (const rel of resolved.decl.relativeDefs) {
        if (`${prefix}${rel.suffix}` === placeholderName) {
          pushExact(new vscode.Location(resolved.uri, new vscode.Position(rel.line, rel.ch)));
        }
      }
    }

    for (const idef of resolved.decl.absoluteInterpolatedDefs) {
      if (idef.prefix.length > 0) {
        interpolatedOut.push({
          prefix: idef.prefix,
          location: new vscode.Location(resolved.uri, new vscode.Position(idef.line, idef.ch)),
        });
      }
    }

    for (const idef of resolved.decl.relativeInterpolatedDefs) {
      for (const prefix of inheritedAbsPrefixes) {
        const fullPrefix = `${prefix}${idef.prefix}`;
        if (fullPrefix.length > 0) {
          interpolatedOut.push({
            prefix: fullPrefix,
            location: new vscode.Location(resolved.uri, new vscode.Position(idef.line, idef.ch)),
          });
        }
      }
    }

    for (const nestedInclude of resolved.decl.includes) {
      const nextPrefixes: string[] = [...nestedInclude.absolutePrefixes];
      for (const prefix of inheritedAbsPrefixes) {
        for (const rel of nestedInclude.mixinRelativePrefixes) {
          const combined = `${prefix}${rel}`;
          if (!nextPrefixes.includes(combined)) nextPrefixes.push(combined);
        }
      }
      await expandIncludeForDefinition(
        resolved.uri,
        resolved.parsed,
        nestedInclude,
        nextPrefixes,
        placeholderName,
        fallbackWorkspaceUri,
        rawCache,
        parsedCache,
        token,
        depth + 1,
        visited,
        pushExact,
        interpolatedOut
      );
    }
  }
}

async function collectDefsFromStylesheet(
  fileUri: vscode.Uri,
  parsed: ParsedPlaceholderStylesheet,
  placeholderName: string,
  fallbackWorkspaceUri: vscode.Uri,
  rawCache: RawTextCache,
  parsedCache: StylesheetCache,
  token: vscode.CancellationToken | undefined,
  pushExact: (loc: vscode.Location) => void,
  interpolatedOut: InterpolatedHit[]
): Promise<void> {
  for (const def of parsed.directDefs) {
    if (def.name === placeholderName) {
      pushExact(new vscode.Location(fileUri, new vscode.Position(def.line, def.ch)));
    }
  }

  for (const idef of parsed.interpolatedDefs) {
    if (idef.prefix.length > 0) {
      interpolatedOut.push({
        prefix: idef.prefix,
        location: new vscode.Location(fileUri, new vscode.Position(idef.line, idef.ch)),
      });
    }
  }

  const visitedMixins = new Set<string>();
  for (const inc of parsed.includes) {
    await expandIncludeForDefinition(
      fileUri,
      parsed,
      inc,
      inc.absolutePrefixes,
      placeholderName,
      fallbackWorkspaceUri,
      rawCache,
      parsedCache,
      token,
      0,
      visitedMixins,
      pushExact,
      interpolatedOut
    );
  }
}

function selectLongestInterpolatedHits(placeholderName: string, hits: readonly InterpolatedHit[]): vscode.Location[] {
  let bestLen = 0;
  const best: vscode.Location[] = [];
  const seen = new Set<string>();

  for (const hit of hits) {
    if (!hit.prefix || !placeholderName.startsWith(hit.prefix)) continue;
    const key = `${hit.location.uri.toString()}::${hit.location.range.start.line}:${hit.location.range.start.character}`;
    if (hit.prefix.length > bestLen) {
      bestLen = hit.prefix.length;
      best.length = 0;
      seen.clear();
      seen.add(key);
      best.push(hit.location);
    } else if (hit.prefix.length === bestLen && !seen.has(key)) {
      seen.add(key);
      best.push(hit.location);
    }
  }
  return best;
}

export async function findPlaceholderDefinitions(
  placeholderName: string,
  forUri: vscode.Uri,
  out?: vscode.OutputChannel,
  options: WorkspaceScanOptions = {}
): Promise<vscode.Location[]> {
  const scanOptions: WorkspaceScanOptions = { ...options, forUri };
  const key = scanCacheKey("placeholder-definitions", `${forUri.toString()}::${placeholderName}`, scanOptions);

  return runDedupedCancellableScan(key, scanOptions, async (token) => {
    const rawCache: RawTextCache = new Map();
    const parsedCache: StylesheetCache = new Map();
    const exactHits: vscode.Location[] = [];
    const seenExact = new Set<string>();

    const pushExact = (loc: vscode.Location) => {
      if (exactHits.length >= MAX_DEFINITION_RESULTS) return;
      const k = `${loc.uri.toString()}::${loc.range.start.line}:${loc.range.start.character}`;
      if (seenExact.has(k)) return;
      seenExact.add(k);
      exactHits.push(loc);
    };

    const maxGraph = Math.min(getScanMaxFiles(forUri), MAX_GRAPH_FILES);
    const graphVisited = new Set<string>();
    const graphQueue: vscode.Uri[] = [forUri];
    const phase1Interpolated: InterpolatedHit[] = [];

    // Phase 1: follow the reachable @use/@forward/@import graph from the consumer file.
    for (let idx = 0; idx < graphQueue.length && graphVisited.size < maxGraph; idx++) {
      if (idx % SCAN_LINE_CANCELLATION_INTERVAL === 0) throwIfCancellationRequested(token);
      const uri = graphQueue[idx];
      const norm = normalizeFsPath(uri.fsPath);
      if (graphVisited.has(norm)) continue;
      graphVisited.add(norm);

      const parsed = await readParsedStylesheet(uri, rawCache, parsedCache, token);
      if (!parsed) continue;

      await collectDefsFromStylesheet(
        uri,
        parsed,
        placeholderName,
        forUri,
        rawCache,
        parsedCache,
        token,
        pushExact,
        phase1Interpolated
      );

      for (const imp of parsed.imports) {
        const nextUri = await resolveImportTarget(imp.importPath, uri.fsPath, forUri, token);
        if (!nextUri) continue;
        const nextNorm = normalizeFsPath(nextUri.fsPath);
        if (!graphVisited.has(nextNorm)) graphQueue.push(nextUri);
      }

      await yieldToExtensionHostIfNeeded(idx + 1, token);
    }

    if (exactHits.length > 0) {
      if (out) dbg(out, `[hit] @extend %${placeholderName} -> ${exactHits.length}개 정의 후보 (import graph)`);
      return exactHits;
    }

    // Phase 1.5: if forUri is outside workspace folders (e.g. ../_assets), check its local neighborhood first
    // so it does not cross-wire into a workspace vendored copy.
    if (!vscode.workspace.getWorkspaceFolder?.(forUri)) {
      const neighborQueue: vscode.Uri[] = await listNeighborStyleFiles(forUri, token);
      const neighborFallbackUri = resolveFallbackWorkspaceUri(forUri);
      for (let nIdx = 0; nIdx < neighborQueue.length && graphVisited.size < maxGraph; nIdx++) {
        if (nIdx % SCAN_LINE_CANCELLATION_INTERVAL === 0) throwIfCancellationRequested(token);
        const uri = neighborQueue[nIdx];
        const norm = normalizeFsPath(uri.fsPath);
        if (graphVisited.has(norm)) continue;
        graphVisited.add(norm);

        const parsed = await readParsedStylesheet(uri, rawCache, parsedCache, token);
        if (!parsed) continue;

        await collectDefsFromStylesheet(
          uri,
          parsed,
          placeholderName,
          neighborFallbackUri,
          rawCache,
          parsedCache,
          token,
          pushExact,
          phase1Interpolated
        );

        for (const imp of parsed.imports) {
          const nextUri = await resolveImportTarget(imp.importPath, uri.fsPath, neighborFallbackUri, token);
          if (!nextUri) continue;
          const nextNorm = normalizeFsPath(nextUri.fsPath);
          if (!graphVisited.has(nextNorm)) neighborQueue.push(nextUri);
        }

        await yieldToExtensionHostIfNeeded(nIdx + 1, token);
      }

      if (exactHits.length > 0) {
        if (out) dbg(out, `[hit] @extend %${placeholderName} -> ${exactHits.length}개 정의 후보 (external neighborhood)`);
        return exactHits;
      }
    }

    // Phase 2: bounded workspace fallback (and external imports referenced by workspace files).
    const folders = getWorkspaceFoldersInSearchOrder(forUri);
    const folderScopes: Array<readonly vscode.WorkspaceFolder[] | undefined> =
      folders.length > 0 ? folders.map((f) => [f]) : [undefined];
    const phase2Interpolated: InterpolatedHit[] = [];
    const scannedFiles = new Set<string>(graphVisited);

    for (const workspaceFolders of folderScopes) {
      throwIfCancellationRequested(token);
      const files = await findWorkspaceFiles("**/*.{scss,sass}", { ...scanOptions, token, workspaceFolders });
      const externalQueue: Array<{ uri: vscode.Uri; rootUri: vscode.Uri }> = [];
      const queuedExternal = new Set<string>();
      const enqueueExternal = (uri: vscode.Uri, rootUri: vscode.Uri) => {
        const nextNorm = normalizeFsPath(uri.fsPath);
        if (scannedFiles.has(nextNorm) || queuedExternal.has(nextNorm)) return;
        queuedExternal.add(nextNorm);
        externalQueue.push({ uri, rootUri });
      };

      for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
        if (fileIndex % SCAN_LINE_CANCELLATION_INTERVAL === 0) throwIfCancellationRequested(token);
        const file = files[fileIndex];
        const norm = normalizeFsPath(file.fsPath);
        if (scannedFiles.has(norm)) continue;
        scannedFiles.add(norm);

        const parsed = await readParsedStylesheet(file, rawCache, parsedCache, token);
        if (!parsed) continue;

        await collectDefsFromStylesheet(
          file,
          parsed,
          placeholderName,
          file,
          rawCache,
          parsedCache,
          token,
          pushExact,
          phase2Interpolated
        );

        for (const imp of parsed.imports) {
          const nextUri = await resolveImportTarget(imp.importPath, file.fsPath, file, token);
          if (nextUri) enqueueExternal(nextUri, file);
        }

        await yieldToExtensionHostIfNeeded(fileIndex + 1, token);
      }

      let externalProcessed = 0;
      for (let extIdx = 0; extIdx < externalQueue.length && externalProcessed < MAX_EXTERNAL_FILES; extIdx++) {
        throwIfCancellationRequested(token);
        const { uri, rootUri } = externalQueue[extIdx];
        const norm = normalizeFsPath(uri.fsPath);
        if (scannedFiles.has(norm)) continue;
        scannedFiles.add(norm);
        externalProcessed++;

        const parsed = await readParsedStylesheet(uri, rawCache, parsedCache, token);
        if (!parsed) continue;

        await collectDefsFromStylesheet(
          uri,
          parsed,
          placeholderName,
          rootUri,
          rawCache,
          parsedCache,
          token,
          pushExact,
          phase2Interpolated
        );

        for (const imp of parsed.imports) {
          const nextUri = await resolveImportTarget(imp.importPath, uri.fsPath, rootUri, token);
          if (nextUri) enqueueExternal(nextUri, rootUri);
        }

        await yieldToExtensionHostIfNeeded(externalProcessed, token);
      }

      if (exactHits.length > 0) {
        if (out) dbg(out, `[hit] @extend %${placeholderName} -> ${exactHits.length}개 정의 후보`);
        return exactHits;
      }
    }

    // Phase 3: interpolated placeholder fallback only (never fall back to plain prefix).
    const interpHits = selectLongestInterpolatedHits(placeholderName, phase1Interpolated);
    if (interpHits.length > 0) {
      if (out) dbg(out, `[fallback] @extend %${placeholderName} -> interpolated (${interpHits.length})`);
      return interpHits;
    }

    const wsInterpHits = selectLongestInterpolatedHits(placeholderName, phase2Interpolated);
    if (wsInterpHits.length > 0) {
      if (out) dbg(out, `[fallback] @extend %${placeholderName} -> interpolated (${wsInterpHits.length})`);
      return wsInterpHits;
    }

    if (out) dbg(out, `[miss] @extend %${placeholderName} (placeholder definition not found)`);
    return [];
  });
}

async function listNeighborStyleFiles(
  targetUri: vscode.Uri,
  token?: vscode.CancellationToken
): Promise<vscode.Uri[]> {
  if (typeof vscode.workspace.fs?.readDirectory !== "function") return [];
  const fileBit = vscode.FileType?.File ?? 1;
  const dir0 = path.dirname(targetUri.fsPath);
  const dir1 = path.dirname(dir0);
  const dirs = dir1 !== dir0 ? [dir0, dir1] : [dir0];
  const out: vscode.Uri[] = [];
  const seen = new Set<string>();

  for (const dir of dirs) {
    throwIfCancellationRequested(token);
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(dir));
    } catch {
      continue;
    }
    for (const [name, type] of entries) {
      if (out.length >= MAX_NEIGHBOR_FILES) return out;
      if ((type & fileBit) === 0) continue;
      if (!/\.(scss|sass)$/i.test(name)) continue;
      const full = path.join(dir, name);
      const norm = normalizeFsPath(full);
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push(vscode.Uri.file(full));
    }
  }
  return out;
}

function mightIncludeMixin(text: string, fsPath: string, mixinName: string): boolean {
  if (!text.includes(mixinName)) return false;
  if (text.includes("@include")) return true;
  return /\.(sass|vue|svelte)$/i.test(fsPath) && text.includes("+");
}

function resolveFallbackWorkspaceUri(uri: vscode.Uri): vscode.Uri {
  const ws = vscode.workspace.getWorkspaceFolder?.(uri);
  if (ws) return uri;
  return vscode.workspace.workspaceFolders?.[0]?.uri ?? uri;
}

async function collectMixinCallersInCandidates(
  candidates: readonly vscode.Uri[],
  targetUri: vscode.Uri,
  targetMixinName: string,
  suffixAcc: string,
  depth: number,
  visitedMixins: Set<string>,
  rawCache: RawTextCache,
  parsedCache: StylesheetCache,
  token: vscode.CancellationToken | undefined,
  prefixesOut: Set<string>
): Promise<void> {
  throwIfCancellationRequested(token);
  if (depth > MAX_REVERSE_CALLER_DEPTH) return;

  const targetNorm = normalizeFsPath(targetUri.fsPath);
  const stateKey = `${targetNorm}::${targetMixinName}::${suffixAcc}`;
  if (visitedMixins.has(stateKey)) return;
  visitedMixins.add(stateKey);

  const fallbackWsUri = resolveFallbackWorkspaceUri(targetUri);

  for (let i = 0; i < candidates.length; i++) {
    throwIfCancellationRequested(token);
    const candUri = candidates[i];
    const raw = await readRawStylesheetText(candUri, rawCache, token);
    if (!raw || !mightIncludeMixin(raw, candUri.fsPath, targetMixinName)) continue;

    const parsed = await readParsedStylesheet(candUri, rawCache, parsedCache, token);
    if (!parsed) continue;

    const inspectInclude = async (
      inc: MixinIncludeSite,
      enclosingMixinName: string | null
    ): Promise<void> => {
      if (!inc.mixinName.endsWith(targetMixinName)) return;
      const candFallbackWs = resolveFallbackWorkspaceUri(candUri);
      const resolved = await resolveMixinDeclaration(
        candUri,
        parsed,
        inc.namespace,
        inc.mixinName,
        candFallbackWs ?? fallbackWsUri,
        rawCache,
        parsedCache,
        token
      );
      const hitsTarget = resolved.some(
        (r) => normalizeFsPath(r.uri.fsPath) === targetNorm && r.decl.name === targetMixinName
      );
      if (!hitsTarget) return;

      for (const prefix of inc.absolutePrefixes) {
        prefixesOut.add(`${prefix}${suffixAcc}`);
      }

      if (enclosingMixinName !== null && inc.mixinRelativePrefixes.length > 0) {
        for (const relPrefix of inc.mixinRelativePrefixes) {
          await collectMixinCallersInCandidates(
            candidates,
            candUri,
            enclosingMixinName,
            `${relPrefix}${suffixAcc}`,
            depth + 1,
            visitedMixins,
            rawCache,
            parsedCache,
            token,
            prefixesOut
          );
        }
      }
    };

    for (const inc of parsed.includes) {
      await inspectInclude(inc, null);
    }
    for (const [outerName, decls] of parsed.mixins.entries()) {
      for (const decl of decls) {
        for (const inc of decl.includes) {
          await inspectInclude(inc, outerName);
        }
      }
    }

    await yieldToExtensionHostIfNeeded(i + 1, token);
  }
}

async function resolveMixinCallerPrefixes(
  targetUri: vscode.Uri,
  mixinName: string,
  options: WorkspaceScanOptions
): Promise<string[]> {
  const scanOptions: WorkspaceScanOptions = { ...options, forUri: targetUri };
  const key = scanCacheKey("mixin-caller-prefixes", `${targetUri.toString()}::${mixinName}`, scanOptions);

  return runDedupedCancellableScan(key, scanOptions, async (token) => {
    const rawCache: RawTextCache = new Map();
    const parsedCache: StylesheetCache = new Map();
    const prefixes = new Set<string>();

    const seen = new Set<string>();
    const candidates: vscode.Uri[] = [];
    const addCandidate = (uri: vscode.Uri) => {
      const norm = normalizeFsPath(uri.fsPath);
      if (seen.has(norm)) return;
      seen.add(norm);
      candidates.push(uri);
    };

    // Combine same file, open style documents, local neighborhood (for ../_assets),
    // and workspace files so callers are discovered consistently regardless of open tabs.
    addCandidate(targetUri);
    for (const doc of vscode.workspace.textDocuments ?? []) {
      if (doc.uri.scheme !== "file") continue;
      if (/\.(scss|sass|svelte|vue)$/i.test(doc.uri.fsPath)) {
        addCandidate(doc.uri);
      }
    }
    for (const neighbor of await listNeighborStyleFiles(targetUri, token)) {
      addCandidate(neighbor);
    }
    for (const file of await findWorkspaceFiles("**/*.{scss,sass,svelte,vue}", { ...scanOptions, token })) {
      addCandidate(file);
    }

    await collectMixinCallersInCandidates(
      candidates,
      targetUri,
      mixinName,
      "",
      0,
      new Set(),
      rawCache,
      parsedCache,
      token,
      prefixes
    );
    return [...prefixes];
  });
}

export async function inferPlaceholderNamesAtPosition(
  document: vscode.TextDocument,
  position: vscode.Position,
  options: WorkspaceScanOptions = {}
): Promise<string[]> {
  throwIfCancellationRequested(options.token);
  const docFsPath = getDocFsPath(document);
  if (!docFsPath) return [];

  const target = placeholderDeclarationAtCursor(
    document.getText(),
    styleLanguage(document.languageId, docFsPath),
    position.line,
    position.character
  );
  if (!target) return [];
  if (target.kind === "absolute") return target.names;

  if (!isHoverWorkspaceScanEnabled(document.uri)) return [];
  throwIfCancellationRequested(options.token);

  const prefixes = await resolveMixinCallerPrefixes(document.uri, target.mixinName, options);
  if (prefixes.length === 0) return [];

  const names: string[] = [];
  for (const prefix of prefixes) {
    for (const suffix of target.suffixes) {
      const full = `${prefix}${suffix}`;
      if (!names.includes(full)) names.push(full);
    }
  }
  return names;
}

import * as path from "path";
import * as vscode from "vscode";
import { readTextFile } from "./fsText";
import { findCssModuleImportVars, resolveCssModulePath } from "./cssModules";
import { readCssModuleReferences } from "./cssModuleReferences";
import { getAliases } from "./settings";
import { stripComments } from "./textScan";
import { collectCssClassSelectors, type NestedClassMatcher } from "./cssInference";
import { parseScssVariables } from "./scssVariables";
import { styleLanguage, styleRegions } from "./styleSelectors";
import { escapeRegExp, splitLines } from "./strings";
import {
  CACHE_TTL_MS,
  MAX_DEFINITION_RESULTS,
  MAX_SEARCH_RESULTS,
  SCAN_LINE_CANCELLATION_INTERVAL,
} from "./constants";
import {
  findWorkspaceFiles,
  runDedupedCancellableScan,
  scanCacheKey,
  throwIfCancellationRequested,
  WorkspaceScanOptions,
  yieldToExtensionHostIfNeeded,
} from "./scan";

const NESTED_USAGE_TOKEN_YIELD_INTERVAL = 1024;

export type ClassUsage = {
  uri: vscode.Uri;
  pos: vscode.Position;
  hint: string | null;
};

type NamedClassUsage = ClassUsage & { className: string };
type ClassUsageCacheEntry<T extends ClassUsage = ClassUsage> = { ts: number; refs: T[] };
const classUsageCache = new Map<string, ClassUsageCacheEntry>();
const nestedClassUsageCache = new Map<string, ClassUsageCacheEntry<NamedClassUsage>>();
let usageGeneration = 0;

export function clearClassUsageCache(): number {
  const size = classUsageCache.size + nestedClassUsageCache.size;
  classUsageCache.clear();
  nestedClassUsageCache.clear();
  usageGeneration++;
  return size;
}

function fileHintFromPath(uri: vscode.Uri) {
  const b = path.basename(uri.fsPath);
  return b;
}

function lineHasClassUsageSignal(line: string, cssModuleImportVars: readonly string[] = []) {
  return (
    line.includes("class=") ||
    line.includes("className=") ||
    line.includes(":class") ||
    line.includes("v-bind:class") ||
    line.includes("class:") ||
    line.includes("clsx(") ||
    line.includes("classnames(") ||
    line.includes("styles.") ||      // CSS Modules (React/Vue)
    line.includes("styles[") ||      // CSS Modules bracket access
    line.includes("$style.") ||       // CSS Modules (Vue)
    line.includes("$style[") ||       // CSS Modules bracket access (Vue)
    cssModuleImportVars.some((importVar) => line.includes(`${importVar}.`) || line.includes(`${importVar}[`))
  );
}

export function cssModuleSource(uri: vscode.Uri): vscode.Uri | undefined {
  return /\.module\.(?:scss|sass|css)$/i.test(uri.fsPath) ? uri : undefined;
}

async function moduleUsages(
  file: vscode.Uri, text: string, accepts: (className: string) => boolean, moduleUri: vscode.Uri, token: vscode.CancellationToken,
  matches?: (className: string) => boolean
): Promise<NamedClassUsage[]> {
  const { imports, references, staticReferences } = readCssModuleReferences(
    text, path.extname(file.fsPath).toLowerCase(), accepts
  );
  if (!references.length && !staticReferences.length) return [];
  const aliases = getAliases(file);
  const names = new Set<string>();
  const referenced = new Set(references.map(ref => ref.name));
  for (const binding of imports) {
    if (!referenced.has(binding.name)) continue;
    throwIfCancellationRequested(token);
    const resolved = await resolveCssModulePath(binding.path, file.fsPath, aliases, file, token);
    if (resolved && path.normalize(resolved) === path.normalize(moduleUri.fsPath)) names.add(binding.name);
  }

  const members = staticReferences.length ? staticReferences : references.filter(ref => names.has(ref.name));
  // Check the selected nested rule only after stylesheet ownership is known.
  return usagePositions(file, text, members, matches);
}

function usagePositions(
  file: vscode.Uri, text: string, members: readonly { className: string; offset: number }[],
  matches?: (className: string) => boolean
): NamedClassUsage[] {
  // Reuse line boundaries rather than scanning the file from its beginning
  // again for each exact usage offset.
  const usages: NamedClassUsage[] = [];
  let line = 0;
  let lineStart = 0;
  let nextLine = text.indexOf("\n");
  for (const { className, offset } of members) {
    if (matches && !matches(className)) continue;
    while (nextLine >= 0 && nextLine < offset) {
      line++;
      lineStart = nextLine + 1;
      nextLine = text.indexOf("\n", lineStart);
    }
    usages.push({
      uri: file,
      pos: new vscode.Position(line, offset - lineStart),
      hint: fileHintFromPath(file),
      className,
    });
    if (usages.length >= MAX_SEARCH_RESULTS) break;
  }
  return usages;
}

export async function findClassUsages(
  className: string,
  options: WorkspaceScanOptions & { moduleUri?: vscode.Uri } = {}
): Promise<ClassUsage[]> {
  const generation = usageGeneration;
  const key = scanCacheKey("class-usages", JSON.stringify([className, options.moduleUri?.toString(), generation]), options);
  const cached = classUsageCache.get(key);
  const now = Date.now();
  if (cached && now - cached.ts < CACHE_TTL_MS) return cached.refs;

  return runDedupedCancellableScan(key, options, async (token) => {
    const refs: ClassUsage[] = [];
    const tokenText = className;

    const files = await findWorkspaceFiles("**/*.{ts,tsx,js,jsx,vue,svelte,html}", { ...options, token });

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      throwIfCancellationRequested(token);
      const file = files[fileIndex];
      const text = await readTextFile(file, { token });
      if (!text) continue;
      if (!text.includes(tokenText)) continue;
      if (options.moduleUri) {
        const moduleRefs = await moduleUsages(file, text, name => name === tokenText, options.moduleUri, token);
        refs.push(...moduleRefs.slice(0, MAX_SEARCH_RESULTS - refs.length));
        if (refs.length >= MAX_SEARCH_RESULTS) break;
        await yieldToExtensionHostIfNeeded(fileIndex + 1, token);
        continue;
      }
      const globalRefs = await globalUsages(file, text, name => name === tokenText, token);
      refs.push(...globalRefs.slice(0, MAX_SEARCH_RESULTS - refs.length).map(({ uri, pos }) => ({
        uri,
        pos,
        hint: fileHintFromPath(file),
      })));
      if (refs.length >= MAX_SEARCH_RESULTS) break;
      await yieldToExtensionHostIfNeeded(fileIndex + 1, token);
    }

    throwIfCancellationRequested(token);
    if (generation === usageGeneration) classUsageCache.set(key, { ts: now, refs });
    return refs;
  });
}

async function globalUsages(
  file: vscode.Uri, text: string, accepts: (className: string) => boolean,
  token: vscode.CancellationToken, matches?: (className: string) => boolean
): Promise<NamedClassUsage[]> {
  const { references, templateClasses } = readCssModuleReferences(
    text, path.extname(file.fsPath).toLowerCase(), accepts, true
  );
  const seen = new Set<number>();
  const members: Array<{ className: string; offset: number }> = [];
  for (const ref of references) {
    if ((matches && !matches(ref.className)) || seen.has(ref.offset)) continue;
    seen.add(ref.offset);
    members.push(ref);
    if (members.length >= MAX_SEARCH_RESULTS) return usagePositions(file, text, members);
  }

  let inspected = 0;
  for (const { className, start } of templateClasses ?? []) {
    await yieldToExtensionHostIfNeeded(++inspected, token, NESTED_USAGE_TOKEN_YIELD_INTERVAL);
    if (seen.has(start) || !accepts(className) || (matches && !matches(className))) continue;
    seen.add(start);
    members.push({ className, offset: start });
    if (members.length >= MAX_SEARCH_RESULTS) break;
  }
  members.sort((left, right) => left.offset - right.offset);
  return usagePositions(file, text, members);
}

export async function findNestedClassUsages(
  matcher: NestedClassMatcher,
  options: WorkspaceScanOptions & { moduleUri?: vscode.Uri; selectorKey: string }
): Promise<NamedClassUsage[]> {
  const generation = usageGeneration;
  const key = scanCacheKey("nested-class-usages",
    JSON.stringify([options.selectorKey, options.moduleUri?.toString(), generation]), options);
  const cached = nestedClassUsageCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.refs;

  return runDedupedCancellableScan(key, options, async (token) => {
    const refs: NamedClassUsage[] = [];
    const accepts = (name: string) => name.endsWith(matcher.suffix);
    const files = await findWorkspaceFiles("**/*.{ts,tsx,js,jsx,vue,svelte,html}", { ...options, token });
    for (const [fileIndex, file] of files.entries()) {
      throwIfCancellationRequested(token);
      const text = await readTextFile(file, { token });
      if (text?.includes(matcher.suffix)) {
        const usages = options.moduleUri
          ? await moduleUsages(file, text, accepts, options.moduleUri, token, name => matcher.matches(name))
          : await globalUsages(file, text, accepts, token, name => matcher.matches(name));
        refs.push(...usages.slice(0, MAX_SEARCH_RESULTS - refs.length).map(usage => ({
          ...usage,
          hint: `${usage.hint} (${usage.className})`,
        })));
      }
      if (refs.length >= MAX_SEARCH_RESULTS) break;
      await yieldToExtensionHostIfNeeded(fileIndex + 1, token);
    }

    throwIfCancellationRequested(token);
    if (generation === usageGeneration) nestedClassUsageCache.set(key, { ts: Date.now(), refs });
    return refs;
  });
}

/**
 * Find class usages that start with a given prefix
 * Useful for SCSS interpolation blocks: #{$aux} { &Menu, &Item, etc. }
 */
export async function findClassUsagesByPrefix(
  classPrefix: string,
  options: WorkspaceScanOptions = {}
): Promise<ClassUsage[]> {
  const key = scanCacheKey("class-usages-prefix", classPrefix, options);
  return runDedupedCancellableScan(key, options, async (token) => {
    const refs: ClassUsage[] = [];

    const files = await findWorkspaceFiles("**/*.{ts,tsx,js,jsx,vue,svelte,html}", { ...options, token });

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      throwIfCancellationRequested(token);
      const file = files[fileIndex];
      const text = await readTextFile(file, { token });
      if (!text) continue;
      const cssModuleImportVars = findCssModuleImportVars(text);

      const lines = splitLines(text);
      for (let i = 0; i < lines.length; i++) {
        if (i % SCAN_LINE_CANCELLATION_INTERVAL === 0) throwIfCancellationRequested(token);
        const raw = lines[i] ?? "";
        const line = stripComments(raw);
        if (!lineHasClassUsageSignal(line, cssModuleImportVars)) continue;

        const cssModulesPatterns = [
          ...cssModuleImportVars.map(
            (importVar) => new RegExp(`\\b${escapeRegExp(importVar)}\\.(${escapeRegExp(classPrefix)}[A-Za-z0-9_-]*)(?![A-Za-z0-9_])`, "g")
          ),
          new RegExp(`\\$style\\.(${escapeRegExp(classPrefix)}[A-Za-z0-9_-]*)(?![A-Za-z0-9_])`, "g"),
        ];
        for (const cssModulesPattern of cssModulesPatterns) {
          let match: RegExpExecArray | null;
          cssModulesPattern.lastIndex = 0;
          while ((match = cssModulesPattern.exec(line))) {
            const fullClassName = match[1]; // auxMenu, auxItem, etc.
            const dotIdx = match.index + match[0].indexOf(".");
            refs.push({
              uri: file,
              pos: new vscode.Position(i, dotIdx + 1),
              hint: `${fileHintFromPath(file)} (${fullClassName})`,
            });
            if (refs.length >= MAX_SEARCH_RESULTS) break;
          }
          if (refs.length >= MAX_SEARCH_RESULTS) break;
        }

        if (refs.length >= MAX_SEARCH_RESULTS) break;
      }
      if (refs.length >= MAX_SEARCH_RESULTS) break;
      await yieldToExtensionHostIfNeeded(fileIndex + 1, token);
    }

    throwIfCancellationRequested(token);
    return refs;
  });
}

/**
 * Keep direct definitions before resolved selectors in each file.
 * Both pass through source coordinates from the actual style region.
 */
function classDefinitionPositions(
  className: string, text: string, language: string, token?: vscode.CancellationToken,
  templateScope?: { includeComponentScoped: boolean; standaloneModule?: boolean }
): vscode.Position[] {
  const direct: vscode.Position[] = [];
  const resolved: vscode.Position[] = [];
  for (const region of styleRegions(text, language)) {
    throwIfCancellationRequested(token);
    const globalOnly = Boolean(
      templateScope && (
        templateScope.standaloneModule ||
        region.cssModule ||
        (region.componentScoped && templateScope.includeComponentScoped === false)
      )
    );
    if (globalOnly && !region.text.includes(":global")) continue;
    const lines = splitLines(region.text);
    const position = (line: number, column: number) =>
      new vscode.Position(region.line + line, column + (line === 0 ? region.column : 0));

    if (region.language === "sass" && !globalOnly) {
      // Keep direct lookup for incomplete indented selectors while resolving
      // generated classes from the complete indentation-based headers below.
      const pattern = new RegExp("\\.(" + escapeRegExp(className) + ")(?![\\w-])");
      let commentIndent: number | undefined;
      for (let i = 0; i < lines.length; i++) {
        if (i % SCAN_LINE_CANCELLATION_INTERVAL === 0) throwIfCancellationRequested(token);
        const raw = lines[i];
        const indent = raw.search(/\S/);
        if (indent < 0 || (commentIndent !== undefined && indent > commentIndent)) continue;
        commentIndent = undefined;
        if (raw.startsWith("//", indent) || raw.startsWith("/*", indent)) {
          commentIndent = indent;
          continue;
        }
        const line = stripComments(raw);
        const match = pattern.exec(line);
        if (match && /\s*[{,:]|^\s*$/.test(line.slice(match.index + match[0].length))) {
          direct.push(position(i, match.index + 1));
        }
      }
      if (region.text.includes("&")) {
        const selectors = collectCssClassSelectors(lines, parseScssVariables(region.text), className, "sass");
        throwIfCancellationRequested(token);
        for (const { line, start } of selectors) {
          if (lines[line][start] === "&") resolved.push(position(line, start));
        }
      }
      continue;
    }

    const selectors = collectCssClassSelectors(
      lines, parseScssVariables(region.text), className, region.language === "sass" ? "sass" : "scss", globalOnly
    );
    throwIfCancellationRequested(token);
    for (const selector of selectors) {
      if (lines[selector.line]?.[selector.start] === ".") {
        direct.push(position(selector.line, selector.start + 1));
      } else {
        resolved.push(position(selector.line, selector.start));
      }
    }
  }
  return direct.concat(resolved);
}

export async function findClassDefinitionInDocument(
  className: string,
  document: vscode.TextDocument,
  token?: vscode.CancellationToken,
  lookup: "module" | "template" = "module"
): Promise<vscode.Location | null> {
  const first = classDefinitionPositions(
    className, document.getText(), styleLanguage(document.languageId, document.fileName), token,
    lookup === "template" ? { includeComponentScoped: true } : undefined
  )[0];
  return first ? new vscode.Location(document.uri, first) : null;
}

export async function findClassDefinitionInWorkspace(
  className: string,
  options: WorkspaceScanOptions = {}
): Promise<vscode.Location[]> {
  const key = scanCacheKey("class-definitions", className, options);
  return runDedupedCancellableScan(key, options, async (token) => {
    const locations: vscode.Location[] = [];
    const files = await findWorkspaceFiles("**/*.{scss,sass,css,vue,svelte}", { ...options, token });

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      throwIfCancellationRequested(token);
      const file = files[fileIndex];
      const text = await readTextFile(file, { token });
      if (!text || (!text.includes(className) && !text.includes("&") && !text.includes("#{"))) continue;

      const positions = classDefinitionPositions(className, text, styleLanguage("", file.fsPath), token, {
        includeComponentScoped: false,
        standaloneModule: Boolean(cssModuleSource(file)),
      });
      const seen = new Set<string>();
      for (const position of positions) {
        const id = position.line + ":" + position.character;
        if (seen.has(id)) continue;
        seen.add(id);
        locations.push(new vscode.Location(file, position));
        if (locations.length >= MAX_DEFINITION_RESULTS) break;
      }
      if (locations.length >= MAX_DEFINITION_RESULTS) break;
      await yieldToExtensionHostIfNeeded(fileIndex + 1, token);
    }

    throwIfCancellationRequested(token);
    return locations;
  });
}

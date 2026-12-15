import * as vscode from "vscode";
import { readTextFile } from "./fsText";
import { CACHE_TTL_MS, MAX_SEARCH_RESULTS, SCAN_LINE_CANCELLATION_INTERVAL } from "./constants";
import { getScanMaxFileSizeBytes } from "./settings";
import { styleLanguage } from "./styleSelectors";
import { scanExtendUsagesInDocument } from "./placeholderSyntax";
import { normalizeFsPath } from "./viteWorkspaceAliases";
import {
  findWorkspaceFiles,
  runDedupedCancellableScan,
  scanCacheKey,
  throwIfCancellationRequested,
  WorkspaceScanOptions,
  yieldToExtensionHostIfNeeded,
} from "./scan";

export type ExtendRef = {
  uri: vscode.Uri;
  pos: vscode.Position;
  containerText: string | null;
  containerLine: number | null;
};

type ExtendRefsCacheEntry2 = { ts: number; refs: ExtendRef[] };
const extendRefsCache2 = new Map<string, ExtendRefsCacheEntry2>();

export function clearExtendRefsCache(): number {
  const size = extendRefsCache2.size;
  extendRefsCache2.clear();
  return size;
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

function scanExtendRefsInText(
  uri: vscode.Uri,
  text: string,
  placeholderName: string,
  token?: vscode.CancellationToken
): ExtendRef[] {
  const checkCancel = () => {
    throwIfCancellationRequested(token);
  };
  const matches = scanExtendUsagesInDocument(text, styleLanguage("", uri.fsPath), placeholderName, checkCancel);
  return matches.slice(0, MAX_SEARCH_RESULTS).map((occ) => ({
    uri,
    pos: new vscode.Position(occ.line, occ.startCh),
    containerText: occ.containerText,
    containerLine: occ.containerLine,
  }));
}

export async function findExtendReferences(
  placeholderName: string,
  options: WorkspaceScanOptions = {}
): Promise<ExtendRef[]> {
  const key = scanCacheKey("extend-refs", placeholderName, options);
  const cached = extendRefsCache2.get(key);
  const now = Date.now();
  if (cached && now - cached.ts < CACHE_TTL_MS) return cached.refs;

  return runDedupedCancellableScan(key, options, async (token) => {
    const refs: ExtendRef[] = [];
    const files = await findWorkspaceFiles("**/*.{scss,sass,svelte,vue}", { ...options, token });

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      if (fileIndex % SCAN_LINE_CANCELLATION_INTERVAL === 0) throwIfCancellationRequested(token);
      const file = files[fileIndex];
      const openText = findOpenDocumentText(file);
      const text = openText !== undefined ? openText : await readTextFile(file, { token });
      if (!text) continue;
      if (!text.includes("@extend") || !text.includes(`%${placeholderName}`)) continue;

      const found = scanExtendRefsInText(file, text, placeholderName, token);
      for (const r of found) {
        refs.push(r);
        if (refs.length >= MAX_SEARCH_RESULTS) break;
      }
      if (refs.length >= MAX_SEARCH_RESULTS) break;
      await yieldToExtensionHostIfNeeded(fileIndex + 1, token);
    }

    throwIfCancellationRequested(token);
    extendRefsCache2.set(key, { ts: now, refs });
    return refs;
  });
}

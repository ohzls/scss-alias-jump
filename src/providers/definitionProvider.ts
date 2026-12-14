import * as vscode from "vscode";
import { EXTEND_PLACEHOLDER_RE, SEARCH_TIMEOUT_MS } from "../constants";
import { getAliases, isDebugLoggingEnabled } from "../settings";
import { importAtCursor } from "../sassImports";
import { getDocFsPath } from "../docPath";
import { resolveSassPathCached } from "../sassResolve";
import { resolveSassAliasToAbsolute } from "../aliasResolve";
import {
  getNamespacedVarRefUnderCursor,
  parseUseNamespaceMap,
  getCssClassUnderCursor,
  getAmpSegmentUnderCursor,
  getCssModuleClassUnderCursor,
} from "../cursorTokens";
import { getTemplateClassAtOffset } from "../cssModuleReferences";
import { findPlaceholderDefinitions } from "../placeholders";
import { findVariableDefinitionInModule, resolveSassModuleFromUse } from "../sassModule";
import { debug as dbg } from "../output";
import { cssModuleSource, findClassDefinitionInDocument, findClassDefinitionInWorkspace, findClassUsages, findNestedClassUsages } from "../classUsage";
import { parseScssVariables } from "../scssVariables";
import { inferCssClassNameAtLine } from "../cssInference";
import { styleClassAtCursor, styleLanguage } from "../styleSelectors";
import { splitLines } from "../strings";
import { findCssModuleImport, findCssModuleImportVars, resolveCssModulePath } from "../cssModules";
import { isCancellationError } from "../scan";

export class ScssAliasDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private out: vscode.OutputChannel) {}

  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.Definition | vscode.DefinitionLink[] | null> {
    const debug = isDebugLoggingEnabled(document.uri);
    if (token.isCancellationRequested) return null;

    const docFsPath = getDocFsPath(document);
    if (!docFsPath) {
      const line = document.lineAt(position.line).text;
      if (line.includes("@use") || line.includes("@forward") || line.includes("@import")) {
        if (debug) {
          dbg(
            this.out,
            `[miss-doc] cannot determine fsPath (scheme=${document.uri.scheme}, fileName="${document.fileName}")`,
            document.uri
          );
        }
      }
      return null;
    }

    const line = document.lineAt(position.line).text;

    // 0a) React/TypeScript CSS Modules → SCSS definition jump (styles.fileItem → .fileItem)
    if (document.languageId === "typescript" || document.languageId === "typescriptreact" || 
        document.languageId === "javascript" || document.languageId === "javascriptreact") {
      
      if (debug) {
        dbg(
          this.out,
          `[css-module-check] languageId=${document.languageId}, line="${line}", char=${position.character}`,
          document.uri
        );
      }
      
      const text = document.getText();
      const cssModuleImportVars = findCssModuleImportVars(text);
      const cssModuleRef = getCssModuleClassUnderCursor(document, position, cssModuleImportVars);
      
      if (debug && !cssModuleRef) {
        dbg(
          this.out,
          `[css-module-check] getCssModuleClassUnderCursor returned null`,
          document.uri
        );
      }
      
      if (cssModuleRef) {
        if (debug) {
          dbg(
            this.out,
            `[css-module] Clicked on ${cssModuleRef.importVar}.${cssModuleRef.className}`,
            document.uri
          );
        }

        // Find the CSS Module import path
        const importPath = findCssModuleImport(text, cssModuleRef.importVar);
        
        if (importPath) {
          if (debug) {
            dbg(
              this.out,
              `[css-module] Found import: ${cssModuleRef.importVar} from "${importPath}"`,
              document.uri
            );
          }

          // Resolve to absolute path
          const docFsPath = getDocFsPath(document);
          if (docFsPath) {
            const scssFilePath = await resolveCssModulePath(
              importPath,
              docFsPath,
              getAliases(document.uri),
              document.uri,
              token
            );
            
            if (scssFilePath) {
              if (debug) {
                dbg(
                  this.out,
                  `[css-module] Resolved to: ${scssFilePath}`,
                  document.uri
                );
              }

              // Open the SCSS file and find the class definition
              const scssUri = vscode.Uri.file(scssFilePath);
              const scssDoc = await vscode.workspace.openTextDocument(scssUri);
              const location = await findClassDefinitionInDocument(cssModuleRef.className, scssDoc);
              
              if (location) {
                if (debug) {
                  dbg(
                    this.out,
                    `[hit] Found .${cssModuleRef.className} in ${scssFilePath}`,
                    document.uri
                  );
                }
                return location;
              }

              if (debug) {
                dbg(
                  this.out,
                  `[miss] .${cssModuleRef.className} not found in ${scssFilePath}`,
                  document.uri
                );
              }
              return null;
            }
          }
        }
      }
    }

    // 0b) A selector's own span determines the reverse lookup.
    const style = styleClassAtCursor(
      document.getText(), styleLanguage(document.languageId, docFsPath), position.line, position.character
    );
    let inferredClassName = style?.className ?? null;
    if (style?.indentedSass && (getAmpSegmentUnderCursor(document, position) || getCssClassUnderCursor(document, position))) {
      const text = document.getText();
      inferredClassName = inferCssClassNameAtLine(splitLines(text), position.line, parseScssVariables(text));
    }
    const nestedClass = style?.nestedClass;
    if (inferredClassName || nestedClass) {
      const options = {
        forUri: document.uri,
        moduleUri: cssModuleSource(document.uri),
        token,
        timeoutMs: SEARCH_TIMEOUT_MS,
      };
      const selector = nestedClass ? `&${nestedClass.suffix}` : `.${inferredClassName}`;
      const lookup = nestedClass ? findNestedClassUsages(nestedClass, {
        ...options,
        selectorKey: JSON.stringify([document.uri.toString(), document.version, position.line, position.character]),
      }) : findClassUsages(inferredClassName!, options);
      const usages = await lookup.catch((error) => {
        if (isCancellationError(error)) return [];
        throw error;
      });
      if (usages.length > 0) {
        if (debug) dbg(this.out, `[hit] Found ${usages.length} usages of ${selector}`, document.uri);
        const locations = usages.map((usage) => new vscode.Location(usage.uri, usage.pos));
        return locations.length === 1 ? locations[0] : locations;
      }
      if (debug) dbg(this.out, `[miss] No usages found for ${selector}`, document.uri);
    }

    // 0c) Template class attribute jump (Vue/Svelte)
    if (document.languageId === "vue" || document.languageId === "svelte") {
      const classMatch = getTemplateClassAtOffset(
        document.getText(),
        document.languageId === "svelte" ? ".svelte" : ".vue",
        document.offsetAt(position)
      );
      if (classMatch) {
        if (debug) {
          dbg(
            this.out,
            `[class] Vue/Svelte template class="${classMatch}" at line ${position.line + 1}`,
            document.uri
          );
        }

        // First, try to find in the same document (for SFC with <style> block)
        const localDef = await findClassDefinitionInDocument(classMatch, document, token, "template");
        if (localDef) {
          if (debug) dbg(this.out, `[hit] class "${classMatch}" found in same document`, document.uri);
          return localDef;
        }

        // Then search in workspace
        const workspaceDefs = await findClassDefinitionInWorkspace(classMatch, {
          forUri: document.uri,
          token,
          timeoutMs: SEARCH_TIMEOUT_MS,
        }).catch((error) => {
          if (isCancellationError(error)) return [];
          throw error;
        });
        if (workspaceDefs.length > 0) {
          if (debug) {
            dbg(
              this.out,
              `[hit] class "${classMatch}" found in workspace (${workspaceDefs.length} locations)`,
              document.uri
            );
          }
          return workspaceDefs.length === 1 ? workspaceDefs[0] : workspaceDefs;
        }

        if (debug) dbg(this.out, `[miss] class "${classMatch}" not found`, document.uri);
      }
    }

    // 1) namespace.$var jump
    const varRef = getNamespacedVarRefUnderCursor(document, position);
    if (varRef) {
      if (token.isCancellationRequested) return null;
      const uses = parseUseNamespaceMap(document.getText());
      const importPath = uses.get(varRef.namespace);
      if (!importPath) return null;

      const moduleUri = await resolveSassModuleFromUse(importPath, document, token).catch((error) => {
        if (isCancellationError(error)) return null;
        throw error;
      });
      if (token.isCancellationRequested) return null;
      if (!moduleUri) return null;

      const loc =
        (await findVariableDefinitionInModule(moduleUri, varRef.varName, new Set(), token).catch((error) => {
          if (isCancellationError(error)) return null;
          throw error;
        })) ??
        new vscode.Location(moduleUri, new vscode.Position(0, 0));
      return loc;
    }

    // 1) @extend %placeholder jump
    EXTEND_PLACEHOLDER_RE.lastIndex = 0;
    let em: RegExpExecArray | null;
    while ((em = EXTEND_PLACEHOLDER_RE.exec(line))) {
      const placeholder = em[1];
      const tok = `%${placeholder}`;
      const startIdx = em.index + em[0].indexOf(tok);
      const endIdx = startIdx + tok.length;

      if (position.character >= startIdx && position.character <= endIdx) {
        const locs = await findPlaceholderDefinitions(placeholder, document.uri, this.out, {
          token,
          timeoutMs: SEARCH_TIMEOUT_MS,
        }).catch((error) => {
          if (isCancellationError(error)) return [];
          throw error;
        });
        if (locs.length === 0) return null;
        return locs.length === 1 ? locs[0] : locs;
      }
    }

    // 2) @use/@forward/@import path jump
    if (token.isCancellationRequested) return null;
    const span = importAtCursor(document, docFsPath, position, token);
    if (!span) return null;
    const { importPath, startIdx, endIdx } = span;

    if (debug) {
      dbg(
        this.out,
        `[use] from=${docFsPath} uri=${document.uri.scheme} line=${position.line + 1} char=${position.character} path="${importPath}" (range: ${startIdx}-${endIdx})`,
        document.uri
      );
    }

    const aliases = getAliases(document.uri);
    const abs = await resolveSassAliasToAbsolute(importPath, docFsPath, aliases, document.uri, token);
    if (!abs) {
      if (debug) dbg(this.out, `[miss] @use "${importPath}" (no alias/relative match)`, document.uri);
      return null;
    }

    const resolved = await resolveSassPathCached(abs);
    if (!resolved) {
      if (debug) {
        dbg(
          this.out,
          `[miss] @use "${importPath}" -> ${abs} (no candidate file found)`,
          document.uri
        );
      }
      return null;
    }

    const uri = vscode.Uri.file(resolved);
    if (debug) dbg(this.out, `[hit] @use "${importPath}" -> ${resolved}`, document.uri);

    const defLink: vscode.DefinitionLink = {
      targetUri: uri,
      targetRange: new vscode.Range(0, 0, 0, 0),
      targetSelectionRange: new vscode.Range(0, 0, 0, 0),
      originSelectionRange: new vscode.Range(position.line, startIdx, position.line, endIdx),
    };

    if (debug) {
      dbg(
        this.out,
        `[ret] @use -> DefinitionLink (${uri.fsPath}) with originRange: line=${position.line + 1}, chars=${startIdx}-${endIdx}`,
        document.uri
      );
    }

    return [defLink];
  }
}

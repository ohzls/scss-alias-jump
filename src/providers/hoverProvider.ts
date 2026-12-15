import * as path from "path";
import * as vscode from "vscode";
import { SHOW_CLASS_USAGES_CMD, SHOW_PLACEHOLDER_EXTENDS_CMD, OPEN_LOCATION_CMD, SEARCH_TIMEOUT_MS } from "../constants";
import { getDocFsPath } from "../docPath";
import { isHoverWorkspaceScanEnabled } from "../settings";
import { splitLines, formatFileLocation } from "../strings";
import { parseScssVariables } from "../scssVariables";
import {
  getAmpSegmentUnderCursor,
  getCssClassUnderCursor,
  getNamespacedVarRefUnderCursor,
  parseUseNamespaceMap,
} from "../cursorTokens";
import { inferCssClassNameAtLine } from "../cssInference";
import { styleClassAtCursor, styleLanguage } from "../styleSelectors";
import { cssModuleSource, findClassUsages, findNestedClassUsages } from "../classUsage";
import { findExtendReferences } from "../extendRefs";
import { isCancellationError } from "../scan";
import { inferPlaceholderNamesAtPosition } from "../placeholders";
import { findVariableDefinitionInModule, resolveSassModuleFromUse } from "../sassModule";

export class ScssAliasHoverProvider implements vscode.HoverProvider {
  // NOTE: currently no logging/output needed here; keep constructor empty for future extension.
  constructor() {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.Hover | null> {
    const docFsPath = getDocFsPath(document);
    if (!docFsPath) return null;
    if (token.isCancellationRequested) return null;

    // Sass module variable hover: namespace.$var
    {
      const varRef = getNamespacedVarRefUnderCursor(document, position);
      if (varRef) {
        if (token.isCancellationRequested) return null;
        const uses = parseUseNamespaceMap(document.getText());
        const importPath = uses.get(varRef.namespace);
        if (importPath) {
          const moduleUri = await resolveSassModuleFromUse(importPath, document, token).catch((error) => {
            if (isCancellationError(error)) return null;
            throw error;
          });
          if (token.isCancellationRequested) return null;
          if (moduleUri) {
            const loc =
              (await findVariableDefinitionInModule(moduleUri, varRef.varName, new Set(), token).catch((error) => {
                if (isCancellationError(error)) return null;
                throw error;
              })) ??
              new vscode.Location(moduleUri, new vscode.Position(0, 0));

            const md = new vscode.MarkdownString();
            md.isTrusted = true;
            md.appendMarkdown(`**${varRef.namespace}.$${varRef.varName}**\n\n`);

            const openArgs = [loc.uri.toString(), loc.range.start.line, loc.range.start.character];
            const openUri = vscode.Uri.parse(
              `command:${OPEN_LOCATION_CMD}?${encodeURIComponent(JSON.stringify(openArgs))}`
            );
            md.appendMarkdown(`[Go to definition](${openUri.toString()})\n\n`);
            md.appendMarkdown(`- module: \`${moduleUri.fsPath}\`\n`);
            md.appendMarkdown(`- line: ${loc.range.start.line + 1}\n`);

            return new vscode.Hover(md);
          }
        }
      }
    }

    const text = document.getText();
    const lines = splitLines(text);
    const variables = parseScssVariables(text);

    // CSS class usage hover
    {
      const style = styleClassAtCursor(text, styleLanguage(document.languageId, docFsPath), position.line, position.character);
      let className = style?.className ?? null;
      if (style?.indentedSass && !document.lineAt(position.line).text.includes("@extend")) {
        const direct = getCssClassUnderCursor(document, position);
        const amp = getAmpSegmentUnderCursor(document, position);
        className = direct?.className ?? (amp ? inferCssClassNameAtLine(lines, position.line, variables) : null);
      }

      const nestedClass = style?.nestedClass;
      if (className || nestedClass) {
        if (!isHoverWorkspaceScanEnabled(document.uri)) return null;
        if (token.isCancellationRequested) return null;
        const nestedRefs = nestedClass ? await findNestedClassUsages(nestedClass, {
          forUri: document.uri,
          moduleUri: cssModuleSource(document.uri),
          token,
          timeoutMs: SEARCH_TIMEOUT_MS,
          selectorKey: JSON.stringify([document.uri.toString(), document.version, position.line, position.character]),
        }).catch(() => []) : undefined;
        const refs = nestedRefs ?? await findClassUsages(className!, {
          forUri: document.uri,
          moduleUri: cssModuleSource(document.uri),
          token,
          timeoutMs: SEARCH_TIMEOUT_MS,
        }).catch(() => []);
        if (token.isCancellationRequested) return null;
        const matchedNames = new Set(nestedRefs?.map(ref => ref.className));
        const selector = nestedClass
          ? matchedNames.size === 1 ? `.${matchedNames.values().next().value}` : `&${nestedClass.suffix}`
          : `.${className}`;
        const md = new vscode.MarkdownString();
        md.isTrusted = true;
        md.appendMarkdown(`**${selector}**\n\n`);
        md.appendMarkdown(`class usages in workspace: **${refs.length}**\n\n`);

        const showAllArgs = nestedClass
          ? [document.uri.toString(), `&${nestedClass.suffix}`, position.line, position.character, document.version]
          : [document.uri.toString(), className];
        const showAllUri = vscode.Uri.parse(
          `command:${SHOW_CLASS_USAGES_CMD}?${encodeURIComponent(JSON.stringify(showAllArgs))}`
        );
        md.appendMarkdown(`[Show all usages](${showAllUri.toString()})\n\n`);

        const top = refs.slice(0, 8);
        if (top.length > 0) {
          md.appendMarkdown(`**Top matches**\n\n`);
          for (const r of top) {
            const openArgs = [r.uri.toString(), r.pos.line, r.pos.character];
            const openUri = vscode.Uri.parse(
              `command:${OPEN_LOCATION_CMD}?${encodeURIComponent(JSON.stringify(openArgs))}`
            );
            const hint = r.hint ? `\`${r.hint}\` — ` : "";
            md.appendMarkdown(
              `- ${hint}[${formatFileLocation(r.uri, r.pos.line)}](${openUri.toString()})\n`
            );
          }
          if (refs.length > top.length) md.appendMarkdown(`\n… and ${refs.length - top.length} more\n`);
        }

        return new vscode.Hover(md);
      }
    }

    // %placeholder hover
    if (!isHoverWorkspaceScanEnabled(document.uri)) return null;
    if (token.isCancellationRequested) return null;

    const names = await inferPlaceholderNamesAtPosition(document, position, {
      token,
      timeoutMs: SEARCH_TIMEOUT_MS,
    }).catch((error) => {
      if (isCancellationError(error)) return [];
      return [];
    });
    if (names.length === 0) return null;
    if (token.isCancellationRequested) return null;

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    for (let idx = 0; idx < names.length; idx++) {
      const name = names[idx];
      if (token.isCancellationRequested) return null;
      const refs = await findExtendReferences(name, { forUri: document.uri, token, timeoutMs: SEARCH_TIMEOUT_MS }).catch((error) => {
        if (isCancellationError(error)) return [];
        return [];
      });
      if (idx > 0) md.appendMarkdown(`\n\n---\n\n`);
      md.appendMarkdown(`**%${name}**\n\n`);
      md.appendMarkdown(`@extend references in workspace: **${refs.length}**\n\n`);

      const showAllArgs = [document.uri.toString(), name];
      const showAllUri = vscode.Uri.parse(
        `command:${SHOW_PLACEHOLDER_EXTENDS_CMD}?${encodeURIComponent(JSON.stringify(showAllArgs))}`
      );
      md.appendMarkdown(`[Show all references](${showAllUri.toString()})\n\n`);

      const top = refs.slice(0, 8);
      if (top.length > 0) {
        md.appendMarkdown(`**Top matches**\n\n`);
        for (const r of top) {
          const openArgs = [r.uri.toString(), r.pos.line, r.pos.character];
          const openUri = vscode.Uri.parse(
            `command:${OPEN_LOCATION_CMD}?${encodeURIComponent(JSON.stringify(openArgs))}`
          );
          const sanitizedContainer = r.containerText ? r.containerText.replace(/[\r\n`]+/g, " ").trim() : "";
          const container = sanitizedContainer.length > 0 ? `\`${sanitizedContainer}\` — ` : "";
          md.appendMarkdown(
            `- ${container}[${formatFileLocation(r.uri, r.pos.line)}](${openUri.toString()})\n`
          );
        }
        if (refs.length > top.length) md.appendMarkdown(`\n… and ${refs.length - top.length} more\n`);
      }
    }

    return new vscode.Hover(md);
  }
}

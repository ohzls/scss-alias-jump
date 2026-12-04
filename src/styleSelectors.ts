import * as path from "path";
import { collectCssClassSelectors } from "./cssInference";
import { parseScssVariables } from "./scssVariables";
import { splitLines } from "./strings";

type StyleLanguage = "scss" | "sass" | "css";

type StyleRegion = {
  text: string;
  language: StyleLanguage;
  line: number;
  column: number;
  componentScoped?: boolean;
};

function extensionLanguage(fileName: string): string {
  return path.extname(fileName).slice(1).toLowerCase();
}

export function styleLanguage(languageId: string, fileName: string): string {
  return languageId === "plaintext" || !languageId ? extensionLanguage(fileName) : languageId;
}

function isStyleLanguage(language: string): language is StyleLanguage {
  return language === "scss" || language === "sass" || language === "css";
}

function styleAttributes(source: string): Map<string, string> {
  const attributes = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
  const found = new Map<string, string>();
  for (const attribute of source.matchAll(attributes)) {
    const name = attribute[1].toLowerCase();
    if (!found.has(name)) found.set(name, attribute[2] ?? attribute[3] ?? attribute[4] ?? "");
  }
  return found;
}

export function styleRegions(text: string, language: string): StyleRegion[] {
  if (isStyleLanguage(language)) {
    return [{ text, language, line: 0, column: 0 }];
  }
  if (language !== "vue" && language !== "svelte") return [];

  const regions: StyleRegion[] = [];
  // Consume whole tags and HTML comments so a quoted attribute cannot start a style block.
  const markup = /<!--[\s\S]*?(?:-->|$)|<(\/?)([A-Za-z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^<>"'])*)>/g;
  let match: RegExpExecArray | null;
  let templateDepth = 0;
  while ((match = markup.exec(text))) {
    const name = match[2]?.toLowerCase();
    const selfClosing = match[3]?.trimEnd().endsWith("/");
    if (language === "vue" && name === "template") {
      if (match[1]) templateDepth = Math.max(0, templateDepth - 1);
      else if (!selfClosing) templateDepth++;
    }
    if (match[1] || selfClosing || (name !== "style" && name !== "script")) continue;
    const start = markup.lastIndex;
    const close = new RegExp("</" + name + "\\s*>", "ig");
    close.lastIndex = start;
    const end = close.exec(text);
    if (!end) break;
    markup.lastIndex = close.lastIndex;
    if (name !== "style" || templateDepth > 0) continue;

    const attributes = styleAttributes(match[3]);
    const style = (attributes.get("lang") || "css").toLowerCase();
    if (!isStyleLanguage(style)) continue;
    const before = splitLines(text.slice(0, start));
    regions.push({
      text: text.slice(start, end.index),
      language: style,
      line: before.length - 1,
      column: before[before.length - 1].length,
      componentScoped: language === "svelte" || attributes.has("scoped") || attributes.has("module"),
    });
  }
  return regions;
}

export function styleClassAtCursor(
  text: string, language: string, line: number, character: number
): { className: string | null; indentedSass: boolean } | null {
  for (const region of styleRegions(text, language)) {
    const regionLine = line - region.line;
    if (regionLine < 0) break;
    const lines = splitLines(region.text);
    const column = character - (regionLine === 0 ? region.column : 0);
    const currentLine = lines[regionLine];
    if (currentLine === undefined || column < 0 || column >= currentLine.length) continue;
    if (region.language === "sass") return { className: null, indentedSass: true };
    const selectors = collectCssClassSelectors(lines, parseScssVariables(region.text));
    const hit = selectors.find((item) => item.line === regionLine && item.start <= column && column < item.end);
    return { className: hit?.className ?? null, indentedSass: false };
  }
  return null;
}

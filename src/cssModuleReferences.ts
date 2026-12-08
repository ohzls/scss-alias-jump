import { classNamesInBoundExpression, classNamesInValue, type TemplateClassName } from "./cursorTokens";

type Token = { value: string; offset: number; string?: true };
type CodeSection = {
  text: string;
  offset: number;
  template?: true;
  staticClass?: true;
  boundClass?: true;
  directiveClass?: true;
};
type ModuleImport = { name: string; path: string };
type ModuleReference = { name: string; className: string; offset: number };

const STYLE_IMPORT = /(?:\.module(?:\.(?:scss|sass|css))?|\.(?:scss|sass|css))$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function tokenize(text: string, jsx = false, jsxSections?: CodeSection[]): Token[] {
  const items: Token[] = [];
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*(?:"|(?=\r|\n|$))|'(?:\\[\s\S]|[^'\\\r\n])*(?:'|(?=\r|\n|$))|[A-Za-z_$][\w$]*|\?\.|=>|\.\.\.|[^\s]/g;
  const expressionStarts = new Set(["=", "(", "[", "{", ",", ":", ";", "return", "=>", "!"]);
  const jsxTags = /<\/?([A-Za-z][\w.:-]*)?(?=[\s/>])/y;

  function interpolation(open: number, depth: number): number {
    items.push({ value: "{", offset: open });
    return script(open + 1, depth + 1, true);
  }

  function template(start: number, depth: number): number {
    items.push({ value: "(", offset: start });
    for (let i = start + 1; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === "\x60") {
        items.push({ value: ")", offset: i });
        return i + 1;
      } else if (text[i] === "$" && text[i + 1] === "{" && depth < 64) {
        i = interpolation(i + 1, depth) - 1;
      }
    }
    return text.length;
  }

  // JSX has separate markup and JavaScript regions. Only feed the latter to
  // the binding walk, keeping each expression's absolute offset.
  let jsxRejectedBefore = 0;
  function element(start: number, depth: number): number | undefined {
    const before = items.length;
    const beforeSections = jsxSections?.length ?? 0;
    items.push({ value: "(", offset: start });
    const stack: string[] = [];
    let i = start;
    while (i < text.length) {
      if (text[i] === "{") {
        i = interpolation(i, depth);
        continue;
      }
      if (text[i] !== "<") {
        i++;
        continue;
      }
      jsxTags.lastIndex = i;
      const tag = jsxTags.exec(text);
      if (!tag) break;
      const closing = text[i + 1] === "/";
      const name = tag[1] ?? "";
      i = jsxTags.lastIndex;
      while (i < text.length && text[i] !== ">") {
        if (text[i] === "'" || text[i] === '"') {
          const quote = text[i++];
          while (i < text.length && text[i] !== quote) i++;
          i++;
        } else if (text[i] === "{") {
          i = interpolation(i, depth);
        } else if (text[i] === "<") {
          break;
        } else if (/[A-Za-z_$]/.test(text[i])) {
          const nameStart = i;
          while (i < text.length && /[\w$:-]/.test(text[i])) i++;
          const attrName = text.slice(nameStart, i);
          let j = i;
          while (j < text.length && /\s/.test(text[j])) j++;
          if (text[j] === "=") {
            j++;
            while (j < text.length && /\s/.test(text[j])) j++;
            if (text[j] === "'" || text[j] === '"') {
              const quote = text[j++];
              const valueStart = j;
              while (j < text.length && text[j] !== quote) j++;
              if (!closing && jsxSections && (attrName === "className" || attrName === "class")) {
                jsxSections.push({ text: text.slice(valueStart, j), offset: valueStart, template: true, staticClass: true });
              }
              i = j < text.length ? j + 1 : j;
              continue;
            }
            if (text[j] === "{") {
              const openBrace = j;
              i = interpolation(j, depth);
              const closeEnd = text[i - 1] === "}" ? i - 1 : i;
              if (!closing && jsxSections && (attrName === "className" || attrName === "class")) {
                jsxSections.push({
                  text: text.slice(openBrace + 1, closeEnd),
                  offset: openBrace + 1,
                  template: true,
                  boundClass: true,
                });
              }
              continue;
            }
            i = j;
          }
        } else {
          i++;
        }
      }
      if (text[i] !== ">") break;
      if (closing) {
        if (stack.pop() !== name) break;
      } else if (text[i - 1] !== "/") stack.push(name);
      if (!stack.length) {
        items.push({ value: ")", offset: i });
        return i + 1;
      }
      i++;
    }
    items.length = before;
    if (jsxSections) jsxSections.length = beforeSections;
    // Rejected TSX lookalikes (including generic parameters) must not lead to
    // repeated scans of the same malformed markup.
    jsxRejectedBefore = i;
    return undefined;
  }

  function script(start: number, depth = 0, stopAtBrace = false): number {
    let braces = 0;
    tokens.lastIndex = start;
    let match: RegExpExecArray | null;
    while ((match = tokens.exec(text))) {
      const value = match[0];
      const previous = items.at(-1)?.value;
      if (value.startsWith("//") || value.startsWith("/*")) continue;
      if (value === "\x60") {
        tokens.lastIndex = template(match.index, depth);
        continue;
      }
      if (jsx && value === "<" && text[match.index + 1] !== "/" && depth < 64
        && match.index >= jsxRejectedBefore && (previous === undefined || expressionStarts.has(previous))) {
        const end = element(match.index, depth);
        tokens.lastIndex = end ?? match.index + 1;
        if (end !== undefined) continue;
      }
      if (value === "/" && (previous === undefined || expressionStarts.has(previous))) {
        const literal = /\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/iy;
        literal.lastIndex = match.index;
        if (literal.exec(text)) {
          tokens.lastIndex = literal.lastIndex;
          items.push({ value: "/", offset: match.index, string: true });
          continue;
        }
      }
      items.push({ value, offset: match.index, ...(/^[\'"]/.test(value) ? { string: true as const } : {}) });
      if (value === "{") braces++;
      else if (value === "}") {
        if (stopAtBrace && braces === 0) return tokens.lastIndex;
        braces--;
      }
    }
    return text.length;
  }
  script(0);
  return items;
}

function literal(token?: Token): string | undefined {
  if (!token?.string || token.value.length < 2 || !/^[\'"]/.test(token.value)
    || token.value[0] !== token.value.at(-1)) return undefined;
  return token.value.slice(1, -1);
}

function moduleImports(tokens: Token[]): ModuleImport[] {
  const imports: ModuleImport[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "import" || tokens[i - 1]?.value === ".") continue;
    const binding = tokens[i + 1]?.value === "*" && tokens[i + 2]?.value === "as" ? i + 3 : i + 1;
    const name = tokens[binding]?.value;
    if (!name || !IDENTIFIER.test(name) || tokens[binding + 1]?.value !== "from") continue;
    const path = literal(tokens[binding + 2]);
    if (path && STYLE_IMPORT.test(path)) imports.push({ name, path });
  }
  return imports;
}

function structure(tokens: Token[]) {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  const braces: number[] = [];
  const parens: number[] = [];
  const enclosingBrace: Array<number | undefined> = [];
  const enclosingParen: Array<number | undefined> = [];
  const closes: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    enclosingBrace[i] = braces.at(-1);
    enclosingParen[i] = parens.at(-1);
    if (value === "(" || value === "[" || value === "{") {
      stack.push(i);
      if (value === "{") braces.push(i);
      if (value === "(") parens.push(i);
    } else if (closes[value] && tokens[stack.at(-1) ?? -1]?.value === closes[value]) {
      const start = stack.pop()!;
      pairs.set(start, i);
      pairs.set(i, start);
      if (value === "}") braces.pop();
      if (value === ")") parens.pop();
    }
  }

  const expressionEnds = Array<number>(tokens.length + 1).fill(tokens.length);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const pair = pairs.get(i);
    expressionEnds[i] = pair !== undefined && pair > i ? expressionEnds[pair + 1]
      : /^[,;}\])]/.test(tokens[i].value) ? i : expressionEnds[i + 1];
  }
  return { pairs, enclosingBrace, enclosingParen, expressionEnds };
}

function shadowedBindings(tokens: Token[], names: Set<string>): Map<string, Array<[number, number]>> {
  const shadows = new Map<string, Array<[number, number]>>();
  const { pairs, enclosingBrace, enclosingParen, expressionEnds } = structure(tokens);
  const functionBodies = new Set<number>();
  const add = (name: string, start: number, end: number) => {
    if (!names.has(name)) return;
    const ranges = shadows.get(name) ?? [];
    ranges.push([start, end]);
    shadows.set(name, ranges);
  };

  // Parameters are bindings in the function body, not in enclosing code. Capture
  // destructured bindings as well as simple (possibly typed) parameters.
  function addBinding(start: number, end: number, scopeStart: number, scopeEnd: number) {
    const first = tokens[start]?.value;
    if (first === "..." && start + 1 < end) {
      addBinding(start + 1, end, scopeStart, scopeEnd);
    } else if ((first === "{" || first === "[") && pairs.has(start)) {
      const close = Math.min(end, pairs.get(start)!);
      for (let i = start + 1; i < close;) {
        const next = expressionEnds[i];
        const entryEnd = Math.min(next, close);
        if (tokens[i]?.value !== ",") {
          const value = first === "{" && tokens[i + 1]?.value === ":" ? i + 2 : i;
          addBinding(value, entryEnd, scopeStart, scopeEnd);
        }
        i = entryEnd + 1;
      }
    } else if (first && start < end && IDENTIFIER.test(first)) {
      add(first, scopeStart, scopeEnd);
    }
  }

  function addParameters(start: number, end: number, body: number) {
    const block = tokens[body]?.value === "{";
    const bodyEnd = block ? (pairs.get(body) ?? tokens.length) : expressionEnds[body] ?? tokens.length;
    if (block) functionBodies.add(body);
    for (let i = start; i < end;) {
      const next = Math.min(expressionEnds[i], end);
      addBinding(i, next, start, bodyEnd);
      i = next + 1;
    }
  }

  const objectContexts = new Set(["=", "(", "[", ",", ":", "return"]);
  const methodContainers = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value === "class") {
      let body = i + 1;
      if (IDENTIFIER.test(tokens[body]?.value ?? "") && tokens[body]?.value !== "extends") body++;
      if (tokens[body]?.value === "extends") {
        body++;
        while (IDENTIFIER.test(tokens[body]?.value ?? "") || tokens[body]?.value === ".") body++;
      }
      if (tokens[body]?.value === "{") methodContainers.add(body);
    } else if (tokens[i].value === "{" && objectContexts.has(tokens[i - 1]?.value)) {
      methodContainers.add(i);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (value === "=>") {
      const end = tokens[i - 1]?.value === ")" ? i - 1 : undefined;
      const start = end === undefined ? undefined : pairs.get(end);
      if (start !== undefined) addParameters(start + 1, end!, i + 1);
      else addParameters(i - 1, i, i + 1);
    } else if (value === "function" || value === "catch") {
      let open = i + 1;
      if (tokens[open]?.value === "*") open++;
      const named = IDENTIFIER.test(tokens[open]?.value ?? "") ? tokens[open++]?.value : undefined;
      const end = tokens[open]?.value === "(" ? pairs.get(open) : undefined;
      if (end !== undefined && tokens[end + 1]?.value === "{") {
        addParameters(open + 1, end, end + 1);
        if (named) {
          const before = tokens[i - 1]?.value;
          const braces = enclosingBrace[i];
          const statement = before === undefined || ["{", "}", ";", "async", "export", "default"].includes(before);
          if (statement) add(named, braces ?? 0, (braces === undefined ? undefined : pairs.get(braces)) ?? tokens.length);
          else add(named, open + 1, pairs.get(end + 1) ?? tokens.length);
        }
      }
    } else if (value === "(" && methodContainers.has(enclosingBrace[i] ?? -1)
      && IDENTIFIER.test(tokens[i - 1]?.value ?? "")
      && ["{", "}", ",", ";", "get", "set", "async", "static", "*"].includes(tokens[i - 2]?.value)) {
      const end = pairs.get(i);
      if (end !== undefined && tokens[end + 1]?.value === "{") addParameters(i + 1, end, end + 1);
    }
  }

  const functionScope = new Map<number, number | undefined>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value === "{") {
      const parent = enclosingBrace[i];
      functionScope.set(i, functionBodies.has(i) ? i : parent === undefined ? undefined : functionScope.get(parent));
    }
    const value = tokens[i].value;
    if (
      !["const", "let", "var", "class"].includes(value)
      || [".", "?."].includes(tokens[i - 1]?.value ?? "")
    ) continue;
    let block = enclosingBrace[i];
    if (value === "var" && block !== undefined) block = functionScope.get(block);
    const loopHeader = enclosingParen[i];
    const loopTail = loopHeader === undefined ? undefined : pairs.get(loopHeader);
    const scopedLoop = (value === "let" || value === "const") && loopHeader !== undefined
      && loopTail !== undefined && (tokens[loopHeader - 1]?.value === "for"
        || (tokens[loopHeader - 1]?.value === "await" && tokens[loopHeader - 2]?.value === "for"));
    const body = scopedLoop ? loopTail! + 1 : undefined;
    const scopeStart = body === undefined ? block ?? 0 : loopHeader!;
    const scopeEnd = (body === undefined ? (block === undefined ? undefined : pairs.get(block))
      : tokens[body]?.value === "{" ? pairs.get(body) : expressionEnds[body]) ?? tokens.length;
    for (let binding = i + 1; binding < scopeEnd;) {
      const bindingEnd = expressionEnds[binding];
      addBinding(binding, bindingEnd, scopeStart, scopeEnd);
      if (value === "class" || tokens[bindingEnd]?.value !== ",") break;
      binding = bindingEnd + 1;
    }
  }
  for (const ranges of shadows.values()) ranges.sort((a, b) => a[0] - b[0]);
  return shadows;
}

function referencesInSectionTokens(
  section: CodeSection, tokens: Token[], names: Set<string>, accepts: (className: string) => boolean
): ModuleReference[] {
  const shadows = shadowedBindings(tokens, names);
  const shadowCursor = new Map<string, number>();
  const refs: ModuleReference[] = [];
  for (const [index, token] of tokens.entries()) {
    const receiver = token.value;
    if (token.string || !names.has(receiver) || [".", "?."].includes(tokens[index - 1]?.value ?? "")) continue;
    const ranges = shadows.get(receiver);
    if (ranges) {
      let current = shadowCursor.get(receiver) ?? 0;
      while (current < ranges.length && ranges[current][1] <= index) current++;
      shadowCursor.set(receiver, current);
      if (current < ranges.length && ranges[current][0] <= index) continue;
    }
    const accessor = tokens[index + 1];
    let property: Token | undefined;
    let className: string | undefined;
    if (accessor?.value === "." || accessor?.value === "?.") {
      const next = tokens[index + 2];
      if (next && !next.string && IDENTIFIER.test(next.value)) {
        property = next;
        className = next.value;
      }
    }
    const bracket = accessor?.value === "?." ? index + 2 : index + 1;
    if (tokens[bracket]?.value === "[" && tokens[bracket + 2]?.value === "]") {
      property = tokens[bracket + 1];
      className = literal(property);
    }
    if (property && className !== undefined && accepts(className)) {
      refs.push({ name: receiver, className, offset: section.offset + property.offset + Number(Boolean(property.string)) });
    }
  }
  return refs;
}

function helperCallClasses(section: CodeSection, tokens: Token[]): CodeSection[] {
  if (!tokens.some(t => !t.string && (t.value === "clsx" || t.value === "classnames"))) return [];
  const { pairs } = structure(tokens);
  const sections: CodeSection[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.string || (tok.value !== "clsx" && tok.value !== "classnames")) continue;
    if ([".", "?."].includes(tokens[i - 1]?.value ?? "")) continue;
    if (tokens[i + 1]?.value !== "(") continue;
    const close = pairs.get(i + 1);
    if (close === undefined) continue;
    const start = tokens[i + 1].offset + 1;
    const end = tokens[close].offset;
    sections.push({ text: section.text.slice(start, end), offset: section.offset + start, template: true, boundClass: true });
  }
  return sections;
}

// Keep markup, style blocks and script source distinct. Vue directive arguments
// are JavaScript even though the HTML attribute uses quotes; plain class values
// and string contents are not module references.
function componentSections(text: string, language: string): CodeSection[] {
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([A-Za-z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^<>"'])*)>/g;
  const attributes = /([^\s"'<>/={}]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{)|[^\s"'<>]+))?|(\{)/g;
  const braceTokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[{}]/g;
  const sections: CodeSection[] = [];
  let tag: RegExpExecArray | null;
  let after = 0;
  let templateDepth = 0;
  const addInterpolations = (from: number, to: number) => {
    if (language === ".html") return;
    const content = text.slice(from, to);
    const pattern = language === ".vue" ? /\{\{([\s\S]*?)\}\}/g : /\{([^{}]*)\}/g;
    for (const match of content.matchAll(pattern)) {
      sections.push({ text: match[1], offset: from + match.index! + (language === ".vue" ? 2 : 1), template: true });
    }
  };
  while ((tag = tags.exec(text))) {
    addInterpolations(after, tag.index);
    after = tags.lastIndex;
    const name = tag[2]?.toLowerCase();
    if (!tag[1] && (name === "script" || name === "style") && !tag[3].trimEnd().endsWith("/")) {
      const close = new RegExp("</" + name + "\\s*>", "ig");
      close.lastIndex = tags.lastIndex;
      const end = close.exec(text);
      if (!end) return sections;
      if (name === "script" && language !== ".html") sections.push({ text: text.slice(after, end.index), offset: after });
      tags.lastIndex = after = close.lastIndex;
      continue;
    }
    if (language === ".vue" && name === "template") {
      if (tag[1]) templateDepth = Math.max(0, templateDepth - 1);
      else if (!tag[3].trimEnd().endsWith("/")) templateDepth++;
    }
    if (!name || tag[1] || name === "script" || name === "style") continue;
    const attrs = tag[3];
    const attrsStart = tag.index + tag[0].length - attrs.length - 1;
    if (language === ".svelte") addInterpolations(attrsStart, attrsStart + attrs.length);
    attributes.lastIndex = 0;
    let attr: RegExpExecArray | null;
    while ((attr = attributes.exec(attrs))) {
      if (attr[4] || attr[5]) {
        // Do not mistake a quoted assignment within a Svelte expression or a
        // spread for the start of an HTML attribute.
        const openBrace = attributes.lastIndex;
        braceTokens.lastIndex = openBrace;
        let depth = 1;
        let brace: RegExpExecArray | null;
        while ((brace = braceTokens.exec(attrs))) {
          if (brace[0] === "{") depth++;
          if (brace[0] === "}" && --depth === 0) break;
        }
        const closeBrace = brace ? brace.index : attrs.length;
        if (language === ".svelte") {
          if (attr[1]?.startsWith("class:")) {
            const cls = attr[1].slice("class:".length);
            if (/^[A-Za-z0-9_-]+$/.test(cls)) {
              sections.push({ text: cls, offset: attrsStart + attr.index + "class:".length, template: true, directiveClass: true });
            }
          } else if (attr[1] === "class" && attr[4]) {
            sections.push({ text: attrs.slice(openBrace, closeBrace), offset: attrsStart + openBrace, template: true, boundClass: true });
          }
        }
        attributes.lastIndex = brace ? braceTokens.lastIndex : attrs.length;
        continue;
      }
      const source = attr[2] ?? attr[3];
      if (source === undefined) {
        if (language === ".svelte" && attr[1]?.startsWith("class:")) {
          const cls = attr[1].slice("class:".length);
          if (/^[A-Za-z0-9_-]+$/.test(cls)) {
            sections.push({ text: cls, offset: attrsStart + attr.index + "class:".length, template: true, directiveClass: true });
          }
        }
        continue;
      }
      const open = attr[0].indexOf("=");
      const quote = attr[0].slice(open + 1).search(/["']/) + open + 1;
      const offset = attrsStart + attr.index + quote + 1;
      if (attr[1] === "class" && (language === ".svelte" || language === ".html" || templateDepth > 0)) {
        if (language === ".svelte" && /[{}]/.test(source)) {
          let pos = 0;
          let depth = 0;
          let innerStart = 0;
          braceTokens.lastIndex = 0;
          let brace: RegExpExecArray | null;
          while ((brace = braceTokens.exec(source))) {
            if (brace[0] === "{") {
              if (depth === 0) {
                if (brace.index > pos) {
                  sections.push({ text: source.slice(pos, brace.index), offset: offset + pos, template: true, directiveClass: true });
                }
                innerStart = brace.index + 1;
              }
              depth++;
            } else if (brace[0] === "}" && depth > 0) {
              depth--;
              if (depth === 0) {
                sections.push({ text: source.slice(innerStart, brace.index), offset: offset + innerStart, template: true, boundClass: true });
                pos = brace.index + 1;
              }
            }
          }
          if (pos < source.length && depth === 0) {
            sections.push({ text: source.slice(pos), offset: offset + pos, template: true, directiveClass: true });
          }
        } else {
          sections.push({ text: source, offset, template: true, staticClass: true });
        }
      } else if (language === ".vue" && /^[:@]|^v-/.test(attr[1])) {
        const boundClass = templateDepth > 0 && (attr[1] === ":class" || attr[1] === "v-bind:class");
        sections.push({ text: source, offset, template: true, boundClass: boundClass ? true : undefined });
      }
    }
  }
  addInterpolations(after, text.length);
  return sections;
}

function* templateClassesFromSections(sections: readonly CodeSection[]): Generator<TemplateClassName> {
  for (const section of sections) {
    if (section.staticClass || section.directiveClass) yield* classNamesInValue(section.text, section.offset);
    if (section.boundClass) yield* classNamesInBoundExpression(section.text, section.offset);
  }
}

export function getTemplateClassAtOffset(text: string, extension: string, offset: number): string | null {
  const sections = componentSections(text, extension);
  for (const { className, start, end, inclusiveEnd } of templateClassesFromSections(sections)) {
    if (offset >= start && (offset < end || (inclusiveEnd && offset === end))) return className;
  }
  return null;
}

export function readCssModuleReferences(
  text: string, extension: string, accepts: (className: string) => boolean, includeGlobalTemplates = false
) {
  const markup = extension === ".vue" || extension === ".svelte" || extension === ".html";
  const sections = markup ? componentSections(text, extension) : [{ text, offset: 0 }];
  const jsx = extension === ".tsx" || extension === ".jsx";
  const jsxSections: CodeSection[] = [];
  const tokenized = sections
    .filter(section => !section.staticClass && !section.directiveClass)
    .map(section => ({
      section,
      tokens: tokenize(section.text, jsx, includeGlobalTemplates && jsx && !section.template ? jsxSections : undefined),
    }));
  const imports = tokenized
    .filter(({ section }) => !section.template)
    .flatMap(({ tokens }) => moduleImports(tokens));
  const names = new Set(imports.map(item => item.name));
  if (includeGlobalTemplates && extension === ".vue") names.add("$style");
  const references = names.size === 0 ? [] : tokenized.flatMap(({ section, tokens }) =>
    referencesInSectionTokens(section, tokens, names, accepts));
  // Components without stylesheet imports can still use literal CSS class
  // names. An explicit import makes this a binding-based lookup.
  const staticReferences = includeGlobalTemplates || imports.length || (extension !== ".vue" && extension !== ".svelte") ? [] :
    sections.filter(section => section.staticClass).flatMap(section =>
      [...section.text.matchAll(/\S+/g)].filter(match => accepts(match[0]))
        .map(match => ({ className: match[0], offset: section.offset + match.index! })));
  const templateSections = includeGlobalTemplates ? [
    ...sections.filter(section => section.staticClass || section.boundClass || section.directiveClass),
    ...jsxSections,
    ...tokenized.filter(({ section }) => !section.boundClass).flatMap(({ section, tokens }) => helperCallClasses(section, tokens)),
  ] : [];
  return {
    imports, references, staticReferences,
    templateClasses: includeGlobalTemplates ? templateClassesFromSections(templateSections) : undefined,
  };
}

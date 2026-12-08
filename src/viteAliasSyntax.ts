import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import type * as t from "@babel/types";

// Undefined is a proven non-match. Null means a possible match the static subset cannot resolve.
export type ViteAliasLookup = (specifier: string) => string | null | undefined;
type Binding = "path" | "url" | "vite" | "resolve" | "join" | "fileURLToPath" | "URL" | "defineConfig" | "posix";
type Scope = { bindings: Map<string, Binding>; names: Set<string>; blocked: Set<string> };
const MAX_EXPRESSION_DEPTH = 20;

function unwrap(node: t.Node | null | undefined): t.Node | undefined {
  while (node && (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" ||
    node.type === "TSTypeAssertion" || node.type === "TSNonNullExpression" || node.type === "ParenthesizedExpression")) {
    node = node.expression;
  }
  return node ?? undefined;
}

function literal(node: t.Node | null | undefined): string | undefined {
  const expr = unwrap(node);
  if (expr?.type === "StringLiteral") return expr.value;
  if (expr?.type === "TemplateLiteral" && !expr.expressions.length) return expr.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

function keyName(key: t.Node, computed: boolean): string | undefined {
  if (!computed && key.type === "Identifier") return key.name;
  if (key.type === "NumericLiteral") return String(key.value);
  return literal(key);
}

function member(node: t.Node | undefined, name: string): node is t.MemberExpression {
  return node?.type === "MemberExpression" && keyName(node.property, node.computed) === name;
}

function isProtoSetter(entry: t.ObjectMethod | t.ObjectProperty): boolean {
  return entry.type === "ObjectProperty" && !entry.computed && !entry.shorthand &&
    ((entry.key.type === "Identifier" && entry.key.name === "__proto__") ||
      (entry.key.type === "StringLiteral" && entry.key.value === "__proto__"));
}

function property(obj: t.ObjectExpression, name: string): t.Node | undefined | null {
  let hasProto = false;
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    const entry = obj.properties[i];
    if (entry.type === "SpreadElement") return null;
    if (isProtoSetter(entry)) {
      hasProto = true;
      continue;
    }
    const key = keyName(entry.key, entry.computed);
    if (key === undefined) return null;
    if (key === name) return entry.type === "ObjectProperty" ? entry.value : null;
  }
  return hasProto ? null : undefined;
}

function addNames(node: t.Node | null | undefined, names: Set<string>): void {
  if (!node) return;
  switch (node.type) {
    case "Identifier": names.add(node.name); break;
    case "RestElement": addNames(node.argument, names); break;
    case "AssignmentPattern": addNames(node.left, names); break;
    case "ArrayPattern": for (const item of node.elements) addNames(item, names); break;
    case "ObjectPattern":
      for (const entry of node.properties) addNames(entry.type === "RestElement" ? entry.argument : entry.value, names);
      break;
    case "MemberExpression": addNames(node.object, names); break;
    default: break;
  }
}

function isNode(value: unknown): value is t.Node {
  return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

// Each walk covers one owned scope. A nested callback's returns or parameters do not belong to it.
function inspectScope(root: t.Node, names: Set<string>, blocked: Set<string>): t.ReturnStatement[] {
  const returns: t.ReturnStatement[] = [];
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    switch (node.type) {
      case "FunctionDeclaration":
      case "ClassDeclaration":
        addNames(node.id, names);
        continue;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "ObjectMethod":
      case "ClassExpression":
      case "ClassMethod":
      case "ClassPrivateMethod":
        continue;
      case "VariableDeclarator": addNames(node.id, names); break;
      case "ImportDeclaration": for (const item of node.specifiers) names.add(item.local.name); break;
      case "CatchClause": addNames(node.param, names); break;
      case "AssignmentExpression": addNames(node.left, blocked); break;
      case "UpdateExpression": addNames(node.argument, blocked); break;
      case "UnaryExpression": if (node.operator === "delete") addNames(node.argument, blocked); break;
      case "ForInStatement":
      case "ForOfStatement": addNames(node.left, blocked); break;
      case "ReturnStatement": returns.push(node); break;
      default: break;
    }
    for (const child of Object.values(node)) {
      if (isNode(child)) pending.push(child);
      else if (Array.isArray(child)) {
        for (const item of child) if (isNode(item)) pending.push(item);
      }
    }
  }
  return returns;
}

function globalName(node: t.Node | undefined, name: string, scope: Scope): boolean {
  return node?.type === "Identifier" && node.name === name && !scope.names.has(name) && !scope.blocked.has(name);
}

function binding(node: t.Node | undefined, scope: Scope): Binding | undefined {
  if (node?.type === "Identifier" && !scope.blocked.has(node.name)) return scope.bindings.get(node.name);
  if (node?.type !== "MemberExpression" || node.object.type !== "Identifier") return undefined;
  const owner = binding(node.object, scope);
  const key = keyName(node.property, node.computed);
  if (owner === "path" && (key === "resolve" || key === "join")) return key;
  if (owner === "url" && (key === "URL" || key === "fileURLToPath")) return key;
  if (owner === "vite" && key === "defineConfig") return key;
  return undefined;
}

function isPosixNormalizer(node: t.Node | undefined, scope: Scope): boolean {
  if (node?.type !== "ArrowFunctionExpression" || node.async || node.params.length !== 1) return false;
  const param = node.params[0];
  const body = unwrap(node.body);
  if (param.type !== "Identifier" || param.name === "String" || body?.type !== "CallExpression" ||
      body.arguments.length !== 2) return false;
  const callee = unwrap(body.callee);
  if (!member(callee, "replace")) return false;
  const call = unwrap(callee.object);
  if (call?.type !== "CallExpression" || !globalName(unwrap(call.callee), "String", scope) ||
      call.arguments.length !== 1) return false;
  const input = unwrap(call.arguments[0]);
  const pattern = unwrap(body.arguments[0]);
  return input?.type === "LogicalExpression" && input.operator === "||" &&
    input.left.type === "Identifier" && input.left.name === param.name && literal(input.right) === "" &&
    pattern?.type === "RegExpLiteral" && pattern.pattern === "\\\\" && pattern.flags === "g" &&
    literal(body.arguments[1]) === "/";
}

function moduleScope(program: t.Program): Scope {
  const scope: Scope = { bindings: new Map(), names: new Set(), blocked: new Set() };
  inspectScope(program, scope.names, scope.blocked);
  for (const item of program.body) {
    if (item.type !== "ImportDeclaration" || item.importKind === "type") continue;
    const source = item.source.value;
    const kind = source === "path" || source === "node:path" ? "path" :
      source === "url" || source === "node:url" ? "url" : source === "vite" ? "vite" : undefined;
    if (!kind) continue;
    for (const part of item.specifiers) {
      if (part.type === "ImportSpecifier") {
        if (part.importKind === "type") continue;
        const key = keyName(part.imported, false);
        if ((kind === "path" && (key === "resolve" || key === "join")) ||
          (kind === "url" && (key === "fileURLToPath" || key === "URL")) ||
          (kind === "vite" && key === "defineConfig")) scope.bindings.set(part.local.name, key);
      } else if (part.type === "ImportNamespaceSpecifier" || kind !== "vite") {
        scope.bindings.set(part.local.name, kind);
      }
    }
  }
  for (const item of program.body) {
    const stmt = item.type === "ExportNamedDeclaration" ? item.declaration : item;
    if (stmt?.type !== "VariableDeclaration" || stmt.kind !== "const") continue;
    for (const decl of stmt.declarations) {
      if (decl.id.type === "Identifier" && isPosixNormalizer(unwrap(decl.init), scope)) {
        scope.bindings.set(decl.id.name, "posix");
      }
    }
  }
  return scope;
}

function exportedConfig(program: t.Program, scope: Scope): t.ObjectExpression | undefined {
  const statement = program.body.find((item): item is t.ExportDefaultDeclaration => item.type === "ExportDefaultDeclaration");
  let expr = unwrap(statement?.declaration);
  if (expr?.type === "CallExpression" && binding(unwrap(expr.callee), scope) === "defineConfig" &&
      expr.arguments.length === 1) {
    expr = unwrap(expr.arguments[0]);
  }
  if (expr?.type === "ArrowFunctionExpression" || (expr?.type === "FunctionExpression" && !expr.generator)) {
    const names = new Set<string>();
    for (const param of expr.params) addNames(param, names);
    if (expr.type === "FunctionExpression") addNames(expr.id, names);
    const returns = inspectScope(expr.body, names, scope.blocked);
    for (const name of names) scope.blocked.add(name);
    if (expr.body.type === "BlockStatement") {
      if (returns.length !== 1 || !expr.body.body.includes(returns[0])) return undefined;
      expr = unwrap(returns[0].argument);
    } else {
      expr = unwrap(expr.body);
    }
  }
  return expr?.type === "ObjectExpression" ? expr : undefined;
}

function configUrl(node: t.Node | undefined): boolean {
  if (!member(node, "url")) return false;
  const owner = unwrap(node.object);
  return owner?.type === "MetaProperty" && owner.meta.name === "import" && owner.property.name === "meta";
}

function replacement(node: t.Node | undefined | null, scope: Scope, configPath: string, depth = 0): string | null {
  if (depth >= MAX_EXPRESSION_DEPTH) return null;
  const value = literal(node);
  if (value !== undefined) return value;
  const expr = unwrap(node);
  if (expr?.type !== "CallExpression") return null;
  const kind = binding(unwrap(expr.callee), scope);
  const first = unwrap(expr.arguments[0]);
  if ((kind === "resolve" || kind === "join") && globalName(first, "__dirname", scope)) {
    const parts = expr.arguments.slice(1).map(literal);
    if (parts.some(part => part === undefined)) return null;
    return path[kind](path.dirname(configPath), ...(parts as string[]));
  }
  if (kind === "posix" && expr.arguments.length === 1) {
    return replacement(first, scope, configPath, depth + 1)?.replace(/\\/g, "/") ?? null;
  }
  if (kind === "fileURLToPath" && expr.arguments.length === 1 && first?.type === "NewExpression" &&
      first.arguments.length === 2 && configUrl(unwrap(first.arguments[1]))) {
    const ctor = unwrap(first.callee);
    const urlPath = literal(first.arguments[0]);
    if (urlPath !== undefined && (binding(ctor, scope) === "URL" || globalName(ctor, "URL", scope))) {
      try {
        return fileURLToPath(new URL(urlPath, pathToFileURL(configPath)));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function exactRegex(node: t.RegExpLiteral): string | undefined {
  if (node.flags || !node.pattern.startsWith("^") || !node.pattern.endsWith("$")) return undefined;
  const body = node.pattern.slice(1, -1);
  const special = "\\^$.*+?()[]{}|";
  let exact = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\") {
      const escaped = body[++i];
      if (escaped === undefined || !(special + "/").includes(escaped)) return undefined;
      exact += escaped;
    } else {
      if (special.includes(ch)) return undefined;
      exact += ch;
    }
  }
  return exact;
}

const blocked: ViteAliasLookup = () => null;
const unmatched: ViteAliasLookup = () => undefined;

function matchesPrefix(value: string, find: string): boolean {
  return value === find || value.startsWith(find + "/");
}

function staticRule(find: string, target: string | null, custom: boolean, exact: boolean): ViteAliasLookup {
  if (!exact && find.endsWith("/") && target?.endsWith("/")) {
    find = find.slice(0, -1);
    target = target.slice(0, -1);
  }
  return specifier => {
    if (exact ? specifier !== find : !matchesPrefix(specifier, find)) {
      // An unknown replacement might have a trailing slash and normalize this find.
      if (exact || target !== null || !find.endsWith("/") || !matchesPrefix(specifier, find.slice(0, -1))) {
        return undefined;
      }
    }
    if (custom || target === null) return null;
    // A literal anchored, capture-free regex matches the entire import, so a literal replace has the same effect.
    const result = specifier.replace(find, target);
    return path.isAbsolute(result) && !result.includes("\0") ? result : null;
  };
}

function sequence(rules: ViteAliasLookup[]): ViteAliasLookup {
  return specifier => {
    for (const rule of rules) {
      const result = rule(specifier);
      if (result !== undefined) return result;
    }
    return undefined;
  };
}

function hasCustomResolver(node: t.Node | undefined | null, scope: Scope): boolean {
  if (node === undefined) return false;
  if (node === null) return true;
  const expr = unwrap(node);
  return expr?.type !== "NullLiteral" && !globalName(expr, "undefined", scope);
}

function arrayRule(node: t.Node | null, scope: Scope, configPath: string, depth: number): ViteAliasLookup {
  if (depth >= MAX_EXPRESSION_DEPTH) return blocked;
  const entry = unwrap(node);
  if (entry?.type === "SpreadElement") {
    const spread = unwrap(entry.argument);
    if (spread?.type === "ArrayExpression") return arrayAliases(spread, scope, configPath, depth + 1);
    if (spread?.type === "ConditionalExpression") {
      const yes = unwrap(spread.consequent);
      const no = unwrap(spread.alternate);
      if (yes?.type === "ArrayExpression" && no?.type === "ArrayExpression") {
        const left = arrayAliases(yes, scope, configPath, depth + 1);
        const right = arrayAliases(no, scope, configPath, depth + 1);
        return specifier => left(specifier) === undefined && right(specifier) === undefined ? undefined : null;
      }
    }
    return blocked;
  }
  if (entry?.type !== "ObjectExpression") return blocked;
  const find = unwrap(property(entry, "find"));
  const exact = find?.type === "RegExpLiteral";
  const value = exact ? exactRegex(find) : literal(find);
  if (value === undefined) return blocked;
  return staticRule(value, replacement(property(entry, "replacement"), scope, configPath),
    hasCustomResolver(property(entry, "customResolver"), scope), exact);
}

function arrayAliases(node: t.ArrayExpression, scope: Scope, configPath: string, depth: number): ViteAliasLookup {
  return sequence(node.elements.map(entry => arrayRule(entry, scope, configPath, depth)));
}

function objectAliases(node: t.ObjectExpression, scope: Scope, configPath: string): ViteAliasLookup | null {
  const props: Record<string, t.Node | null> = Object.create(null);
  for (const entry of node.properties) {
    if (entry.type === "SpreadElement" || isProtoSetter(entry)) return null;
    const key = keyName(entry.key, entry.computed);
    if (key === undefined) return null;
    props[key] = entry.type === "ObjectProperty" ? entry.value : null;
  }
  // Object.entries follows the same own-key enumeration as Vite's object-form normalization.
  return sequence(Object.entries(props).map(([find, target]) => staticRule(find,
    replacement(target, scope, configPath), false, false)));
}

/** Parse a deliberately bounded Vite subset without executing config source or its imports. */
export function parseViteAliases(source: string, configPath: string): ViteAliasLookup | null {
  try {
    const program = parse(source, { sourceType: "unambiguous", plugins: ["typescript"] }).program;
    const scope = moduleScope(program);
    const config = exportedConfig(program, scope);
    if (!config) return null;
    const resolve = property(config, "resolve");
    if (resolve === undefined) return unmatched;
    const options = unwrap(resolve);
    if (options?.type !== "ObjectExpression") return null;
    const aliases = property(options, "alias");
    if (aliases === undefined) return unmatched;
    const rules = unwrap(aliases);
    if (rules?.type === "ArrayExpression") return arrayAliases(rules, scope, configPath, 0);
    if (rules?.type === "ObjectExpression") return objectAliases(rules, scope, configPath);
    return null;
  } catch {
    return null;
  }
}


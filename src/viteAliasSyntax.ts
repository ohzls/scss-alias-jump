import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import type * as t from "@babel/types";

// Undefined is a proven non-match. Null means a possible match the static subset cannot resolve.
export type ViteAliasLookup = (specifier: string) => string | null | undefined;
type Binding = "path" | "url" | "vite" | "resolve" | "join" | "dirname" | "fileURLToPath" | "URL" | "defineConfig" | "posix";
type ConstEntry = { init: t.Node; singleUse: boolean };
type Scope = {
  bindings: Map<string, Binding>;
  names: Set<string>;
  blocked: Set<string>;
  refs: Map<string, number>;
  consts: Map<string, ConstEntry>;
};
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

// Walk owned scope for declarations/returns while tracking references and mutations across nested closures.
function inspectScope(
  root: t.Node, names: Set<string>, blocked: Set<string>, refs: Map<string, number>
): t.ReturnStatement[] {
  const returns: t.ReturnStatement[] = [];
  const pending: Array<{ node: t.Node; owned: boolean }> = [{ node: root, owned: true }];
  const push = (value: unknown, owned: boolean) => {
    if (isNode(value)) pending.push({ node: value, owned });
    else if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) pending.push({ node: item, owned });
    }
  };
  const pushParamDefaults = (param: t.Node | null | undefined, owned: boolean) => {
    if (!param) return;
    if (param.type === "AssignmentPattern") push(param.right, owned);
    else if (param.type === "RestElement") pushParamDefaults(param.argument, owned);
    else if (param.type === "ArrayPattern") for (const item of param.elements) pushParamDefaults(item, owned);
    else if (param.type === "ObjectPattern") {
      for (const entry of param.properties) {
        if (entry.type === "ObjectProperty") {
          if (entry.computed) push(entry.key, owned);
          pushParamDefaults(entry.value, owned);
        } else {
          pushParamDefaults(entry.argument, owned);
        }
      }
    }
  };
  while (pending.length) {
    const { node, owned } = pending.pop()!;
    if (node.type.startsWith("TS")) {
      if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" ||
          node.type === "TSTypeAssertion" || node.type === "TSNonNullExpression") {
        push(node.expression, owned);
      }
      continue;
    }
    switch (node.type) {
      case "Identifier":
        refs.set(node.name, (refs.get(node.name) ?? 0) + 1);
        continue;
      case "FunctionDeclaration":
        if (owned) addNames(node.id, names);
        for (const param of node.params) pushParamDefaults(param, false);
        push(node.body, false);
        continue;
      case "ClassDeclaration":
        if (owned) addNames(node.id, names);
        push(node.superClass, false);
        push(node.body, false);
        continue;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        for (const param of node.params) pushParamDefaults(param, false);
        push(node.body, false);
        continue;
      case "ObjectMethod":
      case "ClassMethod":
        if (node.computed) push(node.key, false);
        for (const param of node.params) pushParamDefaults(param, false);
        push(node.body, false);
        continue;
      case "ClassPrivateMethod":
        for (const param of node.params) pushParamDefaults(param, false);
        push(node.body, false);
        continue;
      case "ClassExpression":
        push(node.superClass, false);
        push(node.body, false);
        continue;
      case "ImportDeclaration":
        if (owned) for (const item of node.specifiers) names.add(item.local.name);
        continue;
      case "VariableDeclarator":
        if (owned) addNames(node.id, names);
        push(node.init, owned);
        continue;
      case "CatchClause":
        if (owned) addNames(node.param, names);
        push(node.body, owned);
        continue;
      case "MemberExpression":
      case "OptionalMemberExpression":
        push(node.object, owned);
        if (node.computed) push(node.property, owned);
        continue;
      case "ObjectProperty":
        if (node.computed) push(node.key, owned);
        push(node.value, owned);
        continue;
      case "AssignmentExpression": addNames(node.left, blocked); break;
      case "UpdateExpression": addNames(node.argument, blocked); break;
      case "UnaryExpression": if (node.operator === "delete") addNames(node.argument, blocked); break;
      case "ForInStatement":
      case "ForOfStatement": addNames(node.left, blocked); break;
      case "ReturnStatement": if (owned) returns.push(node); break;
      default: break;
    }
    for (const child of Object.values(node)) push(child, owned);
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
  if (owner === "path" && (key === "resolve" || key === "join" || key === "dirname")) return key;
  if (owner === "url" && (key === "URL" || key === "fileURLToPath")) return key;
  if (owner === "vite" && key === "defineConfig") return key;
  return undefined;
}

function isPosixNormalizer(node: t.Node | undefined, scope: Scope): boolean {
  if ((node?.type !== "ArrowFunctionExpression" && (node?.type !== "FunctionExpression" || node.generator)) ||
      node.async || node.params.length !== 1) return false;
  const param = node.params[0];
  if (param.type !== "Identifier") return false;
  let rawBody = unwrap(node.body);
  if (rawBody?.type === "BlockStatement") {
    if (rawBody.body.length !== 1 || rawBody.body[0]?.type !== "ReturnStatement") return false;
    rawBody = unwrap(rawBody.body[0].argument);
  }
  const body = rawBody;
  if (body?.type !== "CallExpression" || body.arguments.length !== 2) return false;
  const callee = unwrap(body.callee);
  if (callee?.type !== "MemberExpression") return false;
  const method = keyName(callee.property, callee.computed);
  const targetReceiver = unwrap(callee.object);
  if (method === "replace") {
    const pattern = unwrap(body.arguments[0]);
    if (pattern?.type !== "RegExpLiteral" || pattern.pattern !== "\\\\" || pattern.flags !== "g" ||
        literal(body.arguments[1]) !== "/") return false;
  } else if (method === "replaceAll") {
    if (literal(body.arguments[0]) !== "\\" || literal(body.arguments[1]) !== "/") return false;
  } else {
    return false;
  }
  if (targetReceiver?.type === "Identifier" && targetReceiver.name === param.name) return true;
  if (param.name === "String" || targetReceiver?.type !== "CallExpression" ||
      !globalName(unwrap(targetReceiver.callee), "String", scope) || targetReceiver.arguments.length !== 1) {
    return false;
  }
  const input = unwrap(targetReceiver.arguments[0]);
  if (input?.type === "Identifier" && input.name === param.name) return true;
  return input?.type === "LogicalExpression" && input.operator === "||" &&
    input.left.type === "Identifier" && input.left.name === param.name && literal(input.right) === "";
}

function moduleKind(source: string | undefined): "path" | "url" | "vite" | undefined {
  return source === "path" || source === "node:path" ? "path" :
    source === "url" || source === "node:url" ? "url" : source === "vite" ? "vite" : undefined;
}

function memberBinding(kind: "path" | "url" | "vite", key: string | undefined): Binding | undefined {
  if (kind === "path" && (key === "resolve" || key === "join" || key === "dirname")) return key;
  if (kind === "url" && (key === "fileURLToPath" || key === "URL")) return key;
  if (kind === "vite" && key === "defineConfig") return key;
  return undefined;
}

function requireModule(node: t.Node | undefined | null, scope: Scope): "path" | "url" | "vite" | undefined {
  const expr = unwrap(node);
  if (expr?.type !== "CallExpression" || !globalName(unwrap(expr.callee), "require", scope) ||
      expr.arguments.length !== 1) return undefined;
  return moduleKind(literal(expr.arguments[0]));
}

function registerConst(
  decl: t.VariableDeclarator, scope: Scope, seenConsts: Set<string>, isExported: boolean
): void {
  if (decl.id.type === "Identifier" && decl.init) {
    const reqKind = requireModule(decl.init, scope);
    if (reqKind) {
      if (!scope.blocked.has(decl.id.name)) scope.bindings.set(decl.id.name, reqKind);
    } else {
      const init = unwrap(decl.init);
      if (init?.type === "MemberExpression") {
        const ownerKind = requireModule(init.object, scope);
        const bound = ownerKind && memberBinding(ownerKind, keyName(init.property, init.computed));
        if (bound && !scope.blocked.has(decl.id.name)) scope.bindings.set(decl.id.name, bound);
      }
    }
    if (seenConsts.has(decl.id.name)) {
      scope.blocked.add(decl.id.name);
      scope.consts.delete(decl.id.name);
      scope.bindings.delete(decl.id.name);
      return;
    }
    seenConsts.add(decl.id.name);
    if (!scope.blocked.has(decl.id.name)) {
      if (isPosixNormalizer(unwrap(decl.init), scope)) scope.bindings.set(decl.id.name, "posix");
      scope.consts.set(decl.id.name, {
        init: decl.init,
        singleUse: !isExported && scope.refs.get(decl.id.name) === 1,
      });
    }
    return;
  }
  if (decl.id.type === "ObjectPattern" && decl.init) {
    const reqKind = requireModule(decl.init, scope);
    if (!reqKind) return;
    for (const part of decl.id.properties) {
      if (part.type !== "ObjectProperty" || part.value.type !== "Identifier") continue;
      const bound = memberBinding(reqKind, keyName(part.key, part.computed));
      if (bound && !scope.blocked.has(part.value.name)) scope.bindings.set(part.value.name, bound);
    }
  }
}

function moduleScope(program: t.Program): Scope {
  const scope: Scope = { bindings: new Map(), names: new Set(), blocked: new Set(), refs: new Map(), consts: new Map() };
  inspectScope(program, scope.names, scope.blocked, scope.refs);
  for (const item of program.body) {
    if (item.type !== "ImportDeclaration" || item.importKind === "type") continue;
    const kind = moduleKind(item.source.value);
    if (!kind) continue;
    for (const part of item.specifiers) {
      if (part.type === "ImportSpecifier") {
        if (part.importKind === "type") continue;
        const bound = memberBinding(kind, keyName(part.imported, false));
        if (bound) scope.bindings.set(part.local.name, bound);
      } else if (part.type === "ImportNamespaceSpecifier" || kind !== "vite") {
        scope.bindings.set(part.local.name, kind);
      }
    }
  }
  const seenConsts = new Set<string>();
  for (const item of program.body) {
    const isExported = item.type === "ExportNamedDeclaration";
    const stmt = isExported ? item.declaration : item;
    if (stmt?.type !== "VariableDeclaration" || stmt.kind !== "const") continue;
    for (const decl of stmt.declarations) registerConst(decl, scope, seenConsts, isExported);
  }
  return scope;
}

function derefContainer(node: t.Node | undefined | null, scope: Scope): t.Node | undefined {
  let cur = unwrap(node);
  for (let i = 0; i < MAX_EXPRESSION_DEPTH && cur?.type === "Identifier"; i++) {
    if (scope.blocked.has(cur.name)) return undefined;
    const entry = scope.consts.get(cur.name);
    if (!entry?.singleUse) return undefined;
    cur = unwrap(entry.init);
  }
  return cur?.type === "Identifier" ? undefined : cur;
}

function moduleExportsExpr(stmt: t.Statement): t.Node | undefined {
  if (stmt.type !== "ExpressionStatement") return undefined;
  const expr = unwrap(stmt.expression);
  if (expr?.type !== "AssignmentExpression" || expr.operator !== "=") return undefined;
  const left = unwrap(expr.left);
  if (!member(left, "exports")) return undefined;
  const obj = unwrap(left.object);
  return obj?.type === "Identifier" && obj.name === "module" ? expr.right : undefined;
}

function exportedConfig(program: t.Program, scope: Scope): { config: t.ObjectExpression; scope: Scope } | undefined {
  const defaultExports = program.body.filter((item): item is t.ExportDefaultDeclaration => item.type === "ExportDefaultDeclaration");
  const cjsExports = program.body.map(moduleExportsExpr).filter((item): item is t.Node => item !== undefined);
  let rawExpr: t.Node | undefined;
  if (defaultExports.length > 1) return undefined;
  if (defaultExports.length === 1) {
    if ((scope.refs.get("module") ?? 0) > 0 || (scope.refs.get("exports") ?? 0) > 0) return undefined;
    rawExpr = defaultExports[0].declaration;
  } else if (cjsExports.length === 1) {
    if (scope.names.has("module") || scope.names.has("exports") ||
        scope.refs.get("module") !== 1 || (scope.refs.get("exports") ?? 0) !== 0) return undefined;
    rawExpr = cjsExports[0];
  } else {
    return undefined;
  }

  let expr = derefContainer(rawExpr, scope);
  if (expr?.type === "CallExpression" && binding(unwrap(expr.callee), scope) === "defineConfig" &&
      expr.arguments.length === 1) {
    expr = derefContainer(expr.arguments[0], scope);
  }
  let activeScope = scope;
  if (expr?.type === "ArrowFunctionExpression" || (expr?.type === "FunctionExpression" && !expr.generator)) {
    const localNames = new Set<string>();
    const childBlocked = new Set(scope.blocked);
    const childRefs = new Map<string, number>();
    for (const param of expr.params) addNames(param, localNames);
    if (expr.type === "FunctionExpression") addNames(expr.id, localNames);
    const returns = inspectScope(expr.body, localNames, childBlocked, childRefs);
    activeScope = {
      bindings: new Map(scope.bindings),
      names: new Set(scope.names),
      blocked: childBlocked,
      refs: childRefs,
      consts: new Map(scope.consts),
    };
    for (const name of localNames) {
      activeScope.names.add(name);
      activeScope.bindings.delete(name);
      activeScope.consts.delete(name);
    }
    if (expr.body.type === "BlockStatement") {
      if (returns.length !== 1 || !expr.body.body.includes(returns[0])) return undefined;
      const seenConsts = new Set<string>();
      for (const stmt of expr.body.body) {
        if (stmt.type !== "VariableDeclaration" || stmt.kind !== "const") continue;
        for (const decl of stmt.declarations) registerConst(decl, activeScope, seenConsts, false);
      }
      expr = derefContainer(returns[0].argument, activeScope);
    } else {
      expr = derefContainer(expr.body, activeScope);
    }
  }
  return expr?.type === "ObjectExpression" ? { config: expr, scope: activeScope } : undefined;
}

function staticString(node: t.Node | undefined | null, scope: Scope, depth = 0): string | undefined {
  if (depth >= MAX_EXPRESSION_DEPTH) return undefined;
  const value = literal(node);
  if (value !== undefined) return value;
  const expr = unwrap(node);
  if (expr?.type === "Identifier" && !scope.blocked.has(expr.name)) {
    const entry = scope.consts.get(expr.name);
    if (entry) return staticString(entry.init, scope, depth + 1);
  }
  return undefined;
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
  if (expr?.type === "Identifier" && !scope.blocked.has(expr.name)) {
    const entry = scope.consts.get(expr.name);
    return entry ? replacement(entry.init, scope, configPath, depth + 1) : null;
  }
  if (member(expr, "pathname")) {
    const inner = unwrap(expr.object);
    if (inner?.type === "NewExpression" && inner.arguments.length === 2 && configUrl(unwrap(inner.arguments[1]))) {
      const ctor = unwrap(inner.callee);
      const urlPath = staticString(inner.arguments[0], scope, depth + 1);
      if (urlPath !== undefined && (binding(ctor, scope) === "URL" || globalName(ctor, "URL", scope))) {
        try {
          return new URL(urlPath, pathToFileURL(configPath)).pathname;
        } catch {
          return null;
        }
      }
    }
    return null;
  }
  if (expr?.type !== "CallExpression") return null;
  const kind = binding(unwrap(expr.callee), scope);
  const first = unwrap(expr.arguments[0]);
  if (kind === "dirname" && expr.arguments.length === 1) {
    const inner = replacement(first, scope, configPath, depth + 1);
    return inner !== null && path.isAbsolute(inner) ? path.dirname(inner) : null;
  }
  if ((kind === "resolve" || kind === "join") && expr.arguments.length >= 1) {
    let base: string | null = null;
    if (globalName(first, "__dirname", scope)) {
      base = path.dirname(configPath);
    } else {
      const resolvedFirst = replacement(first, scope, configPath, depth + 1);
      if (resolvedFirst !== null && path.isAbsolute(resolvedFirst)) base = resolvedFirst;
    }
    if (base === null) return null;
    const parts = expr.arguments.slice(1).map(arg => staticString(arg, scope, depth + 1));
    if (parts.some(part => part === undefined)) return null;
    return path[kind](base, ...(parts as string[]));
  }
  if (kind === "posix" && expr.arguments.length === 1) {
    return replacement(first, scope, configPath, depth + 1)?.replace(/\\/g, "/") ?? null;
  }
  if (kind === "fileURLToPath" && expr.arguments.length === 1) {
    if (configUrl(first)) return configPath;
    if (first?.type === "NewExpression" && first.arguments.length === 2 && configUrl(unwrap(first.arguments[1]))) {
      const ctor = unwrap(first.callee);
      const urlPath = staticString(first.arguments[0], scope, depth + 1);
      if (urlPath !== undefined && (binding(ctor, scope) === "URL" || globalName(ctor, "URL", scope))) {
        try {
          return fileURLToPath(new URL(urlPath, pathToFileURL(configPath)));
        } catch {
          return null;
        }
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

function objectEntriesAliasSpread(node: t.Node | undefined, scope: Scope): t.ObjectExpression | undefined {
  if (node?.type !== "CallExpression" || node.arguments.length !== 1) return undefined;
  const mapCallee = unwrap(node.callee);
  if (!member(mapCallee, "map")) return undefined;
  const entriesCall = unwrap(mapCallee.object);
  if (entriesCall?.type !== "CallExpression" || entriesCall.arguments.length !== 1) return undefined;
  const entriesCallee = unwrap(entriesCall.callee);
  if (!member(entriesCallee, "entries") || !globalName(unwrap(entriesCallee.object), "Object", scope)) return undefined;
  const obj = derefContainer(entriesCall.arguments[0], scope);
  if (obj?.type !== "ObjectExpression") return undefined;
  const fn = unwrap(node.arguments[0]);
  if ((fn?.type !== "ArrowFunctionExpression" && (fn?.type !== "FunctionExpression" || fn.generator)) ||
      fn.async || fn.params.length !== 1) return undefined;
  const param = fn.params[0];
  if (param.type !== "ArrayPattern" || param.elements.length !== 2) return undefined;
  const [firstEl, secondEl] = param.elements;
  if (firstEl?.type !== "Identifier" || secondEl?.type !== "Identifier" || firstEl.name === secondEl.name) return undefined;
  let body = unwrap(fn.body);
  if (body?.type === "BlockStatement") {
    if (body.body.length !== 1 || body.body[0]?.type !== "ReturnStatement") return undefined;
    body = unwrap(body.body[0].argument);
  }
  if (body?.type !== "ObjectExpression" || body.properties.length !== 2) return undefined;
  let findVar: string | undefined;
  let replVar: string | undefined;
  for (const prop of body.properties) {
    if (prop.type !== "ObjectProperty" || prop.computed || isProtoSetter(prop)) return undefined;
    const key = keyName(prop.key, prop.computed);
    const val = unwrap(prop.value);
    if (val?.type !== "Identifier") return undefined;
    if (key === "find") findVar = val.name;
    else if (key === "replacement") replVar = val.name;
    else return undefined;
  }
  return findVar === firstEl.name && replVar === secondEl.name ? obj : undefined;
}

function arrayRule(node: t.Node | null, scope: Scope, configPath: string, depth: number): ViteAliasLookup {
  if (depth >= MAX_EXPRESSION_DEPTH) return blocked;
  const entry = derefContainer(node, scope);
  if (entry?.type === "SpreadElement") {
    const spread = derefContainer(entry.argument, scope);
    if (spread?.type === "ArrayExpression") return arrayAliases(spread, scope, configPath, depth + 1);
    const entriesObj = objectEntriesAliasSpread(spread, scope);
    if (entriesObj) return objectAliases(entriesObj, scope, configPath) ?? blocked;
    if (spread?.type === "ConditionalExpression") {
      const yes = derefContainer(spread.consequent, scope);
      const no = derefContainer(spread.alternate, scope);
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
  const value = exact ? exactRegex(find) : staticString(find, scope);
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
    const exported = exportedConfig(program, scope);
    if (!exported) return null;
    const { config, scope: activeScope } = exported;
    const resolve = property(config, "resolve");
    if (resolve === undefined) return unmatched;
    const options = derefContainer(resolve, activeScope);
    if (options?.type !== "ObjectExpression") return null;
    const aliases = property(options, "alias");
    if (aliases === undefined) return unmatched;
    const rules = derefContainer(aliases, activeScope);
    if (rules?.type === "ArrayExpression") return arrayAliases(rules, activeScope, configPath, 0);
    if (rules?.type === "ObjectExpression") return objectAliases(rules, activeScope, configPath);
    return null;
  } catch {
    return null;
  }
}


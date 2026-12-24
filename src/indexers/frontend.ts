/**
 * Frontend indexer (Angular, React, plain TS/JS).
 *
 * Finds every HTTP call site (Angular HttpClient, axios + axios.create instances, fetch),
 * rebuilds the URL string with a small symbolic evaluator, and records which
 * component / service / hook / function each call sits in, plus the call graph
 * between those units so a trace can start from a component.
 */
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseSource, walk, type SyntaxNode, type Lang, withTrees } from "../parse/treesitter.js";
import { listFiles } from "./files.js";
import type { HttpMethod, Location } from "../graph/types.js";

/* ------------------------------------------------------------------ */
/* Output types                                                        */
/* ------------------------------------------------------------------ */

export interface ApiCall {
  id: string;                     // "src/app/owners/owner.service.ts:33"
  method: HttpMethod | "UNKNOWN";
  /** URL as best reconstructed, variables as {name}: "http://localhost:9966/petclinic/api/owners/{ownerId}" */
  url: string;
  /** Source text of the URL argument, for humans. */
  urlExpr: string;
  client: "angular-http" | "axios" | "fetch";
  loc: Location;
  unitId: string;                 // enclosing unit
  responseType?: string;          // get<Owner[]> -> Owner[]
  /** Parts of the URL we could not resolve to text (base URL variables etc.). */
  unresolved: string[];
}

export type UnitKind = "component" | "service" | "hook" | "function" | "class";

export interface Unit {
  id: string;                     // "src/app/owners/owner.service.ts#OwnerService.getOwnerById"
  name: string;                   // "OwnerService.getOwnerById" | "OrderPage"
  kind: UnitKind;
  owner?: string;                 // class name for methods
  loc: Location;
  calls: string[];                // unit ids
  apiCalls: string[];             // ApiCall ids
}

export interface FrontendIndex {
  version: 1;
  side: "frontend";
  root: string;
  indexedAt: string;
  framework: string[];            // ["angular"] / ["react"] / …
  env: Record<string, string>;    // resolved env/base-url values used
  units: Unit[];
  apiCalls: ApiCall[];
  warnings: string[];
}

/* ------------------------------------------------------------------ */
/* Per-file model                                                      */
/* ------------------------------------------------------------------ */

interface ClassInfo {
  name: string;
  node: SyntaxNode;
  decorators: string[];
  fields: Map<string, { value?: SyntaxNode; type?: string }>;
  methods: Map<string, SyntaxNode>;
}

interface FileCtx {
  file: string;                    // relative
  src: string;
  root: SyntaxNode;
  imports: Map<string, { from: string; imported: string }>; // local -> (resolved file | module, exported name | "default" | "*")
  topLevel: Map<string, SyntaxNode>;                        // const/let/function name -> value / declaration node
  exports: Map<string, string>;                             // exported name -> local name
  classes: Map<string, ClassInfo>;
}

type Part = { lit: string } | { v: string };

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const SKIP_FILE = /(\.spec|\.test|\.stories|\.d)\.[jt]sx?$|(^|\/)(e2e|cypress|__tests__|__mocks__|playwright|docs|scripts|tools|public|static)\//;

export const indexFrontend = (rootDir: string, opts: { exclude?: string[] } = {}): Promise<FrontendIndex> => withTrees(() => indexFrontendFiles(rootDir, opts));

async function indexFrontendFiles(rootDir: string, opts: { exclude?: string[] }): Promise<FrontendIndex> {
  const root = path.resolve(rootDir);
  const all = await listFiles(root);
  const warnings: string[] = [];
  const exclude = new Set(opts.exclude ?? []);
  const srcFiles = all.filter((f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f) && !SKIP_FILE.test(f) && !/\.config\.[jt]s$/.test(f) && !exclude.has(f));

  const env = await readDotEnv(root, all);
  const aliases = await readPathAliases(root);

  const files = new Map<string, FileCtx>();
  for (const f of srcFiles) {
    try { files.set(f, await parseFile(root, f, srcFiles, aliases)); }
    catch (e) { warnings.push(`parse failed: ${f} (${(e as Error).message})`); }
  }

  const ix = new Indexer(files, env, warnings);
  ix.run();

  let pkg: any = {};
  if (all.includes("package.json")) {
    try { pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) ?? {}; }
    catch (e) { warnings.push(`package.json is not valid JSON (${(e as Error).message})`); }
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const framework = [
    deps["@angular/core"] && "angular", deps.react && "react", deps.vue && "vue", deps.next && "next", deps.svelte && "svelte",
  ].filter(Boolean) as string[];

  if (!ix.apiCalls.length) warnings.push("No HTTP call sites found (looked for HttpClient, axios, fetch).");

  return {
    version: 1, side: "frontend", root, indexedAt: new Date().toISOString(), framework,
    env: ix.usedEnv, units: [...ix.units.values()], apiCalls: ix.apiCalls, warnings,
  };
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

async function parseFile(root: string, file: string, allFiles: string[], aliases: [string, string][]): Promise<FileCtx> {
  const src = await readFile(path.join(root, file), "utf8");
  const lang: Lang = file.endsWith(".ts") ? "typescript" : "tsx"; // tsx grammar also parses js/jsx
  const rootNode = await parseSource(lang, src);
  const ctx: FileCtx = { file, src, root: rootNode, imports: new Map(), topLevel: new Map(), exports: new Map(), classes: new Map() };

  for (const stmt of rootNode.namedChildren) {
    if (stmt.type === "import_statement") {
      const source = stmt.childForFieldName("source")?.text.replace(/^["']|["']$/g, "") ?? "";
      const from = resolveModule(file, source, allFiles, aliases);
      const clause = stmt.namedChildren.find((c) => c.type === "import_clause");
      if (!clause) continue;
      for (const c of clause.namedChildren) {
        if (c.type === "identifier") ctx.imports.set(c.text, { from, imported: "default" });
        if (c.type === "namespace_import") { const id = c.namedChildren.find((x) => x.type === "identifier"); if (id) ctx.imports.set(id.text, { from, imported: "*" }); }
        if (c.type === "named_imports") {
          for (const spec of c.namedChildren.filter((x) => x.type === "import_specifier")) {
            const name = spec.childForFieldName("name")?.text ?? spec.text;
            const alias = spec.childForFieldName("alias")?.text ?? name;
            ctx.imports.set(alias, { from, imported: name });
          }
        }
      }
      continue;
    }
    const isExport = stmt.type === "export_statement";
    const decl = isExport ? stmt.childForFieldName("declaration") ?? stmt.namedChildren.find((c) => c.type !== "decorator") : stmt;
    if (!decl) continue;
    if (isExport && stmt.text.startsWith("export default")) {
      const name = decl.childForFieldName?.("name")?.text ?? (decl.type === "identifier" ? decl.text : undefined);
      if (name) ctx.exports.set("default", name);
      else { ctx.topLevel.set("default", decl); ctx.exports.set("default", "default"); }
    }
    if (isExport && decl.type === "export_clause") {
      for (const spec of decl.namedChildren) {
        const name = spec.childForFieldName("name")?.text ?? spec.text;
        ctx.exports.set(spec.childForFieldName("alias")?.text ?? name, name);
      }
    }
    if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
      for (const d of decl.namedChildren.filter((x) => x.type === "variable_declarator")) {
        const n = d.childForFieldName("name")?.text; const v = d.childForFieldName("value");
        if (n && v) { ctx.topLevel.set(n, v); if (isExport) ctx.exports.set(n, n); }
      }
    }
    if (decl.type === "function_declaration" || decl.type === "generator_function_declaration") {
      const n = decl.childForFieldName("name")?.text;
      if (n) { ctx.topLevel.set(n, decl); if (isExport) ctx.exports.set(n, n); }
    }
    if (decl.type === "class_declaration" || decl.type === "abstract_class_declaration") {
      const ci = readClass(decl, stmt);
      ctx.classes.set(ci.name, ci);
      ctx.topLevel.set(ci.name, decl);
      if (isExport) ctx.exports.set(ci.name, ci.name);
    }
  }
  return ctx; // tree kept alive: nodes are referenced later
}

function readClass(decl: SyntaxNode, outer: SyntaxNode): ClassInfo {
  const name = decl.childForFieldName("name")?.text ?? "<anon>";
  const decorators = [...outer.namedChildren, ...decl.namedChildren]
    .filter((c) => c.type === "decorator")
    .map((d) => d.text.replace(/^@/, "").replace(/\(.*$/s, "").trim());
  const fields: ClassInfo["fields"] = new Map();
  const methods: ClassInfo["methods"] = new Map();
  const body = decl.childForFieldName("body");
  for (const m of body?.namedChildren ?? []) {
    if (m.type === "public_field_definition" || m.type === "field_definition") {
      const n = m.childForFieldName("name")?.text ?? m.childForFieldName("property")?.text;
      if (n) fields.set(n, { value: m.childForFieldName("value") ?? undefined, type: m.childForFieldName("type")?.text.replace(/^:\s*/, "") });
    } else if (m.type === "method_definition") {
      const n = m.childForFieldName("name")?.text;
      if (!n) continue;
      if (n === "constructor") {
        // constructor(private http: HttpClient) parameter properties
        for (const p of m.childForFieldName("parameters")?.namedChildren ?? []) {
          const hasMod = p.namedChildren.some((c) => c.type === "accessibility_modifier" || c.type === "readonly");
          const pn = p.childForFieldName("pattern")?.text;
          if (hasMod && pn) fields.set(pn, { type: p.childForFieldName("type")?.text.replace(/^:\s*/, "") });
        }
      }
      methods.set(n, m);
    }
  }
  return { name, node: decl, decorators, fields, methods };
}

function resolveModule(fromFile: string, spec: string, allFiles: string[], aliases: [string, string][]): string {
  let target: string | undefined;
  if (spec.startsWith(".")) target = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  else for (const [prefix, repl] of aliases) if (spec.startsWith(prefix)) { target = path.posix.normalize(repl + spec.slice(prefix.length)); break; }
  if (!target) return spec; // package import, e.g. "axios"
  const exts = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
  const known = asSet(allFiles);
  for (const e of exts) if (known.has(target + e)) return target + e;
  return target;
}

const sets = new WeakMap<string[], Set<string>>();
function asSet(files: string[]): Set<string> {
  let s = sets.get(files);
  if (!s) sets.set(files, (s = new Set(files)));
  return s;
}

/** JSON with comments and trailing commas. Strings are matched first: "@/*" and "**\/*.ts" are not comments. */
export function parseJsonc(src: string): any {
  const bare = src.replace(/^\uFEFF/, "").replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_, str) => str ?? "");
  return JSON.parse(bare.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, str) => str ?? ""));
}

export async function readPathAliases(root: string): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const name of ["tsconfig.json", "tsconfig.app.json", "jsconfig.json"]) {
    const p = path.join(root, name);
    if (!existsSync(p)) continue;
    try {
      // tolerate comments / trailing commas
      const json = parseJsonc(await readFile(p, "utf8"));
      const base = json.compilerOptions?.baseUrl ?? ".";
      for (const [k, v] of Object.entries<string[]>(json.compilerOptions?.paths ?? {})) {
        if (!v[0]) continue;
        out.push([k.replace(/\*$/, ""), path.posix.normalize(path.posix.join(base, v[0].replace(/\*$/, "")))]);
      }
    } catch { /* ignore */ }
  }
  return out.sort((a, b) => b[0].length - a[0].length);
}

async function readDotEnv(root: string, files: string[]): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  // later files win: .env < .env.development < .env.local
  for (const f of [".env", ".env.development", ".env.local", ".env.development.local"]) {
    if (!files.includes(f) && !existsSync(path.join(root, f))) continue;
    for (const line of (await readFile(path.join(root, f), "utf8")).split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return env;
}

/* ------------------------------------------------------------------ */
/* Indexing                                                            */
/* ------------------------------------------------------------------ */

interface Scope { ctx: FileCtx; cls?: ClassInfo; fn?: SyntaxNode; at?: number }

class Indexer {
  units = new Map<string, Unit>();
  apiCalls: ApiCall[] = [];
  usedEnv: Record<string, string> = {};

  constructor(private files: Map<string, FileCtx>, private env: Record<string, string>, private warnings: string[]) {}

  run() {
    for (const ctx of this.files.values()) {
      for (const ci of ctx.classes.values()) {
        const kind: UnitKind = ci.decorators.includes("Component") ? "component"
          : ci.decorators.includes("Injectable") || /Service$/.test(ci.name) ? "service" : "class";
        for (const [mName, m] of ci.methods) {
          this.scanUnit(ctx, `${ctx.file}#${ci.name}.${mName}`, `${ci.name}.${mName}`, kind, m, ci);
        }
        // Field initialisers can call services too (Angular signals/resources): treat as class-level unit.
        const fieldInits = [...ci.fields.values()].map((f) => f.value).filter(Boolean) as SyntaxNode[];
        if (fieldInits.length) this.scanUnit(ctx, `${ctx.file}#${ci.name}`, ci.name, kind, ci.node.childForFieldName("body")!, ci, true);
      }
      for (const [name, node] of ctx.topLevel) {
        const fn = fnNode(node);
        if (!fn) continue;
        // React component: PascalCase and returns JSX (works for .js/.jsx/.tsx alike; Next.js pages are often .js)
        const exportedDefaultName = name === "default" ? path.basename(ctx.file).replace(/\.\w+$/, "") : name;
        const isComp = /^[A-Z]/.test(exportedDefaultName) && containsJsx(fn);
        const kind: UnitKind = isComp ? "component" : /^use[A-Z]/.test(name) ? "hook" : "function";
        this.scanUnit(ctx, `${ctx.file}#${name}`, name === "default" ? path.basename(ctx.file).replace(/\.\w+$/, "") : name, kind, fn);
        // Object literal of functions: export const ordersApi = { list: () => …, get(id) {…} }
      }
      for (const [name, node] of ctx.topLevel) {
        if (node.type !== "object") continue;
        for (const pair of node.namedChildren) {
          const key = pair.childForFieldName("key")?.text ?? pair.childForFieldName("name")?.text;
          const val = pair.type === "method_definition" ? pair : fnNode(pair.childForFieldName("value"));
          if (key && val) this.scanUnit(ctx, `${ctx.file}#${name}.${key}`, `${name}.${key}`, "function", val);
        }
      }
    }
    // drop units with nothing interesting; keep components always
    for (const [id, u] of this.units) {
      if (u.kind !== "component" && !u.calls.length && !u.apiCalls.length) this.units.delete(id);
    }
    for (const u of this.units.values()) u.calls = u.calls.filter((c) => this.units.has(c));
  }

  private scanUnit(ctx: FileCtx, id: string, name: string, kind: UnitKind, fn: SyntaxNode, cls?: ClassInfo, fieldsOnly = false) {
    const unit: Unit = { id, name, kind, owner: cls?.name, loc: { file: ctx.file, line: fn.startPosition.row + 1 }, calls: [], apiCalls: [] };
    const roots = fieldsOnly && cls ? [...cls.fields.values()].map((f) => f.value).filter(Boolean) as SyntaxNode[] : [fn];
    for (const r of roots) {
      for (const n of walk(r)) {
        if (n.type !== "call_expression") continue;
        const scope: Scope = { ctx, cls, fn: fieldsOnly ? undefined : fn, at: n.startIndex };
        const api = this.asApiCall(n, scope, id);
        if (api) { this.apiCalls.push(api); unit.apiCalls.push(api.id); continue; }
        const target = this.resolveUnitCall(n, scope);
        if (target && target !== id && !unit.calls.includes(target)) unit.calls.push(target);
      }
    }
    this.units.set(id, unit);
  }

  /* ---------------- HTTP call detection ---------------- */

  private asApiCall(call: SyntaxNode, s: Scope, unitId: string): ApiCall | undefined {
    const fnExpr = call.childForFieldName("function");
    const args = call.childForFieldName("arguments")?.namedChildren ?? [];
    if (!fnExpr) return;

    let client: ApiCall["client"] | undefined;
    let method: ApiCall["method"] = "UNKNOWN";
    let urlNode: SyntaxNode | undefined;
    let base: Part[] = [];

    if (fnExpr.type === "identifier" && fnExpr.text === "fetch" && !s.ctx.imports.has("fetch")) {
      client = "fetch";
      urlNode = args[0];
      // fetch(url, options): the verb is only known when it's written right here
      method = !args[1] ? "GET" : args[1].type === "object" ? methodFromObj(args[1]) : "UNKNOWN";
    } else if (fnExpr.type === "identifier" && /^swr(\/|$)/.test(s.ctx.imports.get(fnExpr.text)?.from ?? "")) {
      // useSWR('/api/x', fetcher), useSWR(id ? `/api/x/${id}` : null, fetcher)
      let key = args[0];
      if (key?.type === "ternary_expression") key = [key.childForFieldName("consequence"), key.childForFieldName("alternative")].find((x) => x && /string/.test(x.type)) ?? key;
      if (key?.type === "binary_expression" && key.childForFieldName("operator")?.text === "&&") key = key.childForFieldName("right") ?? key;
      if (!key || !/string$/.test(key.type) || !/^["'`]\//.test(key.text)) return;
      client = "fetch"; urlNode = key;
      method = /mutation/.test(s.ctx.imports.get(fnExpr.text)!.from) ? "UNKNOWN" : "GET";
    } else if (fnExpr.type === "member_expression") {
      const obj = fnExpr.childForFieldName("object")!;
      const prop = fnExpr.childForFieldName("property")?.text ?? "";
      const kind = this.httpClientKind(obj, s);
      if (!kind) return;
      client = kind.client;
      base = kind.base;
      if (HTTP_VERBS.has(prop)) { method = prop.toUpperCase() as HttpMethod; urlNode = args[0]; }
      else if (prop === "request") {
        if (client === "angular-http") { method = unquoteJs(args[0]?.text ?? "").toUpperCase() as HttpMethod || "UNKNOWN"; urlNode = args[1]; }
        else if (args[0]?.type === "object") { urlNode = objProp(args[0], "url"); method = methodFromObj(args[0]); }
      } else return;
    } else if (fnExpr.type === "identifier") {
      // axios(config) / axios(url, config) / instance(config)
      const kind = this.httpClientKind(fnExpr, s);
      if (!kind || kind.client !== "axios") return;
      client = "axios"; base = kind.base;
      if (args[0]?.type === "object") { urlNode = objProp(args[0], "url"); method = methodFromObj(args[0]); }
      else { urlNode = args[0]; method = args[1]?.type === "object" ? methodFromObj(args[1]) : "GET"; }
    } else return;

    if (!client || !urlNode) return;
    const parts = [...base, ...this.evalStr(urlNode, s, 0)];
    const { url, unresolved } = renderParts(parts);
    const typeArgs = call.childForFieldName("type_arguments")?.text.replace(/^<|>$/g, "");
    const line = call.startPosition.row + 1;
    return {
      id: `${s.ctx.file}:${line}`, method, url, urlExpr: urlNode.text.replace(/\s+/g, " ").slice(0, 160), client,
      loc: { file: s.ctx.file, line }, unitId, responseType: typeArgs || undefined, unresolved,
    };
  }

  /** Is this expression an Angular HttpClient or an axios (instance)? */
  private httpClientKind(obj: SyntaxNode, s: Scope, depth = 0): { client: ApiCall["client"]; base: Part[] } | undefined {
    if (depth > 4) return;
    // this.http
    if (obj.type === "member_expression" && obj.childForFieldName("object")?.type === "this" && s.cls) {
      const f = s.cls.fields.get(obj.childForFieldName("property")!.text);
      if (!f) return;
      if (f.type?.includes("HttpClient") || /inject\(\s*HttpClient\s*\)/.test(f.value?.text ?? "")) return { client: "angular-http", base: [] };
      if (f.value && /axios/.test(f.value.text)) return this.axiosFromValue(f.value, { ctx: s.ctx, cls: s.cls }, depth);
      return;
    }
    if (obj.type !== "identifier") return;
    const name = obj.text;
    // import axios from 'axios'
    const imp = s.ctx.imports.get(name);
    if (imp && imp.from === "axios") return { client: "axios", base: [] };
    if (!imp && name === "axios") return { client: "axios", base: [] };
    // local / top-level axios.create(...)
    const local = this.lookupLocal(name, s) ?? s.ctx.topLevel.get(name);
    if (local) return this.axiosFromValue(local, s, depth);
    // imported instance from another file
    if (imp) {
      const res = this.resolveImport(s.ctx, name);
      if (res?.node) return this.axiosFromValue(res.node, { ctx: res.ctx }, depth + 1);
    }
    return;
  }

  private axiosFromValue(v: SyntaxNode, s: Scope, depth: number): { client: "axios"; base: Part[] } | undefined {
    if (v.type === "call_expression") {
      const f = v.childForFieldName("function");
      if (f?.type === "member_expression" && f.childForFieldName("property")?.text === "create") {
        const objExpr = f.childForFieldName("object")!;
        if (!this.httpClientKind(objExpr, s, depth + 1)) return;
        const cfg = v.childForFieldName("arguments")?.namedChildren[0];
        const baseNode = cfg?.type === "object" ? objProp(cfg, "baseURL") : undefined;
        return { client: "axios", base: baseNode ? this.evalStr(baseNode, s, 0) : [] };
      }
    }
    if (v.type === "identifier") return this.httpClientKind(v, s, depth + 1) as { client: "axios"; base: Part[] } | undefined;
    return;
  }

  /* ---------------- URL evaluator ---------------- */

  evalStr(n: SyntaxNode | undefined | null, s: Scope, depth: number): Part[] {
    if (!n) return [{ v: "?" }];
    if (depth > 10) return [{ v: n.text }];
    switch (n.type) {
      case "string": return [{ lit: unquoteJs(n.text) }];
      case "template_string": {
        const out: Part[] = [];
        let pos = n.startIndex + 1;
        for (const sub of n.namedChildren.filter((c) => c.type === "template_substitution")) {
          out.push({ lit: s.ctx.src.slice(pos, sub.startIndex) });
          out.push(...this.evalStr(sub.namedChildren[0], s, depth + 1));
          pos = sub.endIndex;
        }
        out.push({ lit: s.ctx.src.slice(pos, n.endIndex - 1) });
        return out.filter((p) => !("lit" in p) || p.lit);
      }
      case "parenthesized_expression": return this.evalStr(n.namedChildren[0], s, depth + 1);
      case "as_expression": case "non_null_expression": case "satisfies_expression":
        return this.evalStr(n.namedChildren[0], s, depth + 1);
      case "binary_expression": {
        const op = n.childForFieldName("operator")?.text;
        if (op === "??" || op === "||") {
          // process.env.BASE ?? "": the real value if it's known, else the written default
          const left = this.evalStr(n.childForFieldName("left"), s, depth + 1);
          return left.every((p) => "lit" in p) ? left : this.evalStr(n.childForFieldName("right"), s, depth + 1);
        }
        if (op !== "+") return [{ v: n.text }];
        return [...this.evalStr(n.childForFieldName("left"), s, depth + 1), ...this.evalStr(n.childForFieldName("right"), s, depth + 1)];
      }
      case "member_expression": return this.evalMember(n, s, depth);
      case "identifier": return this.evalIdent(n.text, s, depth);
      case "call_expression": {
        const f = n.childForFieldName("function")?.text ?? "";
        const a0 = n.childForFieldName("arguments")?.namedChildren[0];
        if (/^(String|encodeURIComponent|encodeURI)$/.test(f)) return [{ v: varName(a0?.text ?? "?") }];
        return [{ v: varName(n.text) }];
      }
      case "number": return [{ lit: n.text }];
      default: return [{ v: varName(n.text) }];
    }
  }

  private evalMember(n: SyntaxNode, s: Scope, depth: number): Part[] {
    const obj = n.childForFieldName("object")!;
    const prop = n.childForFieldName("property")?.text ?? "";
    // this.field
    if (obj.type === "this" && s.cls) {
      const f = s.cls.fields.get(prop);
      if (f?.value) return this.evalStr(f.value, { ctx: s.ctx, cls: s.cls }, depth + 1);
      return [{ v: prop }];
    }
    // process.env.X / import.meta.env.X
    if (/^(process\.env|import\.meta\.env)$/.test(obj.text)) {
      const val = this.env[prop];
      if (val !== undefined) { this.usedEnv[prop] = val; return [{ lit: val }]; }
      return [{ v: prop }];
    }
    // environment.X (Angular) or any imported/top-level object literal constant
    if (obj.type === "identifier") {
      const objVal = this.resolveValue(obj.text, s);
      if (objVal?.node.type === "object") {
        const v = objProp(objVal.node, prop);
        if (v) {
          const parts = this.evalStr(v, { ctx: objVal.ctx }, depth + 1);
          if (parts.every((p) => "lit" in p)) this.usedEnv[`${obj.text}.${prop}`] = parts.map((p) => (p as { lit: string }).lit).join("");
          return parts;
        }
      }
    }
    return [{ v: varName(n.text) }];
  }

  private evalIdent(name: string, s: Scope, depth: number): Part[] {
    if (s.fn && isParam(s.fn, name)) return [{ v: name }];
    const local = this.lookupLocal(name, s);
    if (local) return this.evalStr(local, { ...s }, depth + 1);
    const res = this.resolveValue(name, s);
    if (res) return this.evalStr(res.node, { ctx: res.ctx }, depth + 1);
    return [{ v: name }];
  }

  /** Last `const/let name = value` in the enclosing function before the call. */
  private lookupLocal(name: string, s: Scope): SyntaxNode | undefined {
    if (!s.fn) return;
    let found: SyntaxNode | undefined;
    for (const n of walk(s.fn)) {
      if (n.type !== "variable_declarator" || (s.at !== undefined && n.startIndex > s.at)) continue;
      if (n.childForFieldName("name")?.text === name) found = n.childForFieldName("value") ?? undefined;
    }
    return found;
  }

  /** Top-level constant in this file, or an imported one. */
  private resolveValue(name: string, s: Scope): { node: SyntaxNode; ctx: FileCtx } | undefined {
    const top = s.ctx.topLevel.get(name);
    if (top && top.type !== "function_declaration" && top.type !== "class_declaration") return { node: top, ctx: s.ctx };
    const imp = this.resolveImport(s.ctx, name);
    return imp?.node ? { node: imp.node, ctx: imp.ctx } : undefined;
  }

  private resolveImport(ctx: FileCtx, local: string, depth = 0): { node?: SyntaxNode; ctx: FileCtx; name: string } | undefined {
    const imp = ctx.imports.get(local);
    if (!imp || depth > 5) return;
    const target = this.files.get(imp.from);
    if (!target) return;
    const exportedLocal = target.exports.get(imp.imported) ?? (imp.imported === "default" ? undefined : imp.imported);
    if (!exportedLocal) return;
    const node = target.topLevel.get(exportedLocal);
    if (node) return { node, ctx: target, name: exportedLocal };
    // re-export: export { x } from './y' / import then export
    if (target.imports.has(exportedLocal)) return this.resolveImport(target, exportedLocal, depth + 1);
    return { ctx: target, name: exportedLocal };
  }

  /* ---------------- unit call graph ---------------- */

  private resolveUnitCall(call: SyntaxNode, s: Scope): string | undefined {
    const f = call.childForFieldName("function");
    if (!f) return;
    // this.method()
    if (f.type === "member_expression") {
      const obj = f.childForFieldName("object")!;
      const prop = f.childForFieldName("property")?.text ?? "";
      if (obj.type === "this" && s.cls?.methods.has(prop)) return `${s.ctx.file}#${s.cls.name}.${prop}`;
      // this.ownerService.getOwnerById()
      if (obj.type === "member_expression" && obj.childForFieldName("object")?.type === "this" && s.cls) {
        const field = s.cls.fields.get(obj.childForFieldName("property")!.text);
        const typeName = field?.type?.replace(/<.*$/, "").trim() ?? field?.value?.text.match(/^inject\(\s*([A-Za-z0-9_]+)/)?.[1];
        if (typeName) return this.classMethodId(s.ctx, typeName, prop);
      }
      // ordersApi.list() — imported or local object literal / class instance
      if (obj.type === "identifier") {
        const top = s.ctx.topLevel.has(obj.text) ? { ctx: s.ctx, name: obj.text } : this.resolveImport(s.ctx, obj.text);
        if (top) {
          const node = top.ctx.topLevel.get(top.name);
          if (node?.type === "object") return `${top.ctx.file}#${top.name}.${prop}`;
          if (top.ctx.classes.has(top.name)) return `${top.ctx.file}#${top.name}.${prop}`;
        }
        // injected via local variable: const svc = inject(OwnerService); svc.get()
        const local = this.lookupLocal(obj.text, s);
        const injected = local?.text.match(/^inject\(\s*([A-Za-z0-9_]+)/)?.[1];
        if (injected) return this.classMethodId(s.ctx, injected, prop);
      }
      return;
    }
    if (f.type === "identifier") {
      if (s.ctx.topLevel.has(f.text) && fnNode(s.ctx.topLevel.get(f.text)!)) return `${s.ctx.file}#${f.text}`;
      const res = this.resolveImport(s.ctx, f.text);
      if (res?.node && fnNode(res.node)) return `${res.ctx.file}#${res.name}`;
    }
    return;
  }

  private classMethodId(ctx: FileCtx, className: string, method: string): string | undefined {
    const local = ctx.classes.get(className);
    if (local) return `${ctx.file}#${className}.${method}`;
    const res = this.resolveImport(ctx, className);
    if (res?.ctx.classes.has(res.name)) return `${res.ctx.file}#${res.name}.${method}`;
    return;
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function fnNode(n: SyntaxNode | undefined | null): SyntaxNode | undefined {
  if (!n) return;
  if (["function_declaration", "arrow_function", "function_expression", "function", "method_definition", "generator_function_declaration"].includes(n.type)) return n;
  // export default memo(function X(){}) / forwardRef(...)
  if (n.type === "call_expression") {
    const a = n.childForFieldName("arguments")?.namedChildren[0];
    if (a && ["arrow_function", "function_expression", "function"].includes(a.type)) return a;
  }
  return;
}

function containsJsx(fn: SyntaxNode): boolean {
  for (const n of walk(fn)) if (n.type === "jsx_element" || n.type === "jsx_self_closing_element" || n.type === "jsx_fragment") return true;
  return false;
}

function isParam(fn: SyntaxNode, name: string): boolean {
  const params = fn.childForFieldName("parameters") ?? fn.childForFieldName("parameter");
  if (!params) return false;
  if (params.type === "identifier") return params.text === name;
  for (const n of walk(params)) if ((n.type === "identifier" || n.type === "shorthand_property_identifier_pattern") && n.text === name) return true;
  return false;
}

function objProp(obj: SyntaxNode, key: string): SyntaxNode | undefined {
  for (const p of obj.namedChildren) {
    if (p.type === "pair" && unquoteJs(p.childForFieldName("key")?.text ?? "") === key) return p.childForFieldName("value") ?? undefined;
    if (p.type === "shorthand_property_identifier" && p.text === key) return p;
  }
  return;
}

function methodFromObj(obj: SyntaxNode): HttpMethod | "UNKNOWN" {
  const m = objProp(obj, "method");
  if (!m) return obj.namedChildren.some((c) => c.type === "spread_element") ? "UNKNOWN" : "GET";
  return m.type === "string" ? (unquoteJs(m.text).toUpperCase() as HttpMethod) : "UNKNOWN";
}

function unquoteJs(t: string): string { return t.replace(/^["'`]|["'`]$/g, ""); }

/** "this.owner.id" -> "id"; "params.ownerId" -> "ownerId" */
function varName(t: string): string {
  const clean = t.replace(/\(.*$/s, "").replace(/[?!]/g, "");
  return clean.split(".").pop()!.replace(/[^A-Za-z0-9_$]/g, "") || "var";
}

function renderParts(parts: Part[]): { url: string; unresolved: string[] } {
  const unresolved: string[] = [];
  let url = "";
  parts.forEach((p, i) => {
    if ("lit" in p) url += p.lit;
    else {
      url += `{${p.v}}`;
      // a variable at the very start is a base URL we couldn't resolve
      if (i === 0) unresolved.push(p.v);
    }
  });
  return { url: url.replace(/([^:])\/{2,}/g, "$1/"), unresolved };
}

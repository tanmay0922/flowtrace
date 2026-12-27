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
  /** Written inside a wrapper like get(path) that nobody calls with a readable URL. */
  wrapper?: true;
  /** Answered by a file in public/, not by the backend. */
  asset?: true;
  /** The URL is edited (`url = url.replace(…)`, `url += id`) in a way that isn't followed. */
  approximate?: true;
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
  stars: string[];                                          // export * from
}

/** `param`: the variable is a parameter of a function around the call, so its callers know the value. */
type Part = { lit: string; /** the code goes on to change this value */ changed?: boolean } | { v: string; param?: boolean };
interface Draft { client: ApiCall["client"]; method: ApiCall["method"]; methodParam?: boolean; parts: Part[]; urlNode: SyntaxNode; typeArgs?: string }
type Verb = { method: ApiCall["method"]; param?: boolean };

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const SKIP_FILE = /(\.spec|\.test|\.stories|\.d)\.[jt]sx?$|(^|\/)(e2e|cypress|__tests__|__mocks__|playwright)\/|^((?!(src|app|pages|components|lib|features)\/)[^/]+\/)*(docs|scripts|tools|public|static)\//;

export const indexFrontend = (rootDir: string, opts: { exclude?: string[] } = {}): Promise<FrontendIndex> => withTrees(() => indexFrontendFiles(rootDir, opts));

async function indexFrontendFiles(rootDir: string, opts: { exclude?: string[] }): Promise<FrontendIndex> {
  const root = path.resolve(rootDir);
  const all = await listFiles(root);
  const warnings: string[] = [];
  const exclude = new Set(opts.exclude ?? []);
  const srcFiles = all.filter((f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f) && !SKIP_FILE.test(f) && !/\.config\.[jt]s$/.test(f));

  const env = await readDotEnv(root, all);
  const imports = await readImportRules(root, all);

  const files = new Map<string, FileCtx>();
  for (const f of srcFiles) {
    try { files.set(f, await parseFile(root, f, srcFiles, imports)); }
    catch (e) { if (exclude.has(f)) continue; warnings.push(`parse failed: ${f} (${(e as Error).message})`); }
  }

  const ix = new Indexer(files, env, warnings, exclude);
  ix.run();

  // fetch('/locales/en.json') is served from public/
  const assets = all.filter((f) => /(^|\/)public\//.test(f)).map((f) => f.replace(/^(.*\/)?public\//, "/"));
  // Angular serves src/assets at /assets
  for (const c of ix.apiCalls) if (c.method === "GET" && /^(\.?\/)?assets\/[^?]*\.\w+(\?|$)/.test(c.url)) c.asset = true;
  for (const c of assets.length ? ix.apiCalls : []) {
    const p = c.url.replace(/^\{[^}]*\}(?=\/)/, "").split(/[?#]/)[0];
    if (!p.startsWith("/") || !/\.\w+$/.test(p)) continue;
    const re = new RegExp(`^${p.split(/\{[^}]*\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}$`);
    if (assets.some((a) => re.test(a))) c.asset = true;
  }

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

async function parseFile(root: string, file: string, allFiles: string[], imports: ImportRules): Promise<FileCtx> {
  const src = await readFile(path.join(root, file), "utf8");
  const lang: Lang = file.endsWith(".ts") ? "typescript" : "tsx"; // tsx grammar also parses js/jsx
  const rootNode = await parseSource(lang, src);
  const ctx: FileCtx = { file, src, root: rootNode, imports: new Map(), topLevel: new Map(), exports: new Map(), classes: new Map(), stars: [] };

  for (const stmt of rootNode.namedChildren) {
    if (stmt.type === "import_statement") {
      const source = stmt.childForFieldName("source")?.text.replace(/^["']|["']$/g, "") ?? "";
      const from = resolveModule(file, source, allFiles, imports);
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
    const from = isExport ? stmt.childForFieldName("source") : undefined;
    if (from) {
      const target = resolveModule(file, unquoteJs(from.text), allFiles, imports);
      const clause = stmt.namedChildren.find((c) => c.type === "export_clause");
      if (!clause) ctx.stars.push(target);
      for (const spec of clause?.namedChildren ?? []) {
        // export { a as b } from './x': an import and an export in one
        const name = spec.childForFieldName("name")?.text ?? spec.text;
        const alias = spec.childForFieldName("alias")?.text ?? name;
        ctx.imports.set(`export:${alias}`, { from: target, imported: name });
        ctx.exports.set(alias, `export:${alias}`);
      }
      continue;
    }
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
    if (decl.type === "enum_declaration") {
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
        // this.client = axios.create(…)
        for (const st of m.childForFieldName("body")?.namedChildren ?? []) {
          const a = st.type === "expression_statement" ? st.namedChildren[0] : undefined;
          const left = a?.type === "assignment_expression" ? a.childForFieldName("left") : undefined;
          if (left?.type !== "member_expression" || left.childForFieldName("object")?.type !== "this") continue;
          const fn = left.childForFieldName("property")!.text;
          if (!fields.get(fn)?.value) fields.set(fn, { value: a!.childForFieldName("right") ?? undefined, type: fields.get(fn)?.type });
        }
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

/** What a bare import such as "@/lib/api" or "@acme/services" means. In a monorepo every app has its own rules. */
interface ImportRules { aliases: { dir: string; list: [string, string][] }[]; packages: [string, string][] }

async function readImportRules(root: string, all: string[]): Promise<ImportRules> {
  const dirOf = (f: string) => (f.includes("/") ? path.posix.dirname(f) : "");
  const aliases: ImportRules["aliases"] = [];
  for (const dir of new Set(["", ...all.filter((f) => /(^|\/)(tsconfig(\.app)?|jsconfig)\.json$/.test(f)).map(dirOf)])) {
    const list = await readPathAliases(path.join(root, dir));
    if (list.length) aliases.push({ dir, list: list.map(([from, to]) => [from, path.posix.normalize(path.posix.join(dir, to))]) });
  }
  const packages: [string, string][] = [];
  for (const f of all.filter((f) => /\/package\.json$/.test(f))) {
    try { const { name } = JSON.parse(await readFile(path.join(root, f), "utf8")); if (typeof name === "string") packages.push([name, dirOf(f)]); } catch { /* not ours to report */ }
  }
  return { aliases: aliases.sort((a, b) => b.dir.length - a.dir.length), packages };
}

function resolveModule(fromFile: string, spec: string, allFiles: string[], rules: ImportRules): string {
  const known = asSet(allFiles);
  const onDisk = (t: string) => ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"].map((e) => t + e).find((x) => known.has(x));
  if (spec.startsWith(".")) { const t = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec)); return onDisk(t) ?? t; }
  let guess: string | undefined;
  for (const { dir, list } of rules.aliases) { // the closest tsconfig first
    if (dir && !fromFile.startsWith(dir + "/")) continue;
    const hit = list.find(([prefix]) => spec.startsWith(prefix));
    if (!hit) continue;
    const t = path.posix.normalize(hit[1] + spec.slice(hit[0].length));
    const found = onDisk(t);
    if (found) return found;
    guess ??= t;
  }
  for (const [name, dir] of rules.packages) {
    if (spec !== name && !spec.startsWith(name + "/")) continue;
    const sub = spec.slice(name.length + 1);
    for (const t of sub ? [`${dir}/${sub}`, `${dir}/src/${sub}`] : [`${dir}/src`, `${dir}/src/index`, `${dir}`, `${dir}/lib`]) { const found = onDisk(t); if (found) return found; }
  }
  return guess ?? spec; // a package from npm, e.g. "axios"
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

interface Bound { node: SyntaxNode; scope: Scope }
interface Scope {
  ctx: FileCtx; cls?: ClassInfo; fn?: SyntaxNode; at?: number;
  /** Arguments of the call that got us here, by parameter name. undefined = not passed. */
  bind?: Map<string, Bound | undefined>;
  /** Scope of the function this one is written in (a callback inside a hook). */
  outer?: Scope;
  /** Arguments collected by a rest parameter: (base, ...ids) */
  rest?: { name: string; args: Bound[] };
}
interface Callee { fn: SyntaxNode; scope: Scope; key: string }
const MAX_HOPS = 6;

class Indexer {
  units = new Map<string, Unit>();
  apiCalls: ApiCall[] = [];
  usedEnv: Record<string, string> = {};
  private expanded = new Set<string>();                       // wrappers whose callers were resolved
  private generic: { call: ApiCall; owners: string[] }[] = [];   // the calls written inside those wrappers
  /** Evaluation steps left for one URL: branches multiply, so depth alone is no limit. */
  private fuel = 0;
  private innerCache = new Map<string, SyntaxNode[] | "busy">();
  private localCache = new Map<string, Map<string, SyntaxNode[]>>();

  constructor(private files: Map<string, FileCtx>, private env: Record<string, string>, private warnings: string[], private serverFiles = new Set<string>()) {}

  run() {
    for (const ctx of this.files.values()) {
      if (this.serverFiles.has(ctx.file)) continue; // kept only for the helpers it shares with the browser code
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
    // fetch(url) inside a wrapper says nothing once every caller is known by its real URL
    const gone = new Set(this.generic.filter((g) => g.owners.some((o) => this.expanded.has(o))).map((g) => g.call));
    this.apiCalls = this.apiCalls.filter((c) => !gone.has(c));
    for (const c of gone) { const u = this.units.get(c.unitId); if (u) u.apiCalls = u.apiCalls.filter((id) => this.apiCalls.some((a) => a.id === id && a.unitId === u.id)); }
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
        // the same request reached along two paths through a wrapper is still one request
        const same = new Set<string>();
        const drafts = this.draftsAt(n, scope).filter((d) => { const k = `${d.method} ${renderParts(d.parts).url}`; return !same.has(k) && !!same.add(k); });
        if (drafts.length) {
          for (const d of drafts) {
            const api = this.toApiCall(d, n, ctx, id);
            this.apiCalls.push(api); unit.apiCalls.push(api.id);
            if (this.isGeneric(d)) {
              const owners: string[] = [fnKey(ctx, fn)];
              for (let f = enclosingFn(n); f && f.startIndex > fn.startIndex; f = enclosingFn(f)) owners.push(fnKey(ctx, f));
              api.wrapper = true;
              this.generic.push({ call: api, owners });
            }
          }
          continue;
        }
        const target = this.resolveUnitCall(n, scope);
        if (target && target !== id && !unit.calls.includes(target)) unit.calls.push(target);
      }
    }
    this.units.set(id, unit);
  }

  /* ---------------- HTTP call detection ---------------- */

  /** The request(s) this call makes: directly, or by handing its arguments to a wrapper. */
  private draftsAt(call: SyntaxNode, s: Scope, hops = 0): Draft[] {
    const direct = this.directDraft(call, s);
    if (direct) return [direct];
    if (hops >= MAX_HOPS) return [];
    const f = call.childForFieldName("function");
    const target = f && this.resolveCallee(f, s, 0);
    if (!target || (s.fn && target.key === fnKey(s.ctx, s.fn))) return [];
    const inner = this.wrapperCalls(target, hops);
    if (!inner.length) return [];
    const bound: Scope = { ...target.scope, bind: this.bindArgs(target.fn, call, s) };
    const out = inner.flatMap((n) => this.draftsAt(n, { ...bound, at: n.startIndex }, hops + 1));
    if (out.length) this.expanded.add(target.key);
    return out;
  }

  /** Calls inside a function whose URL or method only its callers know. */
  private wrapperCalls(t: Callee, hops: number): SyntaxNode[] {
    const hit = this.innerCache.get(t.key);
    if (hit) return hit === "busy" ? [] : hit;
    if (!t.fn.childForFieldName("parameters")?.namedChildren.length && !t.fn.childForFieldName("parameter")) { this.innerCache.set(t.key, []); return []; }
    this.innerCache.set(t.key, "busy");
    const out: SyntaxNode[] = [];
    for (const n of walk(t.fn)) {
      if (n.type !== "call_expression") continue;
      if (this.draftsAt(n, { ...t.scope, bind: undefined, at: n.startIndex }, hops + 1).some((d) => this.isGeneric(d))) out.push(n);
    }
    this.innerCache.set(t.key, out);
    return out;
  }

  private isGeneric(d: Draft): boolean {
    if (d.methodParam) return true;
    let before = "";
    for (const p of d.parts) {
      if ("lit" in p) { before += p.lit; if (/[?#]/.test(before)) return false; continue; }
      if (p.param && !/query|params|search|^qs$|suffix/i.test(p.v)) {
        if (/path|url|endpoint|route|uri|href|resource/i.test(p.v)) return true;
        // nothing but a base in front: `${API}${x}`, `/api/${x}`
        if (/^(https?:\/\/[^/]*)?(\{\})*\/?(api\/?)?(v\d+\/?)?$/i.test(before)) return true;
      }
      before += "{}";
    }
    return false;
  }

  private restArgs(fn: SyntaxNode, call: SyntaxNode, s: Scope): Scope["rest"] {
    const params = (fn.childForFieldName("parameters")?.namedChildren ?? []).filter((c) => c.type !== "comment");
    const last = params.at(-1) && readParam(params.at(-1)!).pattern;
    const args = (call.childForFieldName("arguments")?.namedChildren ?? []).filter((a) => a.type !== "comment");
    if (last?.type !== "rest_pattern" || args.some((a) => a.type === "spread_element")) return;
    return { name: last.namedChildren[0]?.text ?? "", args: args.slice(params.length - 1).map((node) => ({ node, scope: s })) };
  }

  private bindArgs(fn: SyntaxNode, call: SyntaxNode, s: Scope): Map<string, Bound | undefined> {
    const out = new Map<string, Bound | undefined>();
    const args = (call.childForFieldName("arguments")?.namedChildren ?? []).filter((a) => a.type !== "comment");
    const single = fn.childForFieldName("parameter");
    const params = single ? [single] : (fn.childForFieldName("parameters")?.namedChildren ?? []).filter((c) => c.type !== "comment");
    const spread = args.findIndex((a) => a.type === "spread_element");
    params.forEach((raw, i) => {
      const { pattern, dflt } = readParam(raw);
      if (spread >= 0 && i >= spread) return;              // get(...args): leave them unknown
      const arg: Bound | undefined = args[i] ? { node: args[i], scope: s } : dflt ? { node: dflt, scope: { ctx: s.ctx } } : undefined;
      if (pattern?.type === "identifier") out.set(pattern.text, arg);
      // request({ url, method = 'GET' })
      if (pattern?.type === "object_pattern") {
        const obj = arg && this.objectOf(arg.node, arg.scope, 0);
        for (const [key, name, d] of patternKeys(pattern)) {
          const v = obj && objProp(obj.node, key);
          if (v) out.set(name, { node: v, scope: obj.scope });
          else if (obj && !hasSpread(obj.node)) out.set(name, d ? { node: d, scope: s } : undefined);
        }
      }
    });
    return out;
  }

  /** The object literal behind an expression, if there is one. */
  private objectOf(n: SyntaxNode, s: Scope, depth: number): Bound | undefined {
    if (depth > 8) return;
    n = unwrap(n);
    if (n.type === "object") return { node: n, scope: s };
    if (n.type === "identifier" || n.type === "shorthand_property_identifier") {
      const v = this.valueOf(n, s);
      return v && v !== "missing" && v !== "param" ? this.objectOf(v.node, v.scope, depth + 1) : undefined;
    }
    return;
  }

  /** What a name stands for here: an argument, a local, a destructured property, a module constant. */
  private valueOf(id: SyntaxNode, s: Scope): Bound | "missing" | "param" | undefined {
    const name = id.text;
    // parameters of functions between the name and s.fn, innermost first
    for (let f = enclosingFn(id); f; f = enclosingFn(f)) {
      if (isParam(f, name)) {
        if (s.bind?.has(name)) return s.bind.get(name) ?? "missing";
        if (!s.fn || f.startIndex >= s.fn.startIndex) return "param";
      }
      if (s.fn && f.startIndex <= s.fn.startIndex) break;
    }
    if (s.bind?.has(name)) return s.bind.get(name) ?? "missing";
    for (let o: Scope | undefined = s; o; o = o.outer) {
      if (o !== s && o.fn && isParam(o.fn, name)) return o.bind?.has(name) ? o.bind.get(name) ?? "missing" : "param";
      const local = this.lookupLocal(name, o);
      if (local) return { node: local, scope: o };
      const d = this.destructured(name, o);
      if (d) return d;
    }
    const res = this.resolveValue(name, s);
    return res && { node: res.node, scope: { ctx: res.ctx } };
  }

  /** const { apiUrl = '' } = options */
  private destructured(name: string, s: Scope): Bound | undefined {
    if (!s.fn) return;
    for (const v of this.locals(s).get(`{${name}}`) ?? []) {
      const hit = patternKeys(v.childForFieldName("name")!).find((k) => k[1] === name);
      const from = v.childForFieldName("value");
      if (!hit || !from) continue;
      const obj = this.objectOf(from, s, 0);
      const val = obj && objProp(obj.node, hit[0]);
      if (val) return { node: val, scope: obj.scope };
      if (obj && hit[2] && !hasSpread(obj.node)) return { node: hit[2], scope: s };
      const src = from.type === "identifier" ? this.valueOf(from, s) : undefined;
      if (src === "missing" && hit[2]) return { node: hit[2], scope: s };
    }
    return;
  }

  /* ---------------- which function does this call? ---------------- */

  private resolveCallee(f: SyntaxNode, s: Scope, depth: number): Callee | undefined {
    if (depth > 8) return;
    f = unwrap(f);
    if (f.type === "identifier" || f.type === "shorthand_property_identifier") return this.functionNamed(f.text, s, depth);
    if (f.type !== "member_expression") return;
    const obj = unwrap(f.childForFieldName("object")!), prop = f.childForFieldName("property")?.text ?? "";
    return this.memberFn(obj, prop, s, depth + 1);
  }

  private functionNamed(name: string, s: Scope, depth: number): Callee | undefined {
    if (depth > 8) return;
    for (let o: Scope | undefined = s; o; o = o.outer) {
      if (!o.fn) continue;
      if (isParam(o.fn, name)) { const b = o.bind?.get(name); return b && this.asFunction(b.node, b.scope, depth + 1); }
      const local = this.locals(o).get(name)?.at(-1);
      if (local) return this.asFunction(local, o, depth + 1);
      // const { get, post: send } = useApi()
      const d = this.locals(o).get(`{${name}}`)?.at(-1);
      const key = d && patternKeys(d.childForFieldName("name")!).find((k) => k[1] === name)?.[0];
      const from = d?.childForFieldName("value");
      if (key && from) return this.memberFn(from, key, o, depth + 1);
    }
    const top = s.ctx.topLevel.get(name);
    if (top) return this.asFunction(top, { ctx: s.ctx }, depth + 1);
    const imp = this.resolveImport(s.ctx, name);
    return imp?.node && this.asFunction(imp.node, { ctx: imp.ctx }, depth + 1);
  }

  private asFunction(n: SyntaxNode, s: Scope, depth: number): Callee | undefined {
    n = unwrap(n);
    const fn = fnNode(n);
    if (fn) return { fn, scope: { ctx: s.ctx, cls: s.cls, fn, outer: s.fn ? s : undefined }, key: fnKey(s.ctx, fn) };
    if (n.type === "identifier" || n.type === "member_expression") return this.resolveCallee(n, s, depth + 1);
    return;
  }

  /** The function at `value.prop`: object literal, class instance, hook / factory result, namespace import. */
  private memberFn(value: SyntaxNode, prop: string, s: Scope, depth: number): Callee | undefined {
    if (depth > 8) return;
    value = unwrap(value);
    if (value.type === "object") {
      for (const p of value.namedChildren) {
        const key = unquoteJs(p.childForFieldName("key")?.text ?? p.childForFieldName("name")?.text ?? (p.type === "shorthand_property_identifier" ? p.text : ""));
        if (key !== prop) continue;
        if (p.type === "shorthand_property_identifier") return this.functionNamed(prop, s, depth + 1);
        return this.asFunction(p.type === "method_definition" ? p : p.childForFieldName("value")!, s, depth + 1);
      }
      return;
    }
    if (value.type === "this" && s.cls) return this.classFn(s.ctx, s.cls, prop, depth);
    if (value.type === "new_expression") {
      const c = this.classNamed(value.childForFieldName("constructor")?.text ?? "", s.ctx);
      return c && this.classFn(c.ctx, c.cls, prop, depth);
    }
    if (value.type === "call_expression") {
      const inject = /^inject\(\s*(\w+)/.exec(value.text)?.[1];
      if (inject) { const c = this.classNamed(inject, s.ctx); return c && this.classFn(c.ctx, c.cls, prop, depth); }
      const made = this.resolveCallee(value.childForFieldName("function")!, s, depth + 1);
      if (!made) return;
      const scope: Scope = { ...made.scope, bind: this.bindArgs(made.fn, value, s) };
      for (const r of returned(made.fn)) { const hit = this.memberFn(r, prop, scope, depth + 1); if (hit) return hit; }
      return;
    }
    if (value.type === "member_expression") {
      // this.api.get(): a field that is typed or initialised
      const o = value.childForFieldName("object")!, name = value.childForFieldName("property")!.text;
      if (o.type === "this" && s.cls) {
        const field = this.fieldOf(s.ctx, s.cls, name);
        const c = field?.type && this.classNamed(field.type.replace(/<.*$/s, "").trim(), field.ctx);
        if (c) return this.classFn(c.ctx, c.cls, prop, depth);
        return field?.value && this.memberFn(field.value, prop, { ctx: field.ctx, cls: field.cls }, depth + 1);
      }
      return;
    }
    if (value.type !== "identifier") return;
    const ns = s.ctx.imports.get(value.text);
    if (ns?.imported === "*") { // import * as http from './http'
      const t = this.files.get(ns.from);
      const hit = t && this.exportOf(t, prop);
      return hit?.node && this.asFunction(hit.node, { ctx: hit.ctx }, depth + 1);
    }
    const own = this.classNamed(value.text, s.ctx);
    if (own && !s.fn) return this.classFn(own.ctx, own.cls, prop, depth);
    const v = this.valueOf(value, s);
    if (v && v !== "missing" && v !== "param") return this.memberFn(v.node, prop, v.scope, depth + 1);
    return own && this.classFn(own.ctx, own.cls, prop, depth);
  }

  private classNamed(name: string, ctx: FileCtx): { ctx: FileCtx; cls: ClassInfo } | undefined {
    const local = ctx.classes.get(name);
    if (local) return { ctx, cls: local };
    const r = this.resolveImport(ctx, name);
    const cls = r?.ctx.classes.get(r.name);
    return cls && { ctx: r!.ctx, cls };
  }
  /** A field of this class or of one it extends. */
  private fieldOf(ctx: FileCtx, cls: ClassInfo, name: string, depth = 0): { value?: SyntaxNode; type?: string; ctx: FileCtx; cls: ClassInfo } | undefined {
    const own = cls.fields.get(name);
    if (own) return { ...own, ctx, cls };
    const up = depth < 6 ? this.baseClass(ctx, cls) : undefined;
    return up && this.fieldOf(up.ctx, up.cls, name, depth + 1);
  }
  private baseClass(ctx: FileCtx, cls: ClassInfo) {
    const base = /\bextends\s+(\w+)/.exec(cls.node.text.slice(0, 300).split("{")[0])?.[1];
    return base ? this.classNamed(base, ctx) : undefined;
  }

  private classFn(ctx: FileCtx, cls: ClassInfo, prop: string, depth: number): Callee | undefined {
    const m = cls.methods.get(prop);
    if (m) return { fn: m, scope: { ctx, cls, fn: m }, key: fnKey(ctx, m) };
    const f = cls.fields.get(prop)?.value;
    if (f) return this.asFunction(f, { ctx, cls }, depth + 1);
    const up = depth < 6 ? this.baseClass(ctx, cls) : undefined;
    return up && this.classFn(up.ctx, up.cls, prop, depth + 1);
  }

  /** { method } in fetch options, following spreads, defaults and arguments. */
  private verbOf(opts: SyntaxNode | undefined, s: Scope, depth = 0): Verb {
    if (!opts) return { method: "GET" };
    opts = unwrap(opts);
    if (depth > 6) return { method: "UNKNOWN" };
    if (opts.type === "undefined") return { method: "GET" };
    if (opts.type === "identifier") {
      const v = this.valueOf(opts, s);
      if (v === "missing") return { method: "GET" };
      if (v === "param") return { method: "UNKNOWN", param: true };
      return v ? this.verbOf(v.node, v.scope, depth + 1) : { method: "UNKNOWN" };
    }
    if (opts.type !== "object") return { method: "UNKNOWN" };
    // later properties win, as in JS
    for (const p of [...opts.namedChildren].reverse()) {
      if (p.type === "spread_element") {
        // ...(body && { headers }): no method in there
        if (p.namedChildren[0]?.type !== "identifier" && !/\bmethod\b/.test(p.text)) continue;
        const inner = p.namedChildren[0] && this.verbOf(p.namedChildren[0], s, depth + 1);
        if (inner && inner.method !== "GET") return inner;
        continue;
      }
      if (p.type === "shorthand_property_identifier" && p.text === "method") return this.verbText(p, s, depth + 1);
      if (p.type === "pair" && unquoteJs(p.childForFieldName("key")!.text) === "method") return this.verbText(p.childForFieldName("value")!, s, depth + 1);
    }
    return { method: "GET" };
  }
  private verbText(n: SyntaxNode, s: Scope, depth: number): Verb {
    n = unwrap(n);
    if (depth > 8) return { method: "UNKNOWN" };
    if (n.type === "string" || (n.type === "template_string" && !n.namedChildren.some((c) => c.type === "template_substitution"))) {
      const t = unquoteJs(n.text).toUpperCase();
      return { method: HTTP_VERBS.has(t.toLowerCase()) ? (t as HttpMethod) : "UNKNOWN" };
    }
    if (n.type === "identifier" || n.type === "shorthand_property_identifier") {
      const v = this.valueOf(n, s);
      if (v === "missing") return { method: "GET" };
      if (v === "param") return { method: "UNKNOWN", param: true };
      return v ? this.verbText(v.node, v.scope, depth + 1) : { method: "UNKNOWN" };
    }
    if (n.type === "binary_expression" && /^(\?\?|\|\|)$/.test(n.childForFieldName("operator")?.text ?? "")) {
      // options.method || 'GET'
      const left = unwrap(n.childForFieldName("left")!);
      if (left.type === "member_expression") {
        const o = left.childForFieldName("object")!;
        const from = o.type === "identifier" ? this.valueOf(o, s) : undefined;
        if (from === "param") return { method: "UNKNOWN", param: true };
        const obj = from && from !== "missing" ? this.objectOf(from.node, from.scope, 0) : undefined;
        if (from && from !== "missing" && !obj) return { method: "UNKNOWN" };
        const v = obj && objProp(obj.node, left.childForFieldName("property")!.text);
        if (v) return this.verbText(v, obj.scope, depth + 1);
        return this.verbText(n.childForFieldName("right")!, s, depth + 1);
      }
      if (left.type === "identifier") {
        const v = this.valueOf(left, s);
        if (v === "param") return { method: "UNKNOWN", param: true };
        return v && v !== "missing" ? this.verbText(v.node, v.scope, depth + 1) : this.verbText(n.childForFieldName("right")!, s, depth + 1);
      }
      return { method: "UNKNOWN" };
    }
    if (n.type === "member_expression") {
      const o = n.childForFieldName("object")!;
      const from = o.type === "identifier" ? this.valueOf(o, s) : undefined;
      if (from === "param") return { method: "UNKNOWN", param: true };
      const obj = from && from !== "missing" ? this.objectOf(from.node, from.scope, 0) : undefined;
      const v = obj && objProp(obj.node, n.childForFieldName("property")!.text);
      if (v) return this.verbText(v, obj.scope, depth + 1);
    }
    if (n.type === "call_expression" && /\.toUpperCase$/.test(n.childForFieldName("function")!.text)) return this.verbText(n.childForFieldName("function")!.childForFieldName("object")!, s, depth + 1);
    return { method: "UNKNOWN" };
  }

  /** One id per call: a line may hold several (`fetch(a); fetch(b)`), and so may one position (a wrapper that makes two requests). */
  private callId(at: string): string {
    const n = (this.idsUsed.get(at) ?? 0) + 1;
    this.idsUsed.set(at, n);
    return n === 1 ? at : `${at}#${n}`;
  }
  private idsUsed = new Map<string, number>();

  private toApiCall(d: Draft, call: SyntaxNode, ctx: FileCtx, unitId: string): ApiCall {
    const { url, unresolved } = renderParts(d.parts);
    const line = call.startPosition.row + 1;
    const arg = call.childForFieldName("arguments")?.namedChildren[0] ?? d.urlNode;
    return {
      id: this.callId(`${ctx.file}:${line}:${call.startPosition.column + 1}`), method: d.method, url, urlExpr: arg.text.replace(/\s+/g, " ").slice(0, 160), client: d.client,
      loc: { file: ctx.file, line }, unitId, responseType: call.childForFieldName("type_arguments")?.text.replace(/^<|>$/g, "") || undefined, unresolved,
      ...(d.parts.some((p) => "lit" in p && p.changed) ? { approximate: true } : {}),
    };
  }

  private directDraft(call: SyntaxNode, s: Scope): Draft | undefined {
    this.fuel = 3000;
    const fnExpr = call.childForFieldName("function");
    const args = call.childForFieldName("arguments")?.namedChildren ?? [];
    if (!fnExpr) return;

    let client: ApiCall["client"] | undefined;
    let method: ApiCall["method"] = "UNKNOWN";
    let verb: Verb | undefined;
    let urlNode: SyntaxNode | undefined;
    let base: Part[] = [];

    if (fnExpr.type === "identifier" && fnExpr.text === "fetch" && !s.ctx.imports.has("fetch")) {
      client = "fetch";
      urlNode = args[0];
      verb = this.verbOf(args[1], s);
    } else if (fnExpr.type === "identifier" && /^swr(\/|$)/.test(s.ctx.imports.get(fnExpr.text)?.from ?? "")) {
      // useSWR('/api/x', fetcher), useSWR(id ? `/api/x/${id}` : null, fetcher)
      let key = args[0];
      if (key?.type === "ternary_expression") key = [key.childForFieldName("consequence"), key.childForFieldName("alternative")].find((x) => x && /string/.test(x.type)) ?? key;
      if (key?.type === "binary_expression" && key.childForFieldName("operator")?.text === "&&") key = key.childForFieldName("right") ?? key;
      if (!key || !/string$/.test(key.type) || !/^["'`]\//.test(key.text)) return;
      client = "fetch"; urlNode = key;
      method = /mutation/.test(s.ctx.imports.get(fnExpr.text)!.from) ? "UNKNOWN" : "GET";
    } else if (fnExpr.type === "identifier" && s.ctx.imports.get(fnExpr.text)?.from === "@angular/common/http" && s.ctx.imports.get(fnExpr.text)!.imported === "httpResource") {
      // httpResource(() => `/api/x/${id()}`), httpResource(() => ({ url, method }))
      const made = args[0] && fnNode(args[0]) ? returned(fnNode(args[0])!) : [];
      const val = made.find((r) => r.type === "object" || /string$/.test(r.type)) ?? made.find((r) => !/^(undefined|null)$/.test(r.text));
      if (!val) return;
      client = "angular-http"; method = "GET";
      if (val.type === "object") { urlNode = objProp(val, "url"); verb = this.verbOf(val, s); } else urlNode = val;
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
        else if (args[0]?.type === "object") { urlNode = objProp(args[0], "url"); verb = this.verbOf(args[0], s); }
      } else return;
    } else if (fnExpr.type === "identifier") {
      // axios(config) / axios(url, config) / instance(config)
      const kind = this.httpClientKind(fnExpr, s);
      if (!kind || kind.client !== "axios") return;
      client = "axios"; base = kind.base;
      if (args[0]?.type === "object") { urlNode = objProp(args[0], "url"); verb = this.verbOf(args[0], s); }
      else { urlNode = args[0]; verb = this.verbOf(args[1], s); }
    } else return;

    if (!client || !urlNode) return;
    return { client, method: verb?.method ?? method, methodParam: verb?.param, parts: [...base, ...this.evalStr(urlNode, s, 0)], urlNode };
  }

  /** Is this expression an Angular HttpClient or an axios (instance)? */
  private httpClientKind(obj: SyntaxNode, s: Scope, depth = 0): { client: ApiCall["client"]; base: Part[] } | undefined {
    if (depth > 4) return;
    // this.http
    if (obj.type === "member_expression" && obj.childForFieldName("object")?.type === "this" && s.cls) {
      const f = this.fieldOf(s.ctx, s.cls, obj.childForFieldName("property")!.text);
      if (!f) return;
      if (f.type?.includes("HttpClient") || /inject\(\s*HttpClient\s*\)/.test(f.value?.text ?? "")) return { client: "angular-http", base: [] };
      if (f.value && (/axios/.test(f.value.text) || /^create\(/.test(f.value.text))) return this.axiosFromValue(f.value, { ctx: f.ctx, cls: f.cls }, depth);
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

  /** baseURL of axios.create({ baseURL }). A constructor parameter is not something the caller of get() can fill in. */
  private baseOf(create: SyntaxNode, s: Scope): Part[] {
    const cfg = create.childForFieldName("arguments")?.namedChildren[0];
    const node = cfg?.type === "object" ? objProp(cfg, "baseURL") : undefined;
    if (node) return this.evalStr(node, s, 0).map(noParam);
    return cfg?.type === "object" && cfg.namedChildren.some((c) => c.type === "shorthand_property_identifier" && c.text === "baseURL") ? [{ v: "baseURL" }] : [];
  }

  private axiosFromValue(v: SyntaxNode, s: Scope, depth: number): { client: "axios"; base: Part[] } | undefined {
    if (v.type === "call_expression") {
      const f = v.childForFieldName("function");
      const named = f?.type === "identifier" ? s.ctx.imports.get(f.text) : undefined;
      if (named?.from === "axios" && named.imported === "create") return { client: "axios", base: this.baseOf(v, s) };
      if (f?.type === "member_expression" && f.childForFieldName("property")?.text === "create") {
        const objExpr = f.childForFieldName("object")!;
        if (!this.httpClientKind(objExpr, s, depth + 1)) return;
        return { client: "axios", base: this.baseOf(v, s) };
      }
    }
    if (v.type === "identifier") return this.httpClientKind(v, s, depth + 1) as { client: "axios"; base: Part[] } | undefined;
    return;
  }

  /* ---------------- URL evaluator ---------------- */

  evalStr(n: SyntaxNode | undefined | null, s: Scope, depth: number): Part[] {
    if (!n) return [{ v: "?" }];
    if (depth > 60 || --this.fuel < 0) return [{ v: varName(n.text) }];
    switch (n.type) {
      case "string": return [{ lit: unquoteJs(n.text) }];
      case "template_string": {
        const out: Part[] = [];
        let pos = n.startIndex + 1;
        for (const sub of n.namedChildren.filter((c) => c.type === "template_substitution")) {
          out.push({ lit: s.ctx.src.slice(pos, sub.startIndex) });
          let got = this.evalStr(sub.namedChildren[0], s, depth + 1);
          // `/files/${keyOf(src)}/`: a helper that may return "" still stands for a path segment here
          if (got.every((p) => "lit" in p && !p.lit) && s.ctx.src[sub.startIndex - 1] === "/" && sub.startIndex - 1 > n.startIndex && /[/`]/.test(s.ctx.src[sub.endIndex])) got = [{ v: varName(sub.namedChildren[0]?.text ?? "?") }];
          out.push(...got);
          pos = sub.endIndex;
        }
        out.push({ lit: s.ctx.src.slice(pos, n.endIndex - 1) });
        return out.filter((p) => !("lit" in p) || p.lit || p.changed);
      }
      case "parenthesized_expression": return this.evalStr(n.namedChildren[0], s, depth + 1);
      case "as_expression": case "non_null_expression": case "satisfies_expression":
        return this.evalStr(n.namedChildren[0], s, depth + 1);
      case "binary_expression": {
        const op = n.childForFieldName("operator")?.text;
        if (op === "??" || op === "||") {
          // process.env.BASE ?? "": the real value if it's known, else the written default
          const left = this.evalStr(n.childForFieldName("left"), s, depth + 1);
          if (left.every((p) => "lit" in p)) return left;
          const right = this.evalStr(n.childForFieldName("right"), s, depth + 1);
          // `${id ?? ""}` is still an id; only a base URL is meant to be empty by default
          const empty = right.every((p) => "lit" in p && !p.lit);
          return empty && !/env\b|url|base|host|origin|prefix|domain|server|api/i.test(n.childForFieldName("left")!.text) ? left : right;
        }
        if (op !== "+") return [{ v: n.text }];
        return [...this.evalStr(n.childForFieldName("left"), s, depth + 1), ...this.evalStr(n.childForFieldName("right"), s, depth + 1)];
      }
      case "member_expression": return this.evalMember(n, s, depth);
      case "identifier": case "shorthand_property_identifier": return this.evalIdent(n, s, depth);
      case "call_expression": {
        const f = n.childForFieldName("function")?.text ?? "";
        const a0 = n.childForFieldName("arguments")?.namedChildren[0];
        if (/^(String|encodeURIComponent|encodeURI)$/.test(f)) {
          const known = a0 ? this.evalStr(a0, s, depth + 1) : [];
          return known.length && known.every((p) => "lit" in p && /^[\w.-]*$/.test(p.lit)) ? known : [{ v: known.length === 1 && "v" in known[0] ? known[0].v : varName(a0?.text ?? "?") }];
        }
        // trimming slashes or spaces doesn't change which route it is
        const m = /\.(trim|toString|trimEnd|trimStart)\(\)$|\.replace\(\/\^?\\\/\+?\$?\/g?,\s*(''|""|``|'\/'|"\/")\)$/.exec(n.text);
        if (m) return this.evalStr(n.childForFieldName("function")!.childForFieldName("object"), s, depth + 1);
        const joined = this.evalJoin(n, s, depth);
        if (joined) return joined;
        // getApiUrl(url), buildPath(path, params): use what the helper returns
        const callee = this.resolveCallee(n.childForFieldName("function")!, s, 0);
        if (callee) {
          const scope: Scope = { ...callee.scope, bind: this.bindArgs(callee.fn, n, s), rest: this.restArgs(callee.fn, n, s) };
          const best = pickText(returned(callee.fn).map((r) => this.evalStr(r, { ...scope, at: r.startIndex }, depth + 1)));
          if (best) return best;
        }
        return [{ v: varName(n.text) }];
      }
      case "ternary_expression": {
        // resource ? `${path}/${resource}` : path — an argument that was or wasn't passed decides it
        const passed = this.wasPassed(n.childForFieldName("condition"), s);
        if (passed !== undefined) return this.evalStr(n.childForFieldName(passed ? "consequence" : "alternative"), s, depth + 1);
        // cond ? `/api/x/${id}` : '/api/x' — either may be used; take the one that says most
        const best = pickText([n.childForFieldName("consequence"), n.childForFieldName("alternative")].map((x) => this.evalStr(x, s, depth + 1)));
        return best ?? [{ v: varName(n.text) }];
      }
      case "await_expression": return this.evalStr(n.namedChildren[0], s, depth + 1);
      case "new_expression": {
        // new URL('/api/x', base)
        const a = n.childForFieldName("arguments")?.namedChildren ?? [];
        if (n.childForFieldName("constructor")?.text === "URL" && a[0]) return [...(a[1] ? this.evalStr(a[1], s, depth + 1) : []), ...this.evalStr(a[0], s, depth + 1)];
        return [{ v: varName(n.text) }];
      }
      case "number": return [{ lit: n.text }];
      default: return [{ v: varName(n.text) }];
    }
  }

  /** For a condition that is just a parameter (or its negation): did this caller pass it? undefined = can't tell. */
  private wasPassed(cond: SyntaxNode | null, s: Scope): boolean | undefined {
    if (!cond || !s.bind) return;
    cond = unwrap(cond);
    if (cond.type === "unary_expression" && cond.text.startsWith("!")) { const r = this.wasPassed(cond.childForFieldName("argument"), s); return r === undefined ? undefined : !r; }
    if (cond.type !== "identifier" || !s.bind.has(cond.text)) return;
    const arg = s.bind.get(cond.text);
    if (!arg || /^(undefined|null|false|""|'')$/.test(arg.node.text)) return false;
    return /^(string|template_string|object|array|number|true)$/.test(arg.node.type) ? true : undefined;
  }

  /** ['/api', id].join('/') and parts.map((p) => `/${p}`).join('') when the array is written out. */
  private evalJoin(n: SyntaxNode, s: Scope, depth: number): Part[] | undefined {
    const f = n.childForFieldName("function");
    if (f?.type !== "member_expression" || f.childForFieldName("property")?.text !== "join") return;
    const sepNode = n.childForFieldName("arguments")?.namedChildren[0];
    if (sepNode && sepNode.type !== "string") return;
    const sep = sepNode ? unquoteJs(sepNode.text) : ",";
    let list = unwrap(f.childForFieldName("object")!), each: SyntaxNode | undefined;
    for (let hops = 0; list.type === "call_expression" && hops < 3; hops++) {
      const g = list.childForFieldName("function");
      const how = g?.type === "member_expression" ? g.childForFieldName("property")!.text : "";
      const arg = list.childForFieldName("arguments")?.namedChildren[0];
      if (how === "map" && arg && !each && fnNode(arg)) each = fnNode(arg);
      else if (how !== "filter") return;
      list = unwrap(g!.childForFieldName("object")!);
    }
    let scope = s;
    if (list.type === "identifier") {
      const v = this.valueOf(list, s);
      if (!v || v === "missing" || v === "param") return v === "param" ? [{ v: list.text, param: true }] : undefined;
      list = unwrap(v.node); scope = v.scope;
    }
    if (list.type !== "array") return;
    const out: Part[] = [];
    // [base, ...ids] and [base, ...ids.map(encode)] when we know which arguments ids collected
    const items: Bound[] = [];
    for (const c of list.namedChildren) {
      if (c.type !== "spread_element") { items.push({ node: c, scope }); continue; }
      const from = /^\.\.\.\s*(\w+)(\.map\(|$)/.exec(c.text)?.[1];
      if (!from || scope.rest?.name !== from) return;
      items.push(...scope.rest.args);
    }
    items.forEach(({ node: item, scope }, i) => {
      if (i && sep) out.push({ lit: sep });
      const ret = each && returned(each)[0];
      const name = each && readParam(each.childForFieldName("parameter") ?? each.childForFieldName("parameters")?.namedChildren[0] ?? each).pattern?.text;
      if (ret && name) out.push(...this.evalStr(ret, { ...s, bind: new Map([...(s.bind ?? []), [name, { node: item, scope }]]) }, depth + 1));
      else out.push(...this.evalStr(item, scope, depth + 1));
    });
    return out.length ? out : [{ lit: "" }];
  }

  private evalMember(n: SyntaxNode, s: Scope, depth: number): Part[] {
    const obj = n.childForFieldName("object")!;
    const prop = n.childForFieldName("property")?.text ?? "";
    // this.field
    if (obj.type === "this" && s.cls) {
      const f = this.fieldOf(s.ctx, s.cls, prop);
      if (f?.value) return this.evalStr(f.value, { ctx: f.ctx, cls: f.cls }, depth + 1).map(noParam);
      return [{ v: prop }];
    }
    // process.env.X / import.meta.env.X
    if (/^(process\.env|import\.meta\.env)$/.test(obj.text)) {
      const val = this.env[prop];
      if (val !== undefined) { this.usedEnv[prop] = val; return [{ lit: val }]; }
      return [{ v: prop }];
    }
    // ApiEndpoints.user_list from a TypeScript enum
    if (obj.type === "identifier") {
      const e = s.ctx.topLevel.get(obj.text) ?? this.resolveImport(s.ctx, obj.text)?.node;
      if (e?.type === "enum_declaration") {
        const m = e.childForFieldName("body")?.namedChildren.find((c) => c.type === "enum_assignment" && unquoteJs(c.childForFieldName("name")!.text) === prop);
        const v = m?.childForFieldName("value");
        return v ? this.evalStr(v, { ctx: s.ctx }, depth + 1) : [{ v: varName(n.text) }];
      }
    }
    // environment.X (Angular) or any imported/top-level object literal constant
    if (obj.type === "identifier") {
      const from = this.valueOf(obj, s);
      const objVal = from && from !== "missing" && from !== "param" ? this.objectOf(from.node, from.scope, 0) : undefined;
      if (objVal) {
        const v = objProp(objVal.node, prop);
        if (v) {
          const parts = this.evalStr(v, objVal.scope, depth + 1);
          if (parts.every((p) => "lit" in p)) this.usedEnv[`${obj.text}.${prop}`] = parts.map((p) => (p as { lit: string }).lit).join("");
          return parts;
        }
      }
    }
    return [{ v: varName(n.text) }];
  }

  private evalIdent(n: SyntaxNode, s: Scope, depth: number): Part[] {
    const v = this.valueOf(n, s);
    if (v === "param") return [{ v: n.text, param: true }];
    if (!v || v === "missing") return [{ v: n.text }];
    const parts = this.evalStr(v.node, v.scope, depth + 1);
    return this.reassigned(n, s.ctx.file) ? [...parts, { lit: "", changed: true }] : parts;
  }

  /** `url += id` or `url = url.replace(…)` in the same function. Adding a query string doesn't count. */
  private reassigned(id: SyntaxNode, file: string): boolean {
    const fn = enclosingFn(id);
    if (!fn) return false;
    const key = `${file}:${fn.startIndex}:${fn.endIndex}:${id.text}`;
    const hit = this.reassignCache.get(key);
    if (hit !== undefined) return hit;
    let found = false;
    for (const n of walk(fn)) {
      if (n.type !== "assignment_expression" && n.type !== "augmented_assignment_expression") continue;
      if (n.childForFieldName("left")?.text !== id.text) continue;
      const right = n.childForFieldName("right")!.text;
      if (n.type === "augmented_assignment_expression" ? /^["'`][?&]/.test(right) : new RegExp(`^(\`\\$\\{${id.text}\\}[?&]|${id.text}\\s*\\+\\s*["'\`][?&])`).test(right)) continue;
      found = true; break;
    }
    this.reassignCache.set(key, found);
    return found;
  }
  private reassignCache = new Map<string, boolean>();

  /** Last `const/let name = value` in the enclosing function before the call. */
  private lookupLocal(name: string, s: Scope): SyntaxNode | undefined {
    return this.locals(s).get(name)?.filter((n) => s.at === undefined || n.startIndex <= s.at).at(-1);
  }

  /** Everything declared inside s.fn: "x" -> values, "{x}" -> declarators that destructure x. */
  private locals(s: Scope): Map<string, SyntaxNode[]> {
    if (!s.fn) return NO_LOCALS;
    const key = fnKey(s.ctx, s.fn);
    let out = this.localCache.get(key);
    if (out) return out;
    out = new Map();
    const add = (k: string, n: SyntaxNode) => { const l = out!.get(k); if (l) l.push(n); else out!.set(k, [n]); };
    for (const n of walk(s.fn)) {
      if (n.type === "variable_declarator") {
        const name = n.childForFieldName("name"), v = n.childForFieldName("value");
        if (name?.type === "identifier" && v) add(name.text, v);
        else if (name?.type === "object_pattern") for (const [, local] of patternKeys(name)) add(`{${local}}`, n);
      } else if (n.type === "function_declaration" && n.startIndex !== s.fn.startIndex) add(n.childForFieldName("name")!.text, n);
    }
    this.localCache.set(key, out);
    return out;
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
    return this.exportOf(target, imp.imported, depth);
  }

  private exportOf(target: FileCtx, name: string, depth = 0): { node?: SyntaxNode; ctx: FileCtx; name: string } | undefined {
    if (depth > 6) return;
    const known = target.exports.get(name);
    if (!known) for (const f of target.stars) {
      const t = this.files.get(f);
      const hit = t && name !== "default" && (t.exports.has(name) || t.stars.length) ? this.exportOf(t, name, depth + 1) : undefined;
      if (hit?.node) return hit;
    }
    const exportedLocal = known ?? (name === "default" ? undefined : name);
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
        const field = this.fieldOf(s.ctx, s.cls, obj.childForFieldName("property")!.text);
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

const hasSpread = (obj: SyntaxNode) => obj.namedChildren.some((c) => c.type === "spread_element");
const NO_LOCALS = new Map<string, SyntaxNode[]>();
const FN = new Set(["function_declaration", "arrow_function", "function_expression", "function", "method_definition", "generator_function_declaration", "generator_function"]);
const fnKey = (ctx: FileCtx, fn: SyntaxNode) => `${ctx.file}@${fn.startIndex}`;

function enclosingFn(n: SyntaxNode): SyntaxNode | undefined {
  for (let p = n.parent; p; p = p.parent) if (FN.has(p.type)) return p;
  return;
}

/** (x as T), x!, await x -> x */
function unwrap(n: SyntaxNode): SyntaxNode {
  while (["as_expression", "satisfies_expression", "non_null_expression", "parenthesized_expression", "await_expression"].includes(n.type) && n.namedChildren[0]) n = n.namedChildren[0];
  return n;
}

/** `x`, `x = 1`, `x: T = 1`, `{ a, b = 2 }: Opts = {}` */
const noParam = (p: Part): Part => ("lit" in p ? p : { v: p.v });

function readParam(p: SyntaxNode): { pattern?: SyntaxNode; dflt?: SyntaxNode } {
  if (p.type === "assignment_pattern") return { pattern: p.childForFieldName("left") ?? undefined, dflt: p.childForFieldName("right") ?? undefined };
  if (p.type === "required_parameter" || p.type === "optional_parameter") return { pattern: p.childForFieldName("pattern") ?? undefined, dflt: p.childForFieldName("value") ?? undefined };
  return { pattern: p };
}

/** { a, b: c, d = 1 } -> [key, local name, default] */
function patternKeys(pattern: SyntaxNode): [string, string, SyntaxNode?][] {
  const out: [string, string, SyntaxNode?][] = [];
  if (pattern.type !== "object_pattern") return out;
  for (const c of pattern.namedChildren) {
    if (c.type === "shorthand_property_identifier_pattern") out.push([c.text, c.text]);
    if (c.type === "object_assignment_pattern") { const l = c.childForFieldName("left")!.text; out.push([l, l, c.childForFieldName("right") ?? undefined]); }
    if (c.type === "pair_pattern") {
      const v = c.childForFieldName("value")!;
      const key = unquoteJs(c.childForFieldName("key")!.text);
      if (v.type === "identifier") out.push([key, v.text]);
      if (v.type === "assignment_pattern") out.push([key, v.childForFieldName("left")!.text, v.childForFieldName("right") ?? undefined]);
    }
  }
  return out;
}

/** The expressions a function returns (not those of functions inside it). */
function returned(fn: SyntaxNode): SyntaxNode[] {
  const body = fn.childForFieldName("body");
  if (!body) return [];
  if (body.type !== "statement_block") return [unwrap(body)];
  const out: SyntaxNode[] = [];
  const stack = [...body.namedChildren].reverse();
  while (stack.length) {
    const n = stack.pop()!;
    if (n.type === "return_statement") { if (n.namedChildren[0]) out.push(unwrap(n.namedChildren[0])); continue; }
    if (FN.has(n.type) || n.type === "class_declaration") continue;
    if (/statement|clause|block|case|default/.test(n.type)) stack.push(...[...n.namedChildren].reverse());
  }
  return out;
}

/** Of several possible texts, the one with the most written-out path (query strings don't count). */
function pickText(options: Part[][]): Part[] | undefined {
  let best: Part[] | undefined, top = 0;
  for (const o of options) {
    let text = "";
    for (const p of o) { if ("lit" in p) text += p.lit; if (text.includes("?")) break; }
    const score = text.split("?")[0].replace(/\//g, "").length + (o.some((p) => "v" in p && p.param) ? 0.5 : 0);
    if (score > top) { top = score; best = o; }
  }
  return best ?? options.find((o) => o.some((p) => "v" in p && p.param)) ?? options.find((o) => !o.length || ("lit" in o[0] && /^(\?|$)/.test(o[0].lit)));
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
  return { url: url.replace(/^\/{2,}(?=\w)/, "/").replace(/([^:])\/{2,}/g, "$1/"), unresolved };
}

/**
 * Next.js as a backend: route handlers (app/**\/route.ts) and API routes (pages/api).
 *
 * The path comes from the folder, the method from the exported GET / POST / …. From there it is ordinary
 * JS/TS, so the Express indexer's module graph, call walking and data access detection do the rest.
 * Added on top: tsconfig aliases, monorepo packages, schema.prisma, wrapped handlers (withAuth(…)),
 * middleware.ts / proxy.ts, basePath and rewrites.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Endpoint, FlowGraph, HttpMethod } from "../graph/types.js";
import { walk, withTrees, type SyntaxNode } from "../parse/treesitter.js";
import { calleeText, ExpressIndexer, isFn, modName, unq, unwrapTs, type Fn, type Mod } from "./express.js";
import { listFiles } from "./files.js";
import { readPathAliases } from "./frontend.js";
import { nextRouteFile, type NextRoute } from "./next-routes.js";

const METHODS: HttpMethod[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const SKIP = /^((?!app\/|pages\/)[^/]+\/)*public\/|(^|\/)(node_modules|coverage|__tests__|__mocks__|e2e|cypress)\//;
type Before = NonNullable<Endpoint["before"]>;

export const indexNextBackend = (rootDir: string): Promise<FlowGraph> => withTrees(async () => {
  const root = path.resolve(rootDir);
  const all = await listFiles(root);
  const code = all.filter((f) => !SKIP.test(f) && !/\.(d|test|spec|stories|config)\.[cm]?[jt]sx?$/.test(f)
    && (/\.[cm]?[jt]s$/.test(f) || (/\.[jt]sx$/.test(f) && !!nextRouteFile(f))));
  return new NextIndexer(root, code, [], all).run();
});

interface PrismaModel { table: string; columns: Record<string, string>; file: string; line: number }

class NextIndexer extends ExpressIndexer {
  private aliases: { app: string; from: string; to: string }[] = [];
  private packages = new Map<string, string>();       // "@acme/db" -> "packages/db"
  private prisma = new Map<string, PrismaModel>();    // "user" (client name) -> model
  private known = new Set<string>(this.files);
  private serverOnly = new Set<string>();

  constructor(root: string, files: string[], warnings: string[], private everything: string[]) { super(root, files, warnings, everything); }

  async run(): Promise<FlowGraph> {
    const pkgDirs = this.everything.filter((f) => /(^|\/)package\.json$/.test(f)).map(dirOf);
    const appDirs = new Set([...pkgDirs, ...this.everything.filter((f) => /(^|\/)next\.config\.[cm]?[jt]s$/.test(f)).map(dirOf)]);
    for (const dir of new Set([...appDirs, ""])) {
      for (const [from, to] of await readPathAliases(path.join(this.root, dir))) this.aliases.push({ app: dir, from, to: path.posix.normalize(path.posix.join(dir, to)) });
    }
    for (const dir of pkgDirs) {
      try { const n = JSON.parse(await this.read(path.posix.join(dir, "package.json"))).name; if (n && dir) this.packages.set(n, dir); } catch { /* ignore */ }
    }
    await this.readPrisma();

    for (const f of this.files) {
      try { this.mods.set(f, await this.parse(f)); }
      catch (e) { this.warnings.push(`parse failed: ${f} (${(e as Error).message})`); }
    }
    for (const m of this.mods.values()) for (const model of m.models.values()) {
      this.addNode({ id: `table:${model.table}`, kind: "table", name: model.table, loc: { file: model.file, line: model.line }, data: { columns: model.columns, model: model.name, via: model.via } });
    }

    const routes = this.files.map((f) => nextRouteFile(f, appDirs)).filter((r): r is NextRoute => !!r);
    const apps = [...new Set(routes.map((r) => r.app))];
    if (apps.length > 1) this.warnings.push(`${apps.length} Next.js apps in this folder (${apps.join(", ")}); their routes are listed together. Point flowtrace at one app for exact results.`);
    const config = new Map<string, NextConfig>();
    const gate = new Map<string, (p: string) => Before>();
    for (const a of apps) { config.set(a, await this.readConfig(a)); gate.set(a, this.middlewareOf(a)); }

    for (const r of routes) {
      this.serverOnly.add(r.file);
      const m = this.mods.get(r.file);
      if (!m) continue;
      const found = r.router === "app" ? this.appHandlers(m) : this.pagesHandlers(m);
      const full = (config.get(r.app)!.basePath + r.path).replace(/\/$/, "") || "/";
      if (r.ignored || !found.length) {
        const reason = r.ignored ?? (r.router === "app" ? "it exports no GET, POST, PUT, PATCH or DELETE function" : "it has no default export");
        this.unreachable.push({ method: "ANY", path: full, where: r.file, reason });
        this.warnings.push(`${r.file} is not served: ${reason}`);
        continue;
      }
      for (const h of found) this.addEndpoint(r, m, full, h, gate.get(r.app)!(r.path));
    }
    // rewrites() to another server can answer a URL that has no file. Real files win, so these only fill gaps.
    for (const [, c] of config) for (const src of c.external) {
      const p = c.basePath + src;
      if (this.endpoints.some((e) => e.path === p)) continue;
      this.endpoints.push({ id: `ANY ${p}`, method: "ANY", path: p, rawPath: src, params: [], source: "library", confidence: 0.6 });
      this.addNode({ id: `endpoint:ANY ${p}`, kind: "endpoint", name: `ANY ${p}`, data: { source: "rewrite in next.config" } });
    }

    const byId = new Map<string, Endpoint>();
    for (const e of this.endpoints) {
      if (byId.has(e.id)) { if (apps.length === 1) this.warnings.push(`duplicate route ${e.id}: two files serve it (${byId.get(e.id)!.handler?.loc.file}, ${e.handler?.loc.file})`); continue; }
      byId.set(e.id, e);
    }
    return {
      version: 1, framework: "next", root: this.root, indexedAt: new Date().toISOString(),
      files: this.backendFiles(), unreachable: this.unreachable,
      forwards: [...config.values()].flatMap((c) => c.forwards),
      endpoints: [...byId.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)),
      nodes: [...this.nodes.values()], edges: this.edges, warnings: [...new Set(this.warnings)],
    };
  }

  private read(f: string) { return readFile(path.join(this.root, f), "utf8"); }

  /** A helper the server uses may also hold the browser's fetch('/api/…') calls; keep those visible. */
  private backendFiles(): string[] {
    return [...new Set([...this.serverOnly, ...[...this.usedFiles].filter((f) => !/["'`}]\/api\//.test(this.mods.get(f)?.src ?? ""))])].sort();
  }

  /* ---------------- modules ---------------- */

  protected resolve(from: string, spec: string): string | undefined {
    let base: string | undefined;
    if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    else {
      const a = this.aliases.filter((x) => (!x.app || from.startsWith(x.app + "/")) && (x.from.endsWith("/") || !x.from ? spec.startsWith(x.from) && !!x.from : spec === x.from))
        .sort((x, y) => y.app.length - x.app.length || y.from.length - x.from.length)[0];
      if (a) base = path.posix.normalize(a.to + spec.slice(a.from.length));
      else for (const [name, dir] of this.packages) {
        if (spec !== name && !spec.startsWith(name + "/")) continue;
        const sub = spec.slice(name.length + 1);
        for (const b of sub ? [`${dir}/${sub}`, `${dir}/src/${sub}`] : [`${dir}/src/index`, `${dir}/index`, `${dir}/src`]) { const hit = this.onDisk(b); if (hit) return hit; }
      }
    }
    return base === undefined ? undefined : this.onDisk(base);
  }
  private onDisk(base: string): string | undefined {
    for (const e of ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", "/index.ts", "/index.tsx", "/index.js"]) if (this.known.has(base + e)) return base + e;
    const ts = base.replace(/\.js$/, ".ts"); // import './db.js' written in TypeScript
    return ts !== base && this.known.has(ts) ? ts : undefined;
  }

  /* ---------------- handlers ---------------- */

  private appHandlers(m: Mod): Handler[] {
    const names = new Set<string>();
    const collect = (x: Mod, depth = 0) => {
      for (const n of [...x.exports.keys(), ...x.reexports.keys()]) names.add(n);
      // export const { GET, POST } = handlers
      for (const st of x.root.namedChildren) {
        if (st.type !== "export_statement") continue;
        for (const d of st.childForFieldName("declaration")?.namedChildren ?? []) {
          const pat = d.type === "variable_declarator" ? d.childForFieldName("name") : undefined;
          if (pat?.type !== "object_pattern") continue;
          for (const p of pat.namedChildren) names.add(p.type === "pair_pattern" ? p.childForFieldName("value")!.text : p.text);
        }
      }
      if (depth < 4) for (const s of x.stars) { const t = this.mods.get(s); if (t) collect(t, depth + 1); }
    };
    collect(m);
    return METHODS.filter((k) => names.has(k)).map((method) => {
      const hit = this.exported(m.file, method);
      return { method, line: hit?.m === m ? hit.node.startPosition.row + 1 : 1, ...(hit ? this.unwrapHandler(hit.m, hit.node, method) : { before: [] }) };
    });
  }

  private pagesHandlers(m: Mod): Handler[] {
    const hit = this.exported(m.file, "default");
    if (!hit) return [];
    const h = this.unwrapHandler(hit.m, hit.node, "handler");
    const line = hit.node.startPosition.row + 1;
    const verbs = h.fn ? checkedMethods(h.fn.node) : [];
    return (verbs.length ? verbs : ["ANY" as HttpMethod]).map((method) => ({ method, line, ...h }));
  }

  /** `withAuth(async () => …)`, `const handler = wrap(fn); export { handler as GET }`: find the function that does the work. */
  private unwrapHandler(m: Mod, node: SyntaxNode, name: string, depth = 0): { fn?: Fn; before: Before } {
    const n = unwrapTs(node);
    if (depth > 6) return { before: [] };
    if (isFn(n)) return { fn: this.registerFn(m, name, n), before: [] };
    if (n.type === "call_expression") {
      const callee = n.childForFieldName("function")!;
      const inner = callee.type === "call_expression" ? callee.childForFieldName("function")! : callee; // withRole('admin')(handler)
      for (const a of [...(n.childForFieldName("arguments")?.namedChildren ?? [])].reverse()) {
        const o = unwrapTs(a);
        if (o.type === "object") {
          // createRoute({ schema, handler: async () => … })
          const at = (k: string) => o.namedChildren.find((p) => (p.childForFieldName("key") ?? p.childForFieldName("name"))?.text === k || (p.type === "shorthand_property_identifier" && p.text === k));
          const prop = ["handler", "handle", "resolver", "execute"].map(at).find(Boolean);
          const val = prop && (prop.type === "pair" ? prop.childForFieldName("value")! : prop);
          const fn = val && (isFn(val) ? this.registerFn(m, name, val) : this.unwrapHandler(m, val, name, depth + 1).fn);
          if (fn) return { fn, before: [this.wrapper(m, inner, n)] };
          continue;
        }
        if (!isFn(o) && !["identifier", "member_expression", "call_expression"].includes(unwrapTs(a).type)) continue;
        const got = this.unwrapHandler(m, a, name, depth + 1);
        if (!got.fn) continue;
        return { fn: got.fn, before: [this.wrapper(m, inner, n), ...got.before] };
      }
      return { before: [] };
    }
    const r = this.resolveValue(m, n);
    return r && r.node !== n ? this.unwrapHandler(r.m, r.node, isFn(r.node) && r.m !== m ? r.name : name, depth + 1) : { before: [] };
  }

  private wrapper(m: Mod, callee: SyntaxNode, call: SyntaxNode): Before[number] {
    const wrap = this.resolveValue(m, callee);
    const w = wrap && isFn(wrap.node) ? this.registerFn(wrap.m, wrap.name, wrap.node) : undefined;
    return { kind: "middleware", className: w ? modName(w.mod.file) : "external", method: w ? w.name : `${calleeText(call).replace(/\(.*$/s, "")}()`, methodId: w?.id, pattern: "/" };
  }

  private addEndpoint(r: NextRoute, m: Mod, full: string, h: Handler, gate: Before) {
    const id = `${h.method} ${full}`;
    const before = [...gate, ...h.before];
    const loc = h.fn ? { file: h.fn.mod.file, line: h.fn.node.startPosition.row + 1 } : { file: m.file, line: h.line };
    const code = h.fn && h.fn.node.text.replace(/\s+/g, " ");
    this.endpoints.push({
      id, method: h.method, path: full, rawPath: r.path, appPath: r.path,
      handler: { className: h.fn ? modName(h.fn.mod.file) : modName(m.file), method: h.fn?.name ?? h.method, loc, ...(code && { hash: createHash("sha1").update(code).digest("hex").slice(0, 12) }) },
      params: [...full.matchAll(/\{(?:\.\.\.)?(\w+)(\?)?\}/g)].map((x) => ({ name: x[1], in: "path" as const, required: !x[2] })),
      source: "next", confidence: h.fn ? 0.95 : 0.7, before: before.length ? before : undefined,
    });
    this.addNode({ id: `endpoint:${id}`, kind: "endpoint", name: id, loc: { file: m.file, line: h.line }, data: { source: "next" } });
    if (h.fn) this.edges.push({ from: `endpoint:${id}`, to: h.fn.id, kind: "handled_by", confidence: 0.95, via: `${r.router === "app" ? "route handler" : "API route"} ${r.file}` });
  }

  /* ---------------- middleware.ts / proxy.ts ---------------- */

  private middlewareOf(app: string): (p: string) => Before {
    const at = (f: string) => path.posix.join(app, f);
    // Next.js 16 renamed middleware to proxy
    const m = ["proxy", "middleware"].flatMap((n) => [`${n}.ts`, `${n}.js`, `src/${n}.ts`, `src/${n}.js`]).map((f) => this.mods.get(at(f))).find(Boolean);
    if (!m) return () => [];
    this.serverOnly.add(m.file);
    const name = path.posix.basename(m.file).replace(/\..*$/, "");
    const hit = this.exported(m.file, name) ?? this.exported(m.file, "default");
    const h = hit && this.unwrapHandler(hit.m, hit.node, name);
    const cfg = this.exported(m.file, "config");
    const matcher = cfg?.node.type === "object" ? cfg.node.namedChildren.find((p) => p.childForFieldName("key")?.text === "matcher")?.childForFieldName("value") : undefined;
    const patterns = !matcher ? undefined : matcher.type === "string" ? [unq(matcher.text)]
      : matcher.type === "array" ? matcher.namedChildren.flatMap((x) => x.type === "string" ? [unq(x.text)] : x.type === "object" ? x.namedChildren.filter((p) => p.childForFieldName("key")?.text === "source").map((p) => unq(p.childForFieldName("value")!.text)) : []) : undefined;
    return (p) => {
      const pattern = patterns ? patterns.find((x) => matches(x, p)) : "/";
      return pattern === undefined ? [] : [{ kind: "middleware", className: modName(m.file), method: h?.fn?.name ?? name, methodId: h?.fn?.id, pattern }];
    };
  }

  /* ---------------- next.config, schema.prisma ---------------- */

  private async readConfig(app: string): Promise<NextConfig> {
    const f = this.everything.find((x) => dirOf(x) === app && /(^|\/)next\.config\.[cm]?[jt]s$/.test(x));
    const out: NextConfig = { basePath: "", external: [], forwards: [] };
    if (!f) return out;
    const src = (await this.read(f)).replace(/\/\*[\s\S]*?\*\/(?!["'`])|^\s*\/\/.*$/gm, "");
    out.basePath = /\bbasePath\s*:\s*["'`](\/[^"'`$]*)["'`]/.exec(src)?.[1].replace(/\/$/, "") ?? "";
    const template = (u: string) => u.split(/[?#]/)[0].split("/").map((seg) => seg.replace(/^:(\w+)\*$/, "{...$1?}").replace(/^:(\w+)\+$/, "{...$1}").replace(/^:(\w+)$/, "{$1}")).join("/").replace(/(.)\/$/, "$1");
    for (const hit of src.matchAll(/\bsource\s*:\s*["'`](\/[^"'`$]*)["'`]/g)) {
      const from = hit[1];
      const entry = objectAround(src, hit.index); // headers() entries have no destination
      const at = entry.search(/\bdestination\b/);
      // `has` / `missing` rules only apply to some hosts, cookies or headers: they prove nothing about a normal call
      if (!from || at < 0 || /[()]/.test(from) || /\b(has|missing)\s*:\s*\[/.test(entry)) continue;
      const to = /^destination\s*:\s*["'`](\/(?!\/)[^"'`$]*)["'`]/.exec(entry.slice(at))?.[1];
      if (to) out.forwards.push({ from: out.basePath + template(from), to: out.basePath + template(to) });
      else out.external.push(template(from));
    }
    return out;
  }

  private async readPrisma() {
    for (const f of this.everything.filter((x) => x.endsWith(".prisma") && !x.includes("node_modules/"))) {
      const src = await this.read(f);
      for (const x of src.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
        const columns: Record<string, string> = {};
        for (const line of x[2].split("\n")) {
          const c = /^\s*(\w+)\s+(\w+)(\[\])?/.exec(line);
          if (c && !c[3] && !/@relation/.test(line)) columns[c[1]] = c[2];
        }
        const table = /^\s*@@map\(\s*(?:name:\s*)?"([^"]+)"/m.exec(x[2])?.[1] ?? x[1];
        const line = src.slice(0, x.index).split("\n").length;
        this.prisma.set(x[1][0].toLowerCase() + x[1].slice(1), { table, columns, file: f, line });
        this.addNode({ id: `table:${table}`, kind: "table", name: table, loc: { file: f, line }, data: { columns, model: x[1], via: "prisma" } });
      }
    }
    // fields that point at another model are relations, not columns
    const models = new Set([...this.nodes.values()].filter((n) => n.kind === "table").map((n) => n.data!.model as string));
    for (const p of this.prisma.values()) for (const [k, t] of Object.entries(p.columns)) if (models.has(t)) delete p.columns[k];
  }
  /** The client is often called db or tx; with a schema at hand the model name settles it. */
  protected isPrisma(client: SyntaxNode, model: string): boolean {
    return this.prisma.size ? this.prisma.has(model) : /(prisma|^db|^tx)$/i.test(client.text);
  }
  protected prismaTable(model: string): string { return this.prisma.get(model)?.table ?? model; }
}

interface NextConfig { basePath: string; external: string[]; forwards: { from: string; to: string }[] }
interface Handler { method: HttpMethod; line: number; fn?: Fn; before: Before }

const dirOf = (f: string) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");

/** The text of the { … } that contains position `at`. */
function objectAround(src: string, at: number): string {
  let start = at, end = at;
  for (let d = 0; start > 0; start--) { const c = src[start]; if (c === "}") d++; else if (c === "{" && d-- === 0) break; }
  for (let d = 0; end < src.length; end++) { const c = src[end]; if (c === "{") d++; else if (c === "}" && d-- === 0) break; }
  return src.slice(start, end + 1);
}

/** Does a middleware matcher like "/api/:path*" or "/((?!_next|api/auth).*)" cover this route? */
function matches(pattern: string, route: string): boolean {
  // nested quantifiers like (a+)+ can take forever; assume those match
  if (pattern.length > 300 || /[+*}]\)*\)[+*{]/.test(pattern)) return true;
  const sample = route.replace(/\{[^}]*\}/g, "x");
  const re = pattern.replace(/\/:\w+\*/g, "(?:/.*)?").replace(/\/:\w+\+/g, "/.+").replace(/:\w+\?/g, "[^/]*").replace(/:\w+(?=\()/g, "").replace(/:\w+/g, "[^/]+");
  try { return new RegExp(`^${re}/?$`).test(sample); } catch { return true; }
}

/**
 * pages/api handlers get every verb and sort it out themselves. Only believe the list when the
 * others are clearly turned away with a 405; otherwise a trailing `else` may well be the GET.
 */
function checkedMethods(fn: SyntaxNode): HttpMethod[] {
  if (!/\b405\b/.test(fn.text)) return [];
  const out = new Set<string>();
  const isMethod = (n: SyntaxNode | null | undefined) => !!n && /(^|\.)method$/.test(n.text.replace(/[()\s?!]/g, ""));
  for (const n of walk(fn)) {
    if (n.type === "binary_expression" && /^[!=]==?$/.test(n.childForFieldName("operator")?.text ?? "")) {
      const [l, r] = [n.childForFieldName("left"), n.childForFieldName("right")];
      if (isMethod(l) && r?.type === "string") out.add(unq(r.text));
      if (isMethod(r) && l?.type === "string") out.add(unq(l.text));
    }
    if (n.type === "switch_statement" && isMethod(n.childForFieldName("value"))) {
      for (const c of n.childForFieldName("body")?.namedChildren ?? []) { const v = c.type === "switch_case" ? c.childForFieldName("value") : undefined; if (v?.type === "string") out.add(unq(v.text)); }
    }
  }
  return METHODS.filter((m) => out.has(m));
}

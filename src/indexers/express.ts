/**
 * Express / Node backend indexer.
 *
 * - Finds apps (`express()`) and routers (`express.Router()` / `Router()`), follows
 *   `app.use('/prefix', router)` mounts across files (require + ESM import), and builds
 *   endpoints with the middleware that runs before each handler.
 * - Resolves handlers into controller/service functions and walks their calls.
 * - Detects data access: Mongoose models, Sequelize models, Prisma, and raw SQL strings.
 * - Reports broken wiring: requires that point at files that don't exist, routers never mounted.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseSource, walk, type SyntaxNode, withTrees } from "../parse/treesitter.js";
import { listFiles } from "./files.js";
import { sqlTables, looksLikeSql } from "./sql.js";
import type { Endpoint, FlowGraph, GraphEdge, GraphNode, HttpMethod } from "../graph/types.js";

const VERBS = new Set(["get", "post", "put", "patch", "delete", "all", "head", "options"]);
const READ_OPS = new Set(["find", "findOne", "findById", "findAll", "findByPk", "findAndCountAll", "findMany", "findFirst", "findUnique", "findUniqueOrThrow", "findFirstOrThrow", "groupBy",
  "count", "countDocuments", "estimatedDocumentCount", "aggregate", "exists", "distinct", "findOrCreate"]);
const WRITE_OPS = new Set(["create", "save", "insertMany", "updateOne", "updateMany", "findByIdAndUpdate", "findOneAndUpdate", "update",
  "upsert", "destroy", "deleteOne", "deleteMany", "findByIdAndDelete", "findOneAndDelete", "findByIdAndRemove", "remove", "bulkCreate",
  "increment", "decrement", "replaceOne", "createMany", "createManyAndReturn", "updateManyAndReturn", "delete"]);
const SKIP_DIR = /(^|\/)(node_modules|dist|build|coverage|public|static|client|frontend|web|src\/components|src\/pages|app\/\(|__tests__|test|tests)\//;

export interface Mod {
  file: string;
  src: string;
  root: SyntaxNode;
  /** local name -> where it comes from */
  requires: Map<string, { spec: string; file?: string; member?: string }>;
  functions: Map<string, SyntaxNode>;          // top-level function / const fn / exported fn values
  exports: Map<string, SyntaxNode>;            // named exports -> value node
  defaultExport?: SyntaxNode;
  routers: Set<string>;                        // local vars holding express() / Router()
  apps: Set<string>;                           // local vars holding express()
  models: Map<string, Model>;                  // local var -> model
  locals: Map<string, SyntaxNode>;             // other top-level consts
  classes: Map<string, SyntaxNode>;
  /** `export { a as b } from './x'` — exported name -> where it really lives */
  reexports: Map<string, { file?: string; member: string }>;
  /** `export * from './x'` */
  stars: string[];
}

export interface Model { name: string; table: string; via: "mongoose" | "sequelize" | "prisma"; columns: Record<string, string>; file: string; line: number }

interface Reg { kind: "route" | "use"; method?: HttpMethod; path: string; args: SyntaxNode[]; line: number; pos: number }

export type Fn = { id: string; name: string; mod: Mod; node: SyntaxNode; role: string };

export const indexExpressBackend = (rootDir: string): Promise<FlowGraph> => withTrees(() => indexExpressBackendFiles(rootDir));

async function indexExpressBackendFiles(rootDir: string): Promise<FlowGraph> {
  const root = path.resolve(rootDir);
  const all = await listFiles(root);
  const jsFiles = all.filter((f) => /\.(c|m)?[jt]s$/.test(f) && !f.endsWith(".d.ts") && !/\.(test|spec)\.[jt]s$/.test(f) && !SKIP_DIR.test(f));
  const warnings: string[] = [];
  const ix = new ExpressIndexer(root, jsFiles, warnings, all);
  return ix.run();
}

export class ExpressIndexer {
  protected mods = new Map<string, Mod>();
  protected nodes = new Map<string, GraphNode>();
  protected edges: GraphEdge[] = [];
  protected endpoints: Endpoint[] = [];
  protected fns = new Map<string, Fn>();
  protected scanned = new Set<string>();
  protected allModels: Model[] = [];
  protected mountedRouters = new Set<string>(); // "file#var"
  protected usedFiles = new Set<string>();

  /** Frontend-ish files (jsx/tsx) we don't parse but must not report as missing. */
  protected extra = new Set<string>();
  protected warned = new Map<string, string>(); // "file|spec" -> message
  protected unreachable: NonNullable<FlowGraph["unreachable"]> = [];

  constructor(protected root: string, protected files: string[], protected warnings: string[], allFiles: string[] = []) {
    for (const f of allFiles) if (/\.(jsx|tsx)$/.test(f)) this.extra.add(f);
  }

  async run(): Promise<FlowGraph> {
    for (const f of this.files) {
      try { this.mods.set(f, await this.parse(f)); }
      catch (e) { this.warnings.push(`parse failed: ${f} (${(e as Error).message})`); }
    }
    for (const m of this.mods.values()) {
      if (/<[A-Za-z][\w.]*[\s/>]/.test(m.src) && /from\s+['"]react['"]|require\(['"]react['"]\)/.test(m.src)) continue; // React file in a mixed repo
      for (const [, r] of m.requires) {
        if (r.file?.startsWith("!missing:")) this.warned.set(`${m.file}|${r.spec}`, `${m.file}: require('${r.spec}') points to a file that doesn't exist`);
      }
    }
    for (const m of this.mods.values()) for (const model of m.models.values()) {
      if (!this.allModels.some((x) => x.table === model.table && x.file === model.file)) this.allModels.push(model);
    }
    for (const model of this.allModels) {
      this.addNode({ id: `table:${model.table}`, kind: "table", name: model.table, loc: { file: model.file, line: model.line },
        data: { columns: model.columns, model: model.name, via: model.via } });
    }

    const apps = [...this.mods.values()].flatMap((m) => [...m.apps].map((v) => ({ m, v })));
    if (!apps.length) this.warnings.push("No express() app found.");
    for (const { m, v } of apps) {
      this.usedFiles.add(m.file);
      this.mountRouter(m, v, "", [], new Set());
    }

    // routers defined but never mounted from any app
    for (const m of this.mods.values()) for (const r of m.routers) {
      if (m.apps.has(r) || this.mountedRouters.has(`${m.file}#${r}`)) continue;
      const regs = this.registrations(m, r).filter((x) => x.kind === "route");
      for (const x of regs) this.unreachable.push({ method: x.method!, path: toTemplate(joinUrl("", x.path)), where: m.file, reason: "router never mounted" });
      if (regs.length) this.warnings.push(`router in ${m.file} is never mounted on the app (${regs.length} routes unreachable: ${regs.slice(0, 4).map((x) => `${x.method} ${x.path}`).join(", ")}${regs.length > 4 ? ", …" : ""})`);
    }

    this.warnings.unshift(...this.warned.values());
    const byId = new Map<string, Endpoint>();
    for (const e of this.endpoints) {
      const first = byId.get(e.id);
      if (!first) { byId.set(e.id, e); continue; }
      // app.post("/x", check()); app.post("/x", save): the first one passes on with next(), so it is middleware of the second
      if (this.passesOn.has(first)) {
        const step = first.handler ? [{ kind: "middleware" as const, className: first.handler.className, method: first.handler.method, methodId: this.edges.find((x) => x.from === `endpoint:${e.id}` && x.kind === "handled_by")?.to, pattern: e.path }] : [];
        byId.set(e.id, { ...e, before: [...(first.before ?? []), ...step, ...(e.before ?? [])].filter((b, i, all) => all.findIndex((x) => x.className === b.className && x.method === b.method) === i) });
        const i = this.edges.findIndex((x) => x.from === `endpoint:${e.id}` && x.kind === "handled_by");
        if (first.handler && i >= 0) this.edges.splice(i, 1);
        if (!byId.get(e.id)!.before!.length) delete byId.get(e.id)!.before;
        if (this.passesOn.has(e)) this.passesOn.add(byId.get(e.id)!);
        continue;
      }
      // Express answers with the first one
      this.warnings.push(`duplicate route ${e.id}: only the first one runs`);
      const later = this.edges.map((x, i) => (x.from === `endpoint:${e.id}` && x.kind === "handled_by" ? i : -1)).filter((i) => i >= 0)[1];
      if (later !== undefined) this.edges.splice(later, 1);
    }
    return {
      version: 1, framework: "express", root: this.root, indexedAt: new Date().toISOString(),
      files: [...this.usedFiles].sort(),
      unreachable: this.unreachable, generator: this.generator(),
      endpoints: [...byId.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)),
      nodes: [...this.nodes.values()], edges: this.edges, warnings: [...new Set(this.warnings)],
    };
  }

  /** Routes whose handler takes next(), or can't be read: a later route with the same path may still run. */
  private passesOn = new Set<Endpoint>();

  /* ---------------- parsing ---------------- */

  protected async parse(file: string): Promise<Mod> {
    const src = await readFile(path.join(this.root, file), "utf8");
    const root = await parseSource(file.endsWith(".tsx") ? "tsx" : /\.[cm]?ts$/.test(file) ? "typescript" : "javascript", src);
    const m: Mod = { file, src, root, requires: new Map(), functions: new Map(), exports: new Map(), routers: new Set(), apps: new Set(), models: new Map(), locals: new Map(), classes: new Map(), reexports: new Map(), stars: [] };

    for (const stmt of root.namedChildren) {
      // ESM imports
      if (stmt.type === "import_statement") {
        const spec = unq(stmt.childForFieldName("source")?.text ?? "");
        const clause = stmt.namedChildren.find((c) => c.type === "import_clause");
        for (const c of clause?.namedChildren ?? []) {
          if (c.type === "identifier") m.requires.set(c.text, { spec, file: this.resolve(file, spec) });
          if (c.type === "namespace_import") { const id = c.namedChildren.find((x) => x.type === "identifier"); if (id) m.requires.set(id.text, { spec, file: this.resolve(file, spec) }); }
          if (c.type === "named_imports") for (const sp of c.namedChildren) {
            const name = sp.childForFieldName("name")?.text ?? sp.text;
            m.requires.set(sp.childForFieldName("alias")?.text ?? name, { spec, file: this.resolve(file, spec), member: name });
          }
        }
        continue;
      }
      if (stmt.type === "export_statement") {
        const spec = stmt.childForFieldName("source");
        const target = spec ? this.resolve(file, unq(spec.text)) : undefined;
        const clause = stmt.namedChildren.find((c) => c.type === "export_clause");
        if (clause) {
          for (const sp of clause.namedChildren) {
            const name = sp.childForFieldName("name");
            if (!name) continue;
            const as = sp.childForFieldName("alias")?.text ?? name.text;
            if (spec) m.reexports.set(as, { file: target, member: name.text });
            else m.exports.set(as, name);
          }
          continue;
        }
        if (spec) { if (target) m.stars.push(target); continue; }
      }
      const decl = stmt.type === "export_statement" ? (stmt.childForFieldName("declaration") ?? stmt.childForFieldName("value") ?? stmt.namedChildren[0]) : stmt;
      if (!decl) continue;
      if (stmt.type === "export_statement" && stmt.text.startsWith("export default")) m.defaultExport = decl;

      if (decl.type === "function_declaration") {
        const n = decl.childForFieldName("name")!.text;
        m.functions.set(n, decl);
        if (stmt.type === "export_statement") m.exports.set(n, decl);
      }
      if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
        for (const d of decl.namedChildren.filter((x) => x.type === "variable_declarator")) {
          const nameNode = d.childForFieldName("name");
          const val = d.childForFieldName("value");
          if (!nameNode || !val) continue;
          // const { a, b: c } = require('x')
          const req = requireSpec(val);
          if (req) {
            const target = this.resolve(file, req.spec);
            if (nameNode.type === "object_pattern") {
              for (const p of nameNode.namedChildren) {
                if (p.type === "shorthand_property_identifier_pattern") m.requires.set(p.text, { spec: req.spec, file: target, member: p.text });
                if (p.type === "pair_pattern") m.requires.set(p.childForFieldName("value")!.text, { spec: req.spec, file: target, member: p.childForFieldName("key")!.text });
              }
            } else m.requires.set(nameNode.text, { spec: req.spec, file: target, member: req.member });
            continue;
          }
          const n = nameNode.text;
          if (isFn(val)) m.functions.set(n, val);
          else m.locals.set(n, val);
          if (isAppCall(val)) { m.apps.add(n); m.routers.add(n); }
          else if (isRouterCall(val)) m.routers.add(n);
          const model = this.modelFrom(val, m, n, d.startPosition.row + 1);
          if (model) m.models.set(n, model);
          if (stmt.type === "export_statement") m.exports.set(n, val);
        }
      }
      if (decl.type === "class_declaration" || decl.type === "abstract_class_declaration" || decl.type === "class") {
        const n = decl.childForFieldName("name")?.text;
        if (n) { m.classes.set(n, decl); if (stmt.type === "export_statement") m.exports.set(n, decl); }
        if (n && /extends\s+(Model|Sequelize\.Model)\b/.test(decl.text)) {
          const opts = findCall(root, (c) => calleeText(c) === `${n}.init`)?.childForFieldName("arguments")?.namedChildren;
          m.models.set(n, { name: n, table: tableOpt(opts?.[1]) ?? pluralize(n), via: "sequelize", columns: objKeys(opts?.[0]), file, line: decl.startPosition.row + 1 });
        }
      }
      // exports.x = …, module.exports = …, module.exports.x = …
      if (stmt.type === "expression_statement") {
        const a = stmt.namedChildren[0];
        if (a?.type === "assignment_expression") {
          const left = a.childForFieldName("left")!.text;
          const right = a.childForFieldName("right")!;
          const mm = left.match(/^(?:module\.)?exports\.(\w+)$/);
          if (mm) { m.exports.set(mm[1], right); if (isFn(right)) m.functions.set(mm[1], right); }
          if (left === "module.exports") {
            m.defaultExport = right;
            if (right.type === "object") for (const p of right.namedChildren) {
              if (p.type === "shorthand_property_identifier") m.exports.set(p.text, m.functions.get(p.text) ?? m.locals.get(p.text) ?? p);
              if (p.type === "pair") m.exports.set(unq(p.childForFieldName("key")!.text), p.childForFieldName("value")!);
              if (p.type === "method_definition") { const k = p.childForFieldName("name")!.text; m.exports.set(k, p); m.functions.set(k, p); }
            }
            const model = this.modelFrom(right, m, "default", a.startPosition.row + 1);
            if (model) m.models.set("default", model);
          }
        }
      }
    }
    // function names on exported object literals (module.exports = { list() {…} }) are also callable as fns
    return m;
  }

  protected modelFrom(val: SyntaxNode, m: Mod, local: string, line: number): Model | undefined {
    const call = val.type === "await_expression" ? val.namedChildren[0] : val;
    if (call?.type !== "call_expression") return;
    const callee = calleeText(call);
    const args = call.childForFieldName("arguments")?.namedChildren ?? [];
    if (/(^|\.)model$/.test(callee) && args[0]?.type === "string") {
      // mongoose.model('Book', BookSchema[, 'collection'])
      const name = unq(args[0].text);
      const schemaNode = args[1]?.type === "identifier" ? m.locals.get(args[1].text) : args[1];
      const schemaObj = schemaNode ? walkFind(schemaNode, (n) => n.type === "object") : undefined;
      return { name, table: args[2]?.type === "string" ? unq(args[2].text) : mongoosePlural(name), via: "mongoose", columns: objKeys(schemaObj), file: m.file, line };
    }
    if (/(^|\.)define$/.test(callee) && args[0]?.type === "string") {
      const name = unq(args[0].text);
      return { name, table: tableOpt(args[2]) ?? pluralize(name), via: "sequelize", columns: objKeys(args[1]), file: m.file, line };
    }
    void local;
    return;
  }

  protected resolve(from: string, spec: string): string | undefined {
    if (!spec.startsWith(".")) return undefined;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    for (const e of ["", ".js", ".ts", ".cjs", ".mjs", ".jsx", ".tsx", "/index.js", "/index.ts", "/index.jsx", "/index.tsx"]) if (this.files.includes(base + e) || this.extra.has(base + e)) return base + e;
    // there, but not code we read: package.json, a generated or static folder
    if (["", ".json", ".js", ".ts", ".mjs", ".cjs", ".d.ts", ".node", "/index.js", "/index.ts"].some((e) => existsSync(path.join(this.root, base + e))) || existsSync(path.join(this.root, base.replace(/\.js$/, ".ts")))) return undefined;
    return `!missing:${base}`;
  }

  /* ---------------- routing ---------------- */

  protected registrations(m: Mod, routerVar: string): Reg[] {
    const out: Reg[] = [];
    for (const n of walk(m.root)) {
      if (n.type !== "call_expression") continue;
      const f = n.childForFieldName("function");
      if (f?.type !== "member_expression") continue;
      const prop = f.childForFieldName("property")?.text ?? "";
      const obj = f.childForFieldName("object")!;
      const args = (n.childForFieldName("arguments")?.namedChildren ?? []).filter((x) => x.type !== "comment");
      // router.route('/x').get(h).post(h)
      const routeBase = routeChainBase(obj, routerVar);
      if (routeBase && VERBS.has(prop)) {
        out.push({ kind: "route", method: verb(prop), path: routeBase, args, line: n.startPosition.row + 1, pos: n.startIndex });
        continue;
      }
      if (obj.type !== "identifier" || obj.text !== routerVar) continue;
      if (VERBS.has(prop) && args[0] && isPathArg(args[0])) {
        out.push({ kind: "route", method: verb(prop), path: unq(args[0].text), args: args.slice(1), line: n.startPosition.row + 1, pos: n.startIndex });
      } else if (prop === "use") {
        const hasPath = args[0] && isPathArg(args[0]);
        out.push({ kind: "use", path: hasPath ? unq(args[0].text) : "", args: hasPath ? args.slice(1) : args, line: n.startPosition.row + 1, pos: n.startIndex });
      }
    }
    return out.sort((a, b) => a.pos - b.pos);
  }

  protected mountRouter(m: Mod, routerVar: string, prefix: string, inherited: NonNullable<Endpoint["before"]>, stack: Set<string>) {
    const key = `${m.file}#${routerVar}`;
    if (stack.has(key)) return;
    stack = new Set(stack).add(key);
    this.mountedRouters.add(key);
    this.usedFiles.add(m.file);
    const chain = [...inherited];
    for (const r of this.registrations(m, routerVar)) {
      if (r.kind === "use") {
        const scope = joinUrl(prefix, r.path);
        const middlewares: NonNullable<Endpoint["before"]> = [];
        for (const a of r.args) {
          const sub = this.asRouter(m, a);
          if (sub === "missing") continue;
          if (sub) { this.mountRouter(sub.mod, sub.var, scope, [...chain, ...middlewares], stack); continue; }
          const mw = this.asMiddleware(m, a, scope);
          if (mw) middlewares.push(...mw);
        }
        chain.push(...middlewares);
        continue;
      }
      const full = joinUrl(prefix, r.path);
      const appPath = toTemplate(full);
      const handlers = r.args.flatMap((a) => this.expandHandlerArg(m, a));
      const last = handlers.pop();
      const before = groupValidators([
        ...chain.filter((b) => appPath === b.pattern || appPath.startsWith(b.pattern === "/" ? "/" : b.pattern + "/") || b.pattern === "" || b.pattern === "/"),
        ...handlers.flatMap((h) => this.middlewareEntry(h, appPath)),
      ]);
      const handler = last ? this.handlerFn(last, `${r.method} ${appPath}`) : undefined;
      const e: Endpoint = {
        id: `${r.method} ${appPath}`, method: r.method!, path: appPath, rawPath: r.path, appPath,
        handler: handler ? { className: handler.mod ? modName(handler.mod.file) : "?", method: handler.name, loc: { file: handler.mod.file, line: handler.node.startPosition.row + 1 } } : undefined,
        params: [...appPath.matchAll(/\{(\w+)\}/g)].map((x) => ({ name: x[1], in: "path" as const, required: true })),
        source: "express", confidence: handler ? 0.9 : 0.6, before: before.length ? before : undefined,
      };
      if (!handler && last && this.nameIsMissing(last)) this.warnings.push(`${e.id}: handler not resolved (${m.file}:${r.line})`);
      if (!handler || last!.node.type === "call_expression" || (handler.node.childForFieldName("parameters")?.namedChildren.filter((x) => x.type !== "comment").length ?? 0) >= 3) this.passesOn.add(e);
      this.endpoints.push(e);
      this.addNode({ id: `endpoint:${e.id}`, kind: "endpoint", name: e.id, loc: { file: m.file, line: r.line }, data: { source: "express" } });
      if (handler) this.edges.push({ from: `endpoint:${e.id}`, to: handler.id, kind: "handled_by", confidence: 0.9, via: "express route" });
    }
  }

  /** Is this `use()` argument a router (local, required, or inline require)? */
  protected asRouter(m: Mod, a: SyntaxNode): { mod: Mod; var: string } | "missing" | undefined {
    if (a.type === "identifier" && m.routers.has(a.text)) return { mod: m, var: a.text };
    const req = a.type === "identifier" ? m.requires.get(a.text) : requireSpec(a) ? { ...requireSpec(a)!, file: this.resolve(m.file, requireSpec(a)!.spec) } : undefined;
    if (!req?.file) return;
    if (req.file.startsWith("!missing:")) {
      this.warned.set(`${m.file}|${req.spec}`, `${m.file}: require('${req.spec}') points to a file that doesn't exist — the routes mounted from it are never registered`);
      return "missing";
    }
    const target = this.mods.get(req.file);
    if (!target) return;
    const exported = req.member ? target.exports.get(req.member) : target.defaultExport;
    if (exported?.type === "identifier" && target.routers.has(exported.text)) return { mod: target, var: exported.text };
    if (exported && isRouterCall(exported)) { target.routers.add("__default"); return { mod: target, var: exported.text }; }
    return;
  }

  /** Expand `[check(), check()]`, exported arrays like `exports.upload = [multer.single(), fn]`. */
  protected expandHandlerArg(m: Mod, a: SyntaxNode, name?: string): { m: Mod; node: SyntaxNode; name?: string }[] {
    if (a.type === "comment") return [];
    if (a.type === "array") return a.namedChildren.filter((x) => x.type !== "comment").flatMap((x, i, arr) => this.expandHandlerArg(m, x, i === arr.length - 1 ? name : undefined));
    const res = this.resolveValue(m, a);
    // exports.create = [validate, async (req, res) => …]  -> the last element is "create"
    if (res?.node.type === "array") {
      const els = res.node.namedChildren.filter((x) => x.type !== "comment");
      return els.flatMap((x, i) => this.expandHandlerArg(res.m, x, i === els.length - 1 ? res.name : undefined));
    }
    return [{ m, node: a, name }];
  }

  protected asMiddleware(m: Mod, a: SyntaxNode, scope: string): NonNullable<Endpoint["before"]> {
    return this.middlewareEntry({ m, node: a }, scope || "/");
  }

  protected middlewareEntry(h: { m: Mod; node: SyntaxNode; name?: string }, pattern: string): NonNullable<Endpoint["before"]> {
    const fn = this.handlerFn(h, undefined, true);
    if (fn) return [{ kind: "middleware", className: modName(fn.mod.file), method: fn.name, methodId: fn.id, pattern }];
    // external middleware: cors(), express.json(), check('email'), passport.authenticate('jwt'), upload.single('file')
    const label = h.node.type === "call_expression" ? calleeText(h.node) + "()" : h.node.text.slice(0, 40);
    // check('email', '…').isEmail().normalizeEmail()  ->  validate(email)
    const root = h.node.text.match(/^(check|body|param|query|header|cookie)\(\s*['"`]([^'"`]+)/);
    if (root) return [{ kind: "middleware", className: "express-validator", method: `validate(${root[2]})`, pattern }];
    return [{ kind: "middleware", className: "external", method: label, pattern }];
  }

  /** Resolve a handler/middleware expression to a function unit. */
  protected handlerFn(h: { m: Mod; node: SyntaxNode; name?: string }, inlineName?: string, quiet = false): Fn | undefined {
    const { m, node } = h;
    if (isFn(node)) {
      const name = h.name ?? (inlineName ? `(inline ${inlineName})` : `(inline middleware :${node.startPosition.row + 1})`);
      return this.registerFn(m, name, node);
    }
    const res = this.resolveValue(m, node);
    if (res && isFn(res.node)) return this.registerFn(res.m, res.name, res.node);
    // security.isAuthorized(), handle(create): the function that was called, or the project function it wraps
    if (!quiet && node.type === "call_expression") {
      for (const a of node.childForFieldName("arguments")?.namedChildren ?? []) {
        const inner = isFn(a) || a.type === "identifier" || a.type === "member_expression" ? this.handlerFn({ m, node: a, name: h.name }, inlineName, true) : undefined;
        if (inner) return inner;
      }
      const made = this.resolveValue(m, node.childForFieldName("function")!);
      if (made && isFn(made.node)) return this.registerFn(made.m, made.name, made.node);
    }
    return;
  }

  /** True when the code names a handler that isn't there: `books.remove` after remove was deleted from ./books. */
  private nameIsMissing({ m, node }: { m: Mod; node: SyntaxNode }): boolean {
    const n = unwrapTs(node);
    const root = n.type === "member_expression" ? n.childForFieldName("object")! : n;
    if (root.type !== "identifier") return false;
    const req = m.requires.get(root.text);
    if (req) {
      const t = req.file && !req.file.startsWith("!missing:") ? this.mods.get(req.file) : undefined;
      if (!t || t.stars.length) return false;
      if (n.type === "identifier") return !this.exported(t.file, req.member);
      // a class instance or a computed object may well have it; a plain module says what it exports
      if (req.member) return !this.exported(t.file, req.member);
      return !t.defaultExport && (t.exports.size > 0 || t.reexports.size > 0) || t.defaultExport?.type === "object";
    }
    if (n.type !== "identifier" || m.functions.has(n.text) || m.locals.has(n.text) || m.classes.has(n.text)) return false;
    return !new RegExp(`\\b(const|let|var|function|class|import|of)\\b[^;\\n]*\\b${n.text.replace(/\$/g, "\\$")}\\b|[({,]\\s*${n.text.replace(/\$/g, "\\$")}\\s*[,)}]\\s*(=>|\\{)`).test(m.src);
  }

  /** What `import { name } from file` gives you, following re-exports and barrels. */
  /** Libraries that turn models into REST routes while the server starts. */
  private generator(): string | undefined {
    for (const m of this.mods.values()) for (const r of m.requires.values()) if (/^(finale-rest|epilogue|express-restify-mongoose|json-server|sequelize-restful|sequelize-crud-router|express-crud-router|@adminjs\/express|swagger-tools|express-openapi|express-openapi-validator|exegesis-express|openapi-backend)$/.test(r.spec)) return r.spec;
    return;
  }

  protected exported(file: string | undefined, name: string | undefined, depth = 0): { m: Mod; node: SyntaxNode } | undefined {
    const t = file ? this.mods.get(file) : undefined;
    if (!t || depth > 6) return;
    if (!name || name === "default") {
      if (t.defaultExport) return { m: t, node: t.defaultExport };
      const re = t.reexports.get("default"); // export { default } from './x'
      return re ? this.exported(re.file, re.member, depth + 1) : t.exports.has("default") ? { m: t, node: t.exports.get("default")! } : undefined;
    }
    const own = t.exports.get(name) ?? t.functions.get(name);
    if (own) return { m: t, node: own };
    const re = t.reexports.get(name);
    if (re) return this.exported(re.file, re.member, depth + 1);
    for (const st of t.stars) { const hit = this.exported(st, name, depth + 1); if (hit) return hit; }
    return;
  }

  /** `thing.prop` where thing is an object literal, a class, or an instance of one. */
  protected memberOf(m: Mod, owner: SyntaxNode, label: string, prop: string, depth: number): { m: Mod; name: string; node: SyntaxNode } | undefined {
    if (depth > 6) return;
    const o = unwrapTs(owner);
    if (o.type === "object") {
      for (const p of o.namedChildren) {
        if (p.type === "shorthand_property_identifier" && p.text === prop) { const r = this.resolveValue(m, p, depth + 1); if (r) return r; }
        const k = p.childForFieldName("key")?.text ?? p.childForFieldName("name")?.text;
        if (k === prop) return { m, name: `${label}.${prop}`, node: p.type === "method_definition" ? p : unwrapTs(p.childForFieldName("value")!) };
      }
      return;
    }
    if (o.type === "new_expression") {
      const cls = this.resolveValue(m, o.childForFieldName("constructor")!, depth + 1);
      return cls && this.memberOf(cls.m, cls.node, cls.name, prop, depth + 1);
    }
    if (/^(abstract_)?class(_declaration)?$/.test(o.type)) {
      const cname = o.childForFieldName("name")?.text ?? label;
      for (const b of o.childForFieldName("body")?.namedChildren ?? []) {
        if (b.childForFieldName("name")?.text !== prop) continue;
        if (b.type === "method_definition") return { m, name: `${cname}.${prop}`, node: b };
        const v = b.childForFieldName("value");
        if (v) return { m, name: `${cname}.${prop}`, node: unwrapTs(v) };
      }
    }
    return;
  }

  /** identifier / member expression -> the value node it refers to (across modules). */
  protected resolveValue(m: Mod, node: SyntaxNode, depth = 0): { m: Mod; name: string; node: SyntaxNode } | undefined {
    if (depth > 6) return;
    if (node.type === "identifier" || node.type === "shorthand_property_identifier" || node.type === "type_identifier") {
      const fn = m.functions.get(node.text);
      if (fn) return { m, name: node.text, node: fn };
      const local = m.locals.get(node.text) ?? m.classes.get(node.text);
      if (local) return { m, name: node.text, node: unwrapTs(local) };
      const req = m.requires.get(node.text);
      if (req?.file && !req.file.startsWith("!missing:")) {
        const hit = this.exported(req.file, req.member);
        if (!hit) return;
        const { m: t, node: v } = hit;
        if (v.type === "identifier" || v.type === "shorthand_property_identifier") return this.resolveValue(t, v, depth + 1) ?? { m: t, name: req.member ?? node.text, node: v };
        return { m: t, name: req.member ?? node.text, node: unwrapTs(v) };
      }
      return;
    }
    if (node.type === "member_expression") {
      const obj = node.childForFieldName("object")!;
      const prop = node.childForFieldName("property")!.text;
      // this.other() inside a class or object literal
      if (obj.type === "this") {
        let p: SyntaxNode | null = node.parent;
        while (p && !/^(class|class_declaration|abstract_class_declaration|object)$/.test(p.type)) p = p.parent;
        return p ? this.memberOf(m, p, p.childForFieldName("name")?.text ?? modName(m.file), prop, depth + 1) : undefined;
      }
      if (obj.type !== "identifier") return;
      const req = m.requires.get(obj.text);
      if (req?.file && !req.file.startsWith("!missing:") && !req.member) {
        const hit = this.exported(req.file, prop);
        if (hit) return hit.node.type === "identifier" ? this.resolveValue(hit.m, hit.node, depth + 1) : { m: hit.m, name: prop, node: unwrapTs(hit.node) };
      }
      const owner = this.resolveValue(m, obj, depth + 1);
      if (owner) return this.memberOf(owner.m, owner.node, owner.name, prop, depth + 1);
    }
    return;
  }

  /* ---------------- units + call graph ---------------- */

  protected registerFn(m: Mod, name: string, node: SyntaxNode): Fn {
    const id = `method:${m.file}#${name}`;
    let fn = this.fns.get(id);
    if (fn) return fn;
    fn = { id, name, mod: m, node, role: roleOf(m.file, name) };
    this.fns.set(id, fn);
    this.usedFiles.add(m.file);
    this.addNode({ id, kind: "method", name: `${modName(m.file)}.${name}`, loc: { file: m.file, line: node.startPosition.row + 1 },
      data: { className: modName(m.file), role: fn.role } });
    this.addNode({ id: `class:${m.file}`, kind: "class", name: modName(m.file), loc: { file: m.file, line: 1 }, data: { role: fn.role } });
    // a queue, not recursion: call chains can be longer than the JS stack
    this.toScan.push(fn);
    if (!this.scanning) {
      this.scanning = true;
      try {
        for (let f = this.toScan.shift(); f; f = this.toScan.shift()) {
          const data = this.scanFn(f);
          if (data.length) this.nodes.get(f.id)!.data!.sql = data;
        }
      } finally { this.scanning = false; }
    }
    return fn;
  }
  private toScan: Fn[] = [];
  private scanning = false;

  /** Walk a function body: calls into other project functions, model / SQL data access. */
  protected scanFn(fn: Fn): { table: string; op: "read" | "write"; via: string }[] {
    if (this.scanned.has(fn.id)) return [];
    this.scanned.add(fn.id);
    const m = fn.mod;
    const data = new Map<string, { op: "read" | "write"; via: string }>();
    const note = (table: string, op: "read" | "write", via: string) => {
      if (data.get(table)?.op !== "write") data.set(table, { op, via });
    };
    // local vars that hold model instances: const book = new Book(...) / await Book.findById(...)
    const instanceOf = new Map<string, Model>();

    for (const n of walk(fn.node)) {
      if (n.type === "variable_declarator") {
        const v = n.childForFieldName("value");
        const name = n.childForFieldName("name")?.text;
        if (!v || !name) continue;
        const inner = v.type === "await_expression" ? v.namedChildren[0] : v;
        if (inner?.type === "new_expression") {
          const model = this.modelByName(m, inner.childForFieldName("constructor")?.text ?? "");
          if (model) instanceOf.set(name, model);
        }
        if (inner?.type === "call_expression") {
          const f = inner.childForFieldName("function");
          if (f?.type === "member_expression") {
            const model = this.modelByName(m, f.childForFieldName("object")!.text);
            if (model) instanceOf.set(name, model);
          }
        }
      }
      if (n.type === "string" || n.type === "template_string") {
        const text = unq(n.text);
        if (looksLikeSql(text)) for (const u of sqlTables(text)) note(u.table, u.op, "sql");
      }
      if (n.type !== "call_expression") continue;
      const f = n.childForFieldName("function")!;
      if (f.type === "member_expression") {
        const obj = f.childForFieldName("object")!;
        const prop = f.childForFieldName("property")!.text;
        // Model.find() / instance.save() / prisma.user.findMany()
        const model = this.modelByName(m, obj.text) ?? instanceOf.get(obj.text);
        if (model && (READ_OPS.has(prop) || WRITE_OPS.has(prop))) { note(model.table, WRITE_OPS.has(prop) ? "write" : "read", model.via); continue; }
        if (obj.type === "member_expression" && this.isPrisma(obj.childForFieldName("object")!, obj.childForFieldName("property")!.text) && (READ_OPS.has(prop) || WRITE_OPS.has(prop))) {
          note(this.prismaTable(obj.childForFieldName("property")!.text), WRITE_OPS.has(prop) ? "write" : "read", "prisma"); continue;
        }
      }
      const target = this.resolveValue(m, f);
      if (target && isFn(target.node) && target.node !== fn.node) {
        const t = this.registerFn(target.m, target.name, target.node);
        this.edges.push({ from: fn.id, to: t.id, kind: "calls", confidence: 0.9, via: f.type === "identifier" ? "function call" : `${f.childForFieldName("object")?.text}.${f.childForFieldName("property")?.text}` });
      }
    }
    return [...data].map(([table, v]) => ({ table, ...v }));
  }

  protected isPrisma(client: SyntaxNode, _model: string): boolean { return /prisma$/i.test(client.text); }
  protected prismaTable(model: string): string { return model; }

  protected modelByName(m: Mod, name: string): Model | undefined {
    const local = m.models.get(name);
    if (local) return local;
    const req = m.requires.get(name);
    if (req?.file && !req.file.startsWith("!missing:")) {
      const t = this.mods.get(req.file);
      if (!t) return;
      if (req.member) return t.models.get(req.member) ?? (t.exports.get(req.member)?.type === "identifier" ? t.models.get(t.exports.get(req.member)!.text) : undefined);
      if (t.models.has("default")) return t.models.get("default");
      if (t.defaultExport?.type === "identifier") return t.models.get(t.defaultExport.text);
    }
    return;
  }

  protected addNode(n: GraphNode) { if (!this.nodes.has(n.id)) this.nodes.set(n.id, n); }
}

/* ------------------------------------------------------------------ */

/** Merge consecutive express-validator checks into one "validate(email, password)" entry. */
function groupValidators(list: NonNullable<Endpoint["before"]>): NonNullable<Endpoint["before"]> {
  const out: NonNullable<Endpoint["before"]> = [];
  for (const b of list) {
    const prev = out[out.length - 1];
    if (b.className === "express-validator" && prev?.className === "express-validator") {
      const fields = new Set([...prev.method.slice(9, -1).split(", "), ...b.method.slice(9, -1).split(", ")]);
      prev.method = `validate(${[...fields].join(", ")})`;
    } else out.push({ ...b });
  }
  return out;
}

function requireSpec(n: SyntaxNode | null | undefined): { spec: string; member?: string } | undefined {
  if (!n) return;
  if (n.type === "member_expression") {
    const inner = requireSpec(n.childForFieldName("object"));
    if (inner) return { ...inner, member: n.childForFieldName("property")!.text };
    return;
  }
  if (n.type === "await_expression") return requireSpec(n.namedChildren[0]);
  if (n.type !== "call_expression" || n.childForFieldName("function")?.text !== "require") return;
  const a = n.childForFieldName("arguments")?.namedChildren[0];
  return a?.type === "string" ? { spec: unq(a.text) } : undefined;
}

export function isFn(n: SyntaxNode | null | undefined): boolean {
  return !!n && ["function_declaration", "function_expression", "function", "arrow_function", "method_definition", "generator_function_declaration"].includes(n.type);
}
function isAppCall(n: SyntaxNode): boolean { return n.type === "call_expression" && /^express$/.test(calleeText(n)); }
function isRouterCall(n: SyntaxNode): boolean { return n.type === "call_expression" && /(^|\.)Router$/.test(calleeText(n)); }
export function calleeText(n: SyntaxNode): string { return n.childForFieldName("function")?.text.replace(/\s+/g, "") ?? ""; }
function isPathArg(n: SyntaxNode): boolean { return n.type === "string" || n.type === "template_string"; }
function verb(p: string): HttpMethod { return (p === "all" ? "ANY" : p.toUpperCase()) as HttpMethod; }
export function unq(t: string): string { return t.replace(/^["'`]|["'`]$/g, ""); }
/** (x as T), x satisfies T, x! -> x */
export function unwrapTs(n: SyntaxNode): SyntaxNode {
  while (["as_expression", "satisfies_expression", "non_null_expression", "parenthesized_expression"].includes(n.type) && n.namedChildren[0]) n = n.namedChildren[0];
  return n;
}
export function modName(file: string): string {
  // every Next.js handler lives in a file called "route", so its folder is its name
  const next = /(?:^|\/)app\/(.+)\/route\.[jt]sx?$/.exec(file);
  if (next) return next[1];
  return path.posix.basename(file).replace(/\.(c|m)?[jt]sx?$/, "");
}

function routeChainBase(obj: SyntaxNode, routerVar: string): string | undefined {
  // obj is router.route('/x') or router.route('/x').get(h) (chained)
  let cur: SyntaxNode | null = obj;
  while (cur?.type === "call_expression") {
    const f = cur.childForFieldName("function");
    if (f?.type !== "member_expression") return;
    if (f.childForFieldName("property")?.text === "route" && f.childForFieldName("object")?.text === routerVar) {
      const a = cur.childForFieldName("arguments")?.namedChildren[0];
      return a ? unq(a.text) : undefined;
    }
    cur = f.childForFieldName("object");
  }
  return;
}

function findCall(root: SyntaxNode, pred: (c: SyntaxNode) => boolean): SyntaxNode | undefined {
  for (const n of walk(root)) if (n.type === "call_expression" && pred(n)) return n;
  return;
}
export function walkFind(root: SyntaxNode, pred: (n: SyntaxNode) => boolean): SyntaxNode | undefined {
  for (const n of walk(root)) if (pred(n)) return n;
  return;
}

function objKeys(obj: SyntaxNode | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (obj?.type !== "object") return out;
  for (const p of obj.namedChildren) {
    if (p.type !== "pair") continue;
    const k = unq(p.childForFieldName("key")!.text);
    const v = p.childForFieldName("value")!;
    const type = v.type === "object" ? (walkFind(v, (x) => x.type === "pair" && x.childForFieldName("key")?.text === "type")?.childForFieldName("value")?.text ?? "object") : v.text;
    out[k] = type.replace(/^(DataTypes|Sequelize|mongoose\.Schema\.Types|Schema\.Types)\./, "").slice(0, 40);
  }
  return out;
}

function tableOpt(opts: SyntaxNode | undefined): string | undefined {
  if (opts?.type !== "object") return;
  for (const p of opts.namedChildren) if (p.type === "pair" && unq(p.childForFieldName("key")!.text) === "tableName") return unq(p.childForFieldName("value")!.text);
  return;
}

/** Mongoose: lowercase + plural. */
function mongoosePlural(name: string): string { return pluralize(name.toLowerCase()); }
function pluralize(w: string): string {
  if (/[^aeiou]y$/i.test(w)) return w.slice(0, -1) + "ies";
  if (/(s|x|z|ch|sh)$/i.test(w)) return w + "es";
  return w + "s";
}

function joinUrl(a: string, b: string): string {
  const j = "/" + [a, b].map((x) => x.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
  return j;
}
/** "/books/:id" -> "/books/{id}" (the template style the matcher uses) */
function toTemplate(p: string): string { return p.replace(/:(\w+)(\([^)]*\))?\??/g, "{$1}"); }

function roleOf(file: string, name: string): string {
  const f = file.toLowerCase();
  if (/middleware/.test(f) || /^(protect|auth|authenticate|admin|isadmin|verify)/i.test(name)) return "middleware";
  if (/controller/.test(f)) return "controller";
  if (/service/.test(f)) return "service";
  if (/(repo|repository|dao)/.test(f)) return "repository";
  if (/route/.test(f)) return "route";
  if (/(worker|job|queue)/.test(f)) return "worker";
  return "function";
}

/**
 * Spring Boot backend indexer.
 *
 * Builds:
 *  - endpoints, from three sources (in order of trust):
 *      1. mapping annotations on the controller method
 *      2. mapping annotations inherited from an interface in the repo
 *      3. OpenAPI spec operationId -> controller method (API-first / generated interfaces)
 *  - a call graph between Spring beans, resolved through injected fields,
 *    with @Profile / @Primary used to pick between implementations
 *  - repository -> entity -> table edges
 */
import path from "node:path";
import { resolveConstants, parseJavaFile, baseType, typeArgs, type JavaClass, type JavaMethod, type Annotation } from "./java.js";
import { readSpringConfig, resolvePlaceholders, type SpringConfig } from "./config.js";
import { readSpecs, type Spec, type SpecOperation } from "./openapi.js";
import { listFiles, isTestPath } from "./files.js";
import { sqlTables, looksLikeSql, type SqlUse } from "./sql.js";
import { withTrees } from "../parse/treesitter.js";
import type { Endpoint, FlowGraph, GraphEdge, GraphNode, HttpMethod, Param } from "../graph/types.js";

const MAPPING: Record<string, HttpMethod | null> = {
  GetMapping: "GET", PostMapping: "POST", PutMapping: "PUT", PatchMapping: "PATCH",
  DeleteMapping: "DELETE", RequestMapping: null,
};
const STEREOTYPES = new Set(["Service", "Component", "Repository", "RestController", "Controller", "Mapper", "Configuration"]);
const SPRING_DATA = new Set(["Repository", "CrudRepository", "ListCrudRepository", "PagingAndSortingRepository",
  "JpaRepository", "JpaSpecificationExecutor", "MongoRepository", "ReactiveCrudRepository", "R2dbcRepository"]);

export const indexSpringBackend = (rootDir: string): Promise<FlowGraph> => withTrees(() => indexSpringBackendFiles(rootDir));

async function indexSpringBackendFiles(rootDir: string): Promise<FlowGraph> {
  const root = path.resolve(rootDir);
  const files = await listFiles(root);
  const warnings: string[] = [];

  const config = await readSpringConfig(root, files);
  const specs = await readSpecs(root, files);

  const classes: JavaClass[] = [];
  for (const f of files.filter((f) => f.endsWith(".java") && !isTestPath(f))) {
    try { classes.push(...(await parseJavaFile(path.join(root, f), f))); }
    catch (e) { warnings.push(`parse failed: ${f} (${(e as Error).message})`); }
  }

  resolveConstants(classes);
  const model = new Model(classes, config);
  const endpoints = findEndpoints(model, config, specs, warnings);
  applyInterceptors(model, endpoints, warnings);

  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const addNode = (n: GraphNode) => { if (!nodes.has(n.id)) nodes.set(n.id, n); return n.id; };

  // classes + methods
  for (const c of classes) {
    addNode({ id: classId(c), kind: c.annotations.some((a) => a.name === "Entity") ? "entity" : "class", name: c.name,
      loc: { file: c.file, line: c.line },
      data: { fqn: c.fqn, kind: c.kind, role: model.role(c), profiles: model.profiles(c),
        generatedImpl: model.isGeneratedImpl(c) || undefined } });
    for (const m of c.methods) {
      const fromSql = model.sqlOf(m);
      const sql = fromSql.length ? fromSql : model.repoOps(c, m.name);
      addNode({ id: methodId(c, m.name, m.params.length), kind: "method", name: `${c.name}.${m.name}`, loc: { file: c.file, line: m.line },
        data: { className: c.name, returnType: m.returnType, params: m.params.map((p) => `${p.type} ${p.name}`), sql: sql.length ? sql : undefined } });
    }
  }

  // call graph between beans
  for (const c of classes) {
    for (const m of c.methods) {
      const seen = new Set<string>();
      for (const inv of m.invocations) {
        for (const t of model.resolveCall(c, m, inv.receiver, inv.name, inv.argc)) {
          const key = `${t.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          // Ensure a target node exists even for generated / bodiless methods.
          addNode({ id: t.id, kind: "method", name: `${t.cls.name}.${inv.name}`, loc: { file: t.cls.file, line: t.line ?? t.cls.line },
            data: { className: t.cls.name, declaredOnly: t.line === undefined || undefined, sql: model.repoOps(t.cls, inv.name).length ? model.repoOps(t.cls, inv.name) : undefined } });
          edges.push({ from: methodId(c, m.name, m.params.length), to: t.id, kind: "calls", confidence: t.confidence, via: t.via });
        }
      }
    }
  }

  // interface -> implementations
  for (const c of classes) {
    for (const impl of model.implementationsOf(c.name)) {
      edges.push({ from: classId(c), to: classId(impl.cls), kind: "implemented_by", confidence: impl.confidence, via: impl.via });
    }
  }

  // repositories -> entities -> tables
  for (const c of classes) {
    if (model.role(c) !== "repository") continue;
    const ent = model.entityOfRepository(c);
    if (ent) edges.push({ from: classId(c), to: classId(ent.cls), kind: "persists", confidence: ent.confidence, via: ent.via });
  }
  for (const c of model.entities()) {
    const t = model.tableOf(c);
    addNode({ id: `table:${t.name}`, kind: "table", name: t.name, data: { columns: model.columnsOf(c) } });
    edges.push({ from: classId(c), to: `table:${t.name}`, kind: "maps_to", confidence: t.confidence, via: t.via });
  }

  // endpoints
  for (const e of endpoints) {
    addNode({ id: `endpoint:${e.id}`, kind: "endpoint", name: e.id, loc: e.handler?.loc, data: { source: e.source } });
    if (e.handler) {
      const c = model.byName(e.handler.className)[0];
      if (c) edges.push({ from: `endpoint:${e.id}`, to: methodId(c, e.handler.method), kind: "handled_by", confidence: e.confidence, via: e.source });
    }
    for (const [kind, type] of [["accepts", e.requestBody], ["returns", e.responseType]] as const) {
      if (!type) continue;
      const dtoName = baseType(type) === "List" ? baseType(typeArgs(type)[0] ?? type) : baseType(type);
      const dtoId = `dto:${dtoName}`;
      addNode({ id: dtoId, kind: "dto", name: dtoName, data: dtoData(model, specs, dtoName) });
      edges.push({ from: `endpoint:${e.id}`, to: dtoId, kind, confidence: 0.9 });
    }
  }

  if (!endpoints.length) warnings.push("No HTTP endpoints found. Is this a Spring Boot backend root?");

  return {
    version: 1, outside: outside(classes),
    root,
    indexedAt: new Date().toISOString(),
    endpoints,
    nodes: [...nodes.values()],
    edges,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* Endpoint discovery                                                  */
/* ------------------------------------------------------------------ */

function findEndpoints(model: Model, config: SpringConfig, specs: Spec[], warnings: string[]): Endpoint[] {
  const out: Endpoint[] = [];
  const specOps = new Map<string, SpecOperation[]>();
  for (const s of specs) for (const op of s.operations) {
    if (!op.operationId) continue;
    specOps.set(op.operationId, [...(specOps.get(op.operationId) ?? []), op]);
  }
  const usedOps = new Set<SpecOperation>();

  for (const c of model.controllers()) {
    const classPrefixes = mappingPaths(c.annotations, config);
    for (const m of c.methods) {
      // 1. direct annotation
      let found = mappingOf(m.annotations, config);
      let source: Endpoint["source"] = "annotation";
      let confidence = 0.95;
      let prefixes = classPrefixes;

      // 2. inherited from an interface we have the source for
      if (!found) {
        for (const ifaceName of c.implements) {
          const iface = model.byName(ifaceName)[0];
          const im = iface?.methods.find((x) => x.name === m.name && x.params.length === m.params.length);
          const fromIface = im && mappingOf(im.annotations, config);
          if (fromIface) {
            found = fromIface;
            source = "interface-annotation";
            confidence = 0.9;
            if (!classPrefixes.some(Boolean)) prefixes = mappingPaths(iface!.annotations, config);
            m.params.forEach((p, i) => { if (!p.annotations.length) p.annotations = im!.params[i]?.annotations ?? []; });
            break;
          }
        }
      }

      // 3. OpenAPI operationId (controller implements a generated *Api interface)
      let op: SpecOperation | undefined;
      if (!found && specOps.has(m.name) && (hasAnn(m.annotations, "Override") || c.implements.some((i) => !model.byName(i).length))) {
        const candidates = specOps.get(m.name)!;
        op = candidates[0];
        found = { methods: [op.method], paths: [op.path] };
        source = "openapi";
        confidence = candidates.length > 1 ? 0.6 : 0.85;
        usedOps.add(op);
        if (!classPrefixes.some(Boolean)) {
          const spec = specs.find((s) => s.file === op!.specFile);
          prefixes = [spec?.serverPath ?? ""];
          if (spec?.serverPath) warnings.push(`${c.name}: no class-level @RequestMapping; assumed spec server path "${spec.serverPath}" as prefix`);
        }
      }
      if (!found) continue;

      const { params, requestBody } = paramsOf(m, op);
      const responseType = unwrap(m.returnType);
      const security = m.annotations.find((a) => a.name === "PreAuthorize")?.args.value as string | undefined;

      for (const prefix of prefixes) for (const raw of found.paths) for (const method of found.methods) {
        const full = joinPath(config.contextPath, config.servletPath, prefix, raw);
        out.push({
          id: `${method} ${full}`,
          method,
          path: full,
          rawPath: raw || "/",
          appPath: joinPath(prefix, raw),
          handler: { className: c.name, method: m.name, loc: { file: c.file, line: m.line } },
          params,
          requestBody,
          responseType: responseType === "void" ? undefined : responseType,
          source,
          confidence,
          security,
        });
      }
    }
  }

  for (const s of specs) for (const op of s.operations) {
    if (!usedOps.has(op) && op.operationId) warnings.push(`spec operation ${op.operationId} (${op.method} ${op.path}) has no controller method`);
  }

  // de-duplicate (same route reached twice)
  const byId = new Map<string, Endpoint>();
  for (const e of out) {
    const prev = byId.get(e.id);
    if (prev && prev.handler?.className !== e.handler?.className) warnings.push(`duplicate route ${e.id}: ${prev.handler?.className}.${prev.handler?.method} and ${e.handler?.className}.${e.handler?.method}`);
    if (!prev || prev.confidence < e.confidence) byId.set(e.id, e);
  }
  return [...byId.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

function mappingOf(anns: Annotation[], config: SpringConfig): { methods: (HttpMethod)[]; paths: string[] } | undefined {
  for (const a of anns) {
    if (!(a.name in MAPPING)) continue;
    const fixed = MAPPING[a.name];
    let methods: HttpMethod[];
    if (fixed) methods = [fixed];
    else {
      const raw = a.args.method;
      const list = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
      methods = list.map((x) => x.split(".").pop()!.toUpperCase() as HttpMethod);
      if (!methods.length) methods = ["ANY"]; // unrestricted @RequestMapping
    }
    return { methods, paths: mappingPaths([a], config) };
  }
  return undefined;
}

function mappingPaths(anns: Annotation[], config: SpringConfig): string[] {
  const a = anns.find((x) => x.name in MAPPING);
  if (!a) return [""];
  const raw = a.args.value ?? a.args.path;
  const list = raw === undefined ? [""] : Array.isArray(raw) ? raw : [raw];
  return list.map((p) => resolvePlaceholders(p, config.props));
}

function paramsOf(m: JavaMethod, op?: SpecOperation): { params: Param[]; requestBody?: string } {
  const params: Param[] = [];
  let requestBody: string | undefined;
  for (const p of m.params) {
    const ann = (n: string) => p.annotations.find((a) => a.name === n);
    const nameFrom = (a?: Annotation) => (a?.args.value ?? a?.args.name ?? p.name) as string;
    const specParam = op?.params.find((x) => x.name === p.name && x.in !== "body");
    if (ann("PathVariable")) params.push({ name: nameFrom(ann("PathVariable")), in: "path", type: p.type, required: true });
    else if (ann("RequestParam")) params.push({ name: nameFrom(ann("RequestParam")), in: "query", type: p.type, required: ann("RequestParam")!.args.required !== "false" });
    else if (ann("RequestHeader")) params.push({ name: nameFrom(ann("RequestHeader")), in: "header", type: p.type });
    else if (ann("RequestBody")) { requestBody = p.type; params.push({ name: p.name, in: "body", type: p.type, required: true }); }
    else if (specParam) params.push({ ...specParam, type: p.type });
    else if (op?.requestBody && !requestBody) { requestBody = p.type; params.push({ name: p.name, in: "body", type: p.type, required: true }); }
    else if (!/^(HttpServletRequest|HttpServletResponse|Principal|Authentication|BindingResult|Model|Pageable|UriComponentsBuilder)$/.test(baseType(p.type))) {
      params.push({ name: p.name, in: "unknown", type: p.type });
    }
  }
  return { params, requestBody };
}

/** ResponseEntity<List<X>> -> List<X>; Mono<X> -> X; Flux<X> -> List<X> */
function unwrap(t: string): string {
  let cur = t.trim();
  for (;;) {
    const b = baseType(cur);
    const args = typeArgs(cur);
    if (["ResponseEntity", "Mono", "Optional", "CompletableFuture", "DeferredResult", "Callable"].includes(b) && args[0]) cur = args[0];
    else if (b === "Flux" && args[0]) return `List<${args[0]}>`;
    else return cur;
  }
}

function joinPath(...parts: string[]): string {
  const p = "/" + parts.filter(Boolean).map((x) => x.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
  return p;
}

const hasAnn = (anns: Annotation[], n: string) => anns.some((a) => a.name === n);
const classId = (c: JavaClass) => `class:${c.fqn}`;
/** Overloads get a "/argc" suffix so tryAcquire(k) and tryAcquire(k, n) are different nodes. */
const methodId = (c: JavaClass, m: string, argc?: number) => {
  const same = c.methods.filter((x) => x.name === m);
  if (same.length <= 1) return `method:${c.fqn}#${m}`;
  const pick = same.find((x) => x.params.length === argc) ?? same[0];
  return `method:${c.fqn}#${m}/${pick.params.length}`;
};

function dtoData(model: Model, specs: Spec[], name: string): Record<string, unknown> {
  const c = model.byName(name)[0];
  if (c) return { fields: Object.fromEntries(c.fields.map((f) => [f.name, f.type])), loc: `${c.file}:${c.line}` };
  // Generated from OpenAPI? Try the exact schema name, then common suffixes (OwnerDto -> Owner).
  for (const s of specs) {
    const key = [name, name.replace(/(Dto|DTO|Model|Resource)$/, "")].find((k) => s.schemas[k]);
    if (key) return { fields: s.schemas[key], generated: true, fromSchema: `${s.file}#${key}` };
  }
  return { unresolved: true };
}

/* ------------------------------------------------------------------ */
/* Interceptors and filters                                            */
/* ------------------------------------------------------------------ */

const FILTER_BASES = new Set(["OncePerRequestFilter", "GenericFilterBean", "Filter", "HttpFilter"]);

function applyInterceptors(model: Model, endpoints: Endpoint[], warnings: string[]) {
  type Rule = { kind: "interceptor" | "filter"; cls: JavaClass; method: string; include: string[]; exclude: string[] };
  const rules: Rule[] = [];

  // registry.addInterceptor(x).addPathPatterns("/api/**").excludePathPatterns(...)
  for (const c of model.all()) {
    const m = c.methods.find((x) => x.name === "addInterceptors");
    if (!m) continue;
    for (const reg of m.bodyText.split(/(?=\baddInterceptor\s*\()/).slice(1)) {
      const chain = reg.split(";")[0];
      const arg = chain.match(/^addInterceptor\s*\(\s*(?:new\s+)?([\w.]+)/)?.[1];
      if (!arg) continue;
      const typeName = c.fields.find((f) => f.name === arg.replace(/^this\./, ""))?.type ?? arg;
      const target = model.byName(typeName)[0];
      if (!target) { warnings.push(`interceptor ${arg} registered in ${c.name} not found in source`); continue; }
      const strs = (fn: string) => [...chain.matchAll(new RegExp(`${fn}\\s*\\(([^)]*)\\)`, "g"))]
        .flatMap((x) => [...x[1].matchAll(/"([^"]*)"/g)].map((y) => y[1]));
      const include = strs("addPathPatterns");
      rules.push({ kind: "interceptor", cls: target, method: "preHandle", include: include.length ? include : ["/**"], exclude: strs("excludePathPatterns") });
    }
  }
  // Servlet filters registered as beans apply to every path.
  for (const c of model.all()) {
    if (c.kind !== "class" || !c.annotations.some((a) => a.name === "Component")) continue;
    if (![...c.extends, ...c.implements].some((t) => FILTER_BASES.has(t))) continue;
    const method = c.methods.some((x) => x.name === "doFilterInternal") ? "doFilterInternal" : "doFilter";
    rules.push({ kind: "filter", cls: c, method, include: ["/**"], exclude: [] });
  }
  if (!rules.length) return;

  for (const e of endpoints) {
    const p = e.appPath ?? e.path;
    for (const r of rules) {
      if (!r.include.some((pat) => antMatch(pat, p)) || r.exclude.some((pat) => antMatch(pat, p))) continue;
      const hasMethod = r.cls.methods.some((x) => x.name === r.method);
      (e.before ??= []).push({
        kind: r.kind, className: r.cls.name, method: r.method,
        methodId: hasMethod ? methodId(r.cls, r.method) : undefined,
        pattern: r.include.find((pat) => antMatch(pat, p))!,
      });
    }
    // filters run before interceptors
    e.before?.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "filter" ? -1 : 1));
  }
}

/** Spring AntPathMatcher subset: ** (any depth), * (within a segment), ? and {var}. */
export function antMatch(pattern: string, path: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (pattern.startsWith("/**", i) && i + 3 === pattern.length) { re += "(?:/.*)?"; break; }
    if (pattern.startsWith("**", i)) { re += ".*"; i++; continue; }
    if (ch === "*") { re += "[^/]*"; continue; }
    if (ch === "?") { re += "[^/]"; continue; }
    if (ch === "{") { const end = pattern.indexOf("}", i); if (end > i) { re += "[^/]+"; i = end; continue; } }
    re += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`).test(path);
}

/* ------------------------------------------------------------------ */
/* Class model with Spring semantics                                   */
/* ------------------------------------------------------------------ */

interface CallTarget { id: string; cls: JavaClass; line?: number; confidence: number; via: string }

/** URLs that are answered without a controller. */
function outside(classes: JavaClass[]): NonNullable<FlowGraph["outside"]> {
  const out = [{ pattern: "(^|/)(actuator|management)/[\\w-]+", reason: "looks like a Spring Boot Actuator URL" }];
  if (classes.some((c) => hasAnn(c.annotations, "EnableWebSecurity") || c.methods.some((m) => m.returnType === "SecurityFilterChain") || c.extends.includes("WebSecurityConfigurerAdapter")))
    out.push({ pattern: "(^|/)(login|logout|signin|signout|token|oauth2?|saml2?)(/|$)", reason: "probably answered by Spring Security, not a controller" });
  return out;
}

class Model {
  private bySimple = new Map<string, JavaClass[]>();
  constructor(private classes: JavaClass[], private config: SpringConfig) {
    for (const c of classes) this.bySimple.set(c.name, [...(this.bySimple.get(c.name) ?? []), c]);
  }

  byName(n: string): JavaClass[] { return this.bySimple.get(baseType(n)) ?? []; }
  all(): JavaClass[] { return this.classes; }

  /**
   * Spring Data / repository methods: which table, read or write, from the method name
   * (save/delete/update… write; find/get/count/exists… read).
   */
  repoOps(c: JavaClass, name: string): { table: string; op: "read" | "write"; via: string }[] {
    if (this.role(c) !== "repository") return [];
    const ent = this.entityOfRepository(c);
    if (!ent) return [];
    const op = /^(save|delete|remove|update|insert|persist|merge|create|flush|deleteAll|saveAll|saveAndFlush)/.test(name) ? "write"
      : /^(find|get|read|query|search|count|exists|load|stream|list|fetch)/.test(name) ? "read" : undefined;
    return op ? [{ table: this.tableOf(ent.cls).name, op, via: "jpa" }] : [];
  }

  /** Tables a method touches through SQL strings or @Query (JPQL entity names mapped to tables). */
  sqlOf(m: JavaMethod): SqlUse[] {
    const texts = [...m.strings];
    const q = m.annotations.find((a) => a.name === "Query")?.args.value;
    if (typeof q === "string") texts.push(q);
    const out = new Map<string, SqlUse["op"]>();
    for (const t of texts) {
      if (!looksLikeSql(t)) continue;
      const uses = sqlTables(t);
      // JPQL ("FROM Owner o join o.pets"): names are entities, dotted names are association paths, not tables.
      const jpql = uses.some((u) => this.entities().some((e) => e.name === u.raw));
      for (const u of uses) {
        if (jpql && u.raw?.includes(".")) continue;
        const ent = this.entities().find((e) => e.name.toLowerCase() === u.table);
        const table = ent ? this.tableOf(ent).name : u.table;
        if (out.get(table) !== "write") out.set(table, u.op);
      }
    }
    return [...out].map(([table, op]) => ({ table, op }));
  }

  controllers(): JavaClass[] {
    return this.classes.filter((c) => c.kind === "class" && (hasAnn(c.annotations, "RestController") || hasAnn(c.annotations, "Controller")));
  }
  entities(): JavaClass[] { return this.classes.filter((c) => hasAnn(c.annotations, "Entity")); }

  profiles(c: JavaClass): string[] {
    const p = c.annotations.find((a) => a.name === "Profile")?.args.value;
    return p ? (Array.isArray(p) ? p : [p]) : [];
  }

  /** Spring Data interface, or extends one transitively. */
  isSpringDataRepo(c: JavaClass, depth = 0): boolean {
    if (c.kind !== "interface" || depth > 5) return false;
    return c.extends.some((e) => SPRING_DATA.has(e) || this.byName(e).some((p) => this.isSpringDataRepo(p, depth + 1)));
  }

  /** MapStruct mappers etc. whose implementation is generated at build time. */
  isGeneratedImpl(c: JavaClass): boolean {
    return c.kind === "interface" && hasAnn(c.annotations, "Mapper");
  }

  role(c: JavaClass): string | undefined {
    const a = new Set(c.annotations.map((x) => x.name));
    if (a.has("RestController") || a.has("Controller")) return "controller";
    if (a.has("Repository") || this.isSpringDataRepo(c) || (c.kind === "interface" && /Repository$/.test(c.name))) return "repository";
    if (a.has("Service")) return "service";
    if (a.has("Mapper")) return "mapper";
    if (a.has("Entity")) return "entity";
    if (a.has("Component") || a.has("Configuration")) return "component";
    if (c.kind === "interface" && /Service$/.test(c.name)) return "service";
    return undefined;
  }

  isBean(c: JavaClass): boolean {
    return c.annotations.some((a) => STEREOTYPES.has(a.name)) || this.isSpringDataRepo(c) || this.role(c) !== undefined && this.role(c) !== "entity";
  }

  /**
   * Classes/interfaces that can stand in for `name` at runtime.
   * Picks by active @Profile, then @Primary; otherwise splits confidence.
   */
  implementationsOf(name: string): { cls: JavaClass; confidence: number; via: string }[] {
    const direct = this.classes.filter((c) => c.implements.includes(name) || (c.kind === "interface" && c.extends.includes(name)));
    if (!direct.length) return [];
    const active = this.config.activeProfiles;
    const matchesProfile = (c: JavaClass) => {
      const ps = this.profiles(c);
      if (!ps.length) return true;
      return ps.some((p) => (p.startsWith("!") ? !active.includes(p.slice(1)) : active.includes(p)));
    };
    let pool = direct;
    let via = "implements";
    if (active.length && direct.some((c) => this.profiles(c).length)) {
      const byProfile = direct.filter(matchesProfile);
      if (byProfile.length) { pool = byProfile; via = `active profile (${active.join(",")})`; }
    }
    if (pool.length > 1) {
      const primary = pool.filter((c) => hasAnn(c.annotations, "Primary"));
      if (primary.length === 1) return [{ cls: primary[0], confidence: 0.9, via: "@Primary" }];
    }
    const conf = pool.length === 1 ? 0.9 : Math.max(0.2, 0.9 / pool.length);
    return pool.map((cls) => ({ cls, confidence: conf, via: pool.length > 1 ? `${via}; ${pool.length} candidates` : via }));
  }

  resolveCall(c: JavaClass, m: JavaMethod, receiver: string, name: string, argc?: number): CallTarget[] {
    let typeName: string | undefined;
    if (receiver === "this") typeName = c.name;
    else if (receiver === "<expr>") return [];
    else typeName = this.fieldType(c, receiver) ?? m.locals[receiver] ?? m.params.find((p) => p.name === receiver)?.type;
    if (!typeName) return [];

    const declared = this.byName(typeName);
    if (!declared.length) return [];
    const decl = declared[0];
    // Beans always; other project classes only when the method does real work (not entities/DTOs/getters).
    if (receiver !== "this" && !this.isBean(decl) && !this.hasBehavior(decl, name, argc)) return [];

    const targets: CallTarget[] = [];
    const declMethod = this.findMethod(decl, name, argc);

    if (decl.kind === "interface") {
      const impls = this.implementationsOf(decl.name);
      if (!impls.length || this.isSpringDataRepo(decl) || this.isGeneratedImpl(decl)) {
        // Spring Data / MapStruct: the interface *is* the thing; impl is generated.
        targets.push({ id: methodId(decl, name, argc), cls: decl, line: declMethod?.line, confidence: 0.9,
          via: this.isSpringDataRepo(decl) ? "Spring Data repository" : this.isGeneratedImpl(decl) ? "MapStruct (generated impl)" : "interface (no impl in source)" });
      }
      for (const impl of impls) {
        // A sub-interface (e.g. SpringDataOwnerRepository extends OwnerRepository) keeps the call on itself.
        const im = this.findMethod(impl.cls, name, argc);
        targets.push({ id: methodId(impl.cls, name, argc), cls: impl.cls, line: im?.line, confidence: impl.confidence, via: `${receiver} → ${impl.via}` });
      }
    } else {
      const owner = this.findMethodOwner(decl, name) ?? decl;
      const om = this.findMethod(owner, name, argc);
      targets.push({ id: methodId(owner, name, argc), cls: owner, line: om?.line, confidence: 0.95, via: receiver === "this" ? "same class" : `field ${receiver}` });
    }
    return targets;
  }

  private fieldType(c: JavaClass, field: string, depth = 0): string | undefined {
    const f = c.fields.find((x) => x.name === field);
    if (f) return f.type;
    if (depth > 4) return undefined;
    for (const s of c.extends) for (const p of this.byName(s)) { const t = this.fieldType(p, field, depth + 1); if (t) return t; }
    return undefined;
  }
  private findMethod(c: JavaClass, name: string, argc?: number): JavaMethod | undefined {
    const same = c.methods.filter((x) => x.name === name);
    return same.find((x) => x.params.length === argc) ?? same[0];
  }

  /** A plain project class whose method has logic worth showing (TokenBucket.tryConsume, PriceCalculator.total…). */
  private hasBehavior(c: JavaClass, name: string, argc?: number): boolean {
    if (c.kind !== "class" || hasAnn(c.annotations, "Entity") || hasAnn(c.annotations, "Embeddable")) return false;
    if (/(Dto|DTO|Request|Response|Entity|Model|Exception)$/.test(c.name)) return false;
    const m = this.findMethod(c, name, argc);
    if (!m) return false;
    const trivial = /^(get|set|is|has|with)[A-Z]/.test(name) && m.invocations.length === 0 && m.bodyText.split(";").length <= 2;
    return !trivial && !["equals", "hashCode", "toString", "compareTo"].includes(name);
  }
  private findMethodOwner(c: JavaClass, name: string, depth = 0): JavaClass | undefined {
    if (this.findMethod(c, name)) return c;
    if (depth > 4) return undefined;
    for (const s of c.extends) for (const p of this.byName(s)) { const o = this.findMethodOwner(p, name, depth + 1); if (o) return o; }
    return undefined;
  }

  entityOfRepository(c: JavaClass): { cls: JavaClass; confidence: number; via: string } | undefined {
    // Spring Data: Repository<Owner, Integer>
    for (const [sup, args] of Object.entries(c.typeArgsOfSupers)) {
      if (SPRING_DATA.has(sup) && args[0]) {
        const e = this.byName(args[0]).find((x) => hasAnn(x.annotations, "Entity"));
        if (e) return { cls: e, confidence: 0.95, via: `${sup}<${args[0]}, …>` };
      }
    }
    // Naming convention: JpaOwnerRepositoryImpl / OwnerRepository -> Owner
    const stem = c.name.replace(/^(Jpa|Jdbc|SpringData)/, "").replace(/(RepositoryImpl|Repository|Dao|DaoImpl)$/, "");
    const e = this.byName(stem).find((x) => hasAnn(x.annotations, "Entity"));
    if (e) return { cls: e, confidence: 0.6, via: "naming convention" };
    // Repository implementing a repository interface -> inherit its entity
    for (const i of [...c.implements, ...c.extends]) for (const p of this.byName(i)) {
      const r = this.entityOfRepository(p);
      if (r) return { ...r, confidence: r.confidence * 0.9 };
    }
    return undefined;
  }

  tableOf(c: JavaClass): { name: string; confidence: number; via: string } {
    const t = c.annotations.find((a) => a.name === "Table")?.args.name as string | undefined;
    if (t) return { name: t, confidence: 0.95, via: "@Table" };
    const e = c.annotations.find((a) => a.name === "Entity")?.args.name as string | undefined;
    return { name: snake(e ?? c.name), confidence: 0.7, via: "default naming strategy" };
  }

  /** Columns incl. @MappedSuperclass parents. field -> column (or relation). */
  columnsOf(c: JavaClass, depth = 0): Record<string, string> {
    const out: Record<string, string> = {};
    if (depth < 5) for (const s of c.extends) for (const p of this.byName(s)) Object.assign(out, this.columnsOf(p, depth + 1));
    for (const f of c.fields) {
      const a = (n: string) => f.annotations.find((x) => x.name === n);
      if (a("Transient")) continue;
      const rel = ["OneToMany", "ManyToOne", "OneToOne", "ManyToMany"].find((r) => a(r));
      if (rel) {
        const target = baseType(typeArgs(f.type)[0] ?? f.type);
        const jc = a("JoinColumn")?.args.name as string | undefined;
        out[f.name] = `${rel} → ${target}${jc ? ` (${jc})` : ""}`;
        continue;
      }
      out[f.name] = (a("Column")?.args.name as string | undefined) ?? snake(f.name);
    }
    return out;
  }
}

function snake(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

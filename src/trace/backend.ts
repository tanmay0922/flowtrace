/**
 * Queries over the indexed graph:
 *  - matchEndpoint: "which route does this URL hit?" (seed of the FE↔BE matcher)
 *  - traceEndpoint: endpoint -> handler -> services -> repositories -> entities -> tables
 */
import type { Endpoint, FlowGraph, GraphEdge, GraphNode, HttpMethod } from "../graph/types.js";

export interface EndpointMatch { endpoint: Endpoint; score: number; reason: string }

/**
 * Match a URL as a frontend would write it ("/api/owners/12", "owners/${id}",
 * "http://host/petclinic/api/owners/:id") to backend endpoints.
 * Tolerates a missing context path / prefix by matching on path suffix.
 */
export function matchEndpoint(g: FlowGraph, url: string, method?: string): EndpointMatch[] {
  const segs = normalizeUrl(url);
  const out: EndpointMatch[] = [];
  for (const e of g.endpoints) {
    if (method && e.method !== method.toUpperCase() && e.method !== "ANY") continue;
    let eSegs = e.path.split("/").filter(Boolean);
    // Next.js catch-all: [...slug] takes one or more segments, [[...slug]] zero or more
    const rest = /^\{\.\.\.\w+(\?)?\}$/.exec(eSegs[eSegs.length - 1] ?? "");
    if (rest) {
      const fixed = eSegs.slice(0, -1);
      if (segs.length < fixed.length + (rest[1] ? 0 : 1)) continue;
      eSegs = [...fixed, ...segs.slice(fixed.length).map(() => "{rest}")];
    }
    if (segs.length > eSegs.length) continue;
    const tail = eSegs.slice(eSegs.length - segs.length);
    let ok = true, exactStatic = 0;
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i], b = tail[i];
      const bVar = /^\{.+\}$/.test(b);
      if (a === "*") { if (!bVar) ok = false; continue; }   // FE variable must hit a BE variable
      if (bVar) continue;                                     // literal value like "12" fills {ownerId}
      if (a !== b) { ok = false; break; }
      exactStatic++;
    }
    if (!ok) continue;
    const full = segs.length === eSegs.length;
    // "openapi.json" is not a suffix match for /x/{id}/{file}: some real word has to agree
    if (!full && !exactStatic) continue;
    const score = Math.min(1, 0.5 + 0.1 * exactStatic + (full ? 0.2 : 0) + (method ? 0.1 : 0)) - (rest ? 0.05 : 0);
    out.push({ endpoint: e, score: +score.toFixed(2), reason: full ? "full path match" : `suffix match (missing prefix /${eSegs.slice(0, eSegs.length - segs.length).join("/")})` });
  }
  // Prefer matches with more literal segments, e.g. /owners/new over /owners/{id}
  return out.sort((a, b) => b.score - a.score || staticCount(b.endpoint) - staticCount(a.endpoint));
}

export function staticCount(e: Endpoint) { return e.path.split("/").filter((s) => s && !s.startsWith("{")).length; }

/** -> list of segments; template variables of any style become "*" */
export function normalizeUrl(url: string): string[] {
  let u = url.trim().replace(/^["'`]|["'`]$/g, "");
  u = u.replace(/^[a-z]+:\/\/[^/]+/i, "");          // drop scheme+host
  u = u.replace(/\$\{[^}]*\}\/?/g, (m) => (m.endsWith("/") ? "*/" : "*")); // ${env.apiUrl}/owners -> leading var
  u = u.split(/[?#]/)[0].split(/(?:\{[^{}]*\})?&/)[0]; // "/x{query}&type=a" is a query string too
  u = u.replace(/^\{[^{}]*(url|api|base|host|server|root|prefix|origin)[^{}]*\}(?=\w)/i, ""); // `${SERVER_API_URL}api/users`
  return u.split("/").filter(Boolean)
    .map((s) => (/^(\{.+\}|:.+|\*)$/.test(s) ? "*" : s))
    // `/users${query}`: a variable glued to the end of the last word is a query string, not a segment
    .map((s, i, arr) => (i === arr.length - 1 ? s.replace(/(\w)(\{[^{}]*\}|\*)$/, "$1") : s))
    // a leading "*" is usually a base-URL variable, not a path param
    .filter((s, i, arr) => !(i === 0 && s === "*" && arr.length > 1));
}

export interface TraceStep {
  depth: number;
  node: GraphNode;
  edge?: GraphEdge;
  role?: string;
}

export interface Trace {
  endpoint: Endpoint;
  steps: TraceStep[];
  entities: { entity: string; table?: string; columns?: Record<string, string>; confidence: number; ops?: string[]; via?: string }[];
  /** Middleware / permissions that run before the handler but have no code in this repo (cors(), IsAuthenticated…). */
  external: string[];
  dtos: { kind: "accepts" | "returns"; node: GraphNode }[];
}

/** Lookup tables for a finished graph, so tracing hundreds of endpoints doesn't rebuild them each time. */
interface GraphLookup { size: number; nodes: Map<string, GraphNode>; out: Map<string, GraphEdge[]>; endpoints: Map<string, Endpoint> }
const lookups = new WeakMap<FlowGraph, GraphLookup>();
function lookup(g: FlowGraph): GraphLookup {
  const size = g.nodes.length + g.edges.length + g.endpoints.length;
  const hit = lookups.get(g);
  if (hit?.size === size) return hit;
  const out = new Map<string, GraphEdge[]>();
  for (const e of g.edges) { const l = out.get(e.from); if (l) l.push(e); else out.set(e.from, [e]); }
  const endpoints = new Map<string, Endpoint>();
  for (const e of g.endpoints) if (!endpoints.has(e.id)) endpoints.set(e.id, e);
  const made = { size, nodes: new Map(g.nodes.map((n) => [n.id, n])), out, endpoints };
  lookups.set(g, made);
  return made;
}

export function traceEndpoint(g: FlowGraph, endpointId: string, maxDepth = 6): Trace {
  const { nodes, out, endpoints } = lookup(g);
  const endpoint = endpoints.get(endpointId);
  if (!endpoint) throw new Error(`Unknown endpoint: ${endpointId}`);
  const steps: TraceStep[] = [];
  const touchedClasses = new Set<string>();
  const start = `endpoint:${endpoint.id}`;
  const handler = (out.get(start) ?? []).find((e) => e.kind === "handled_by");
  const visited = new Set<string>();

  const classOfMethod = (methodId: string) => {
    const fqn = methodId.replace(/^method:/, "").split("#")[0];
    return `class:${fqn}`;
  };

  const visit = (id: string, depth: number, edge?: GraphEdge, roleOverride?: string) => {
    const node = nodes.get(id);
    if (!node || visited.has(id) || depth > maxDepth) return;
    visited.add(id);
    const cls = nodes.get(classOfMethod(id));
    touchedClasses.add(classOfMethod(id));
    steps.push({ depth, node, edge, role: roleOverride ?? (cls?.data?.role as string | undefined) ?? undefined });
    for (const e of out.get(id) ?? []) if (e.kind === "calls") visit(e.to, depth + 1, e);
  };
  for (const b of endpoint.before ?? []) {
    if (b.methodId) visit(b.methodId, 0, { from: start, to: b.methodId, kind: "calls", confidence: 0.9, via: `${b.kind} on ${b.pattern}` }, b.kind);
  }
  if (handler) visit(handler.to, 0, handler);

  // repositories touched -> entities -> tables
  const entities: Trace["entities"] = [];
  const seenEnt = new Set<string>();
  for (const c of touchedClasses) {
    for (const e of out.get(c) ?? []) {
      if (e.kind !== "persists" || seenEnt.has(e.to)) continue;
      seenEnt.add(e.to);
      const ent = nodes.get(e.to);
      const tEdge = (out.get(e.to) ?? []).find((x) => x.kind === "maps_to");
      const table = tEdge ? nodes.get(tEdge.to) : undefined;
      entities.push({ entity: ent?.name ?? e.to, table: table?.name, columns: table?.data?.columns as Record<string, string> | undefined, confidence: e.confidence });
    }
  }

  // tables reached through SQL strings / @Query in visited methods
  for (const st of steps) {
    for (const u of (st.node.data?.sql as { table: string; op: string; via?: string }[] | undefined) ?? []) {
      const existing = entities.find((e) => e.table === u.table);
      if (existing) { existing.ops = [...new Set([...(existing.ops ?? []), u.op])]; continue; }
      const tableNode = nodes.get(`table:${u.table}`);
      entities.push({ entity: "(SQL)", table: u.table, confidence: 0.85, ops: [u.op], via: u.via ?? "sql",
        columns: tableNode?.data?.columns as Record<string, string> | undefined });
    }
  }

  const dtos = (out.get(start) ?? []).filter((e) => e.kind === "accepts" || e.kind === "returns")
    .map((e) => ({ kind: e.kind as "accepts" | "returns", node: nodes.get(e.to)! })).filter((d) => d.node);

  const external = (endpoint.before ?? []).filter((b) => !b.methodId)
    .map((b) => (b.kind === "permission" ? `${b.method} (DRF permission)` : b.className === "external" ? b.method : `${b.className}: ${b.method}`));
  return { endpoint, steps, entities, dtos, external };
}

/* ---------------- rendering ---------------- */

export function renderTraceText(t: Trace): string {
  const e = t.endpoint;
  const lines: string[] = [];
  lines.push(`${e.method} ${e.path}   [${e.source}, confidence ${e.confidence}]`);
  if (e.security) lines.push(`  security: ${e.security}`);
  if (t.external.length) lines.push(`  before:   ${t.external.join(", ")}`);
  const p = e.params.filter((x) => x.in !== "body").map((x) => `${x.name} (${x.in}${x.required ? "" : ", optional"})`);
  if (p.length) lines.push(`  params:   ${p.join(", ")}`);
  for (const d of t.dtos) lines.push(`  ${d.kind === "accepts" ? "body:    " : "returns: "} ${d.node.name}${fieldsHint(d.node)}`);
  lines.push("");
  for (const s of t.steps) {
    const indent = "  ".repeat(s.depth + 1);
    const conf = s.edge && s.edge.confidence < 0.8 ? `  (? ${s.edge.confidence}, ${s.edge.via})` : "";
    const role = s.role ? `[${s.role}] ` : "";
    const loc = s.node.loc ? `  ${s.node.loc.file}:${s.node.loc.line}` : "";
    lines.push(`${indent}→ ${role}${s.node.name}${conf}${loc}`);
  }
  if (t.entities.length) {
    lines.push("");
    lines.push("  data touched:");
    for (const en of t.entities) {
      const ops = en.ops ? `  [${en.ops.join(", ")}]` : "";
      const how = { sql: "raw SQL", mongoose: "Mongoose", sequelize: "Sequelize", prisma: "Prisma", django: "Django ORM", library: "via library", jpa: "JPA" }[en.via ?? "sql"] ?? en.via;
      const label = en.entity === "(SQL)" ? `table ${en.table} (${how})` : `${en.entity} → table ${en.table ?? "?"}`;
      lines.push(`    ${label}${ops}${en.confidence < 0.8 ? `  (? ${en.confidence})` : ""}`);
      if (en.columns) lines.push(`      ${Object.entries(en.columns).map(([f, c]) => (f === c ? f : `${f}:${c}`)).join(", ")}`);
    }
  }
  return lines.join("\n");
}

function fieldsHint(n: { data?: Record<string, unknown> }): string {
  const f = n.data?.fields as Record<string, string> | undefined;
  if (!f) return n.data?.unresolved ? "  (definition not found)" : "";
  const keys = Object.keys(f);
  return `  { ${keys.slice(0, 8).join(", ")}${keys.length > 8 ? ", …" : ""} }${n.data?.generated ? "  (generated from OpenAPI)" : ""}`;
}


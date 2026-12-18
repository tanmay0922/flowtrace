/**
 * Frontend ↔ backend: link every frontend API call to a backend endpoint,
 * and trace a full round trip starting from a component.
 */
import type { FlowGraph, Endpoint } from "../graph/types.js";
import type { ApiCall, FrontendIndex, Unit } from "../indexers/frontend.js";
import { matchEndpoint, normalizeUrl, traceEndpoint, type Trace } from "./backend.js";

export interface CallLink {
  call: ApiCall;
  endpoint?: Endpoint;
  score: number;
  status: "matched" | "ambiguous" | "unmatched";
  note?: string;
  alternatives?: string[];
}

export const MIN_SCORE = 0.6;

export function linkCalls(fe: FrontendIndex, be: FlowGraph): CallLink[] {
  return fe.apiCalls.map((call) => {
    const ms = matchEndpoint(be, call.url, call.method === "UNKNOWN" ? undefined : call.method).filter((m) => m.score >= MIN_SCORE);
    if (!ms.length) {
      const anyMethod = call.method !== "UNKNOWN" ? matchEndpoint(be, call.url).filter((m) => m.score >= MIN_SCORE) : [];
      const note = anyMethod.length
        ? `path exists but not for ${call.method} (backend has ${[...new Set(anyMethod.map((m) => m.endpoint.method))].join(", ")})`
        : call.unresolved.length ? `base URL not resolved (${call.unresolved.join(", ")})` : "no backend route with this path";
      return { call, score: 0, status: "unmatched", note: explainMiss(call, be) ?? note };
    }
    const [best, ...rest] = ms;
    const ties = rest.filter((r) => r.score === best.score && r.endpoint.path !== best.endpoint.path);
    return {
      call, endpoint: best.endpoint, score: best.score,
      status: ties.length ? "ambiguous" : "matched",
      note: best.reason === "full path match" ? undefined : best.reason,
      alternatives: ties.length ? ties.map((t) => t.endpoint.id) : undefined,
    };
  });
}

/** Backend endpoints no call in this frontend reaches (library routes like allauth's are left out). */
export function unusedEndpoints(links: CallLink[], be: FlowGraph): Endpoint[] {
  const used = new Set(links.filter((l) => l.endpoint).map((l) => l.endpoint!.id));
  return be.endpoints.filter((e) => !used.has(e.id) && e.method !== "ANY" && e.source !== "library");
}

/**
 * Why didn't this call match? Two useful answers:
 *  1. it matches a route that exists in code but isn't wired up (router never mounted / urls.py never included);
 *  2. it's one renamed segment away from a real route ("jobs" vs "job-listings").
 */
export function explainMiss(call: ApiCall, be: FlowGraph): string | undefined {
  const segs = normalizeUrl(call.url);
  const sameSegs = (routePath: string, allowOneRename: boolean): string | undefined => {
    const r = routePath.split("/").filter(Boolean).map((x) => (/^\{.+\}$/.test(x) ? "*" : x));
    if (r.length > segs.length || !r.length) return;
    const tail = segs.slice(segs.length - r.length);
    let renamed: string | undefined;
    let anchored = 0; // other segments that agree (a variable or an identical literal)
    for (let i = 0; i < r.length; i++) {
      if (r[i] === "*" || tail[i] === "*") { if (r[i] !== tail[i]) return; anchored++; continue; }
      if (r[i] === tail[i]) { anchored++; continue; }
      if (!allowOneRename || renamed || !similar(r[i], tail[i])) return;
      renamed = `"${tail[i]}" vs "${r[i]}"`;
    }
    // a rename suggestion needs something else to agree, or it's just a guess
    if (renamed && anchored === 0) return;
    return renamed ?? "exact";
  };
  const method = call.method === "UNKNOWN" ? undefined : call.method;
  for (const u of be.unreachable ?? []) {
    if (method && u.method !== method && u.method !== "ANY") continue;
    if (sameSegs(u.path, false) === "exact") return `a matching route ${u.method} …${u.path} exists in ${u.where}, but ${u.reason} — so it's never served`;
  }
  const candidates = [...be.endpoints.map((e) => ({ m: e.method, p: e.path, where: "" })), ...(be.unreachable ?? []).map((u) => ({ m: u.method, p: u.path, where: ` in ${u.where} (${u.reason})` }))];
  for (const c of candidates) {
    if (method && c.m !== method && c.m !== "ANY") continue;
    const r = sameSegs(c.p, true);
    if (r && r !== "exact") return `no route with this path; closest is ${c.m} ${c.p}${c.where} — ${r}`;
  }
  return;
}

/** "jobs" ~ "job-listings", "user" ~ "users": share a 3+ char stem. */
function similar(a: string, b: string): boolean {
  const stem = (x: string) => x.toLowerCase().replace(/[-_]/g, "").replace(/s$/, "");
  const [x, y] = [stem(a), stem(b)];
  if (x.length < 3 || y.length < 3) return false;
  return x.startsWith(y.slice(0, 3)) && (x.includes(y) || y.includes(x) || x.slice(0, 3) === y.slice(0, 3));
}

/* ------------------------------------------------------------------ */

export interface FlowNode {
  unit: Unit;
  depth: number;
  calls: { link: CallLink; trace?: Trace }[];
}

export interface Flow {
  start: string;
  nodes: FlowNode[];
}

/** Find the units a user means by "OwnerDetailComponent", "OrderPage", a file path, or "file:line". */
export function findUnits(fe: FrontendIndex, query: string): Unit[] {
  const q = query.trim();
  const exact = fe.units.filter((u) => u.name === q || u.owner === q);
  if (exact.length) return exact;
  const [file, line] = q.split(":");
  const byFile = fe.units.filter((u) => u.loc.file === file || u.loc.file.endsWith("/" + file) || u.loc.file.endsWith(file));
  if (byFile.length && line) {
    // the unit whose start is the closest at or before the line
    const n = +line;
    const best = byFile.filter((u) => u.loc.line <= n).sort((a, b) => b.loc.line - a.loc.line)[0];
    return best ? [best] : byFile;
  }
  if (byFile.length) return byFile;
  const lower = q.toLowerCase();
  return fe.units.filter((u) => u.name.toLowerCase().includes(lower));
}

export function traceFlow(fe: FrontendIndex, be: FlowGraph, query: string, maxDepth = 6): Flow {
  const starts = findUnits(fe, query);
  if (!starts.length) throw new Error(`No component/function matches "${query}". Try a class name, function name or file path.`);
  const units = new Map(fe.units.map((u) => [u.id, u]));
  const linkById = new Map(linkCalls(fe, be).map((l) => [l.call.id, l]));
  const traceCache = new Map<string, Trace>();

  const nodes: FlowNode[] = [];
  const seen = new Set<string>();
  const visit = (u: Unit, depth: number) => {
    if (seen.has(u.id) || depth > maxDepth) return;
    seen.add(u.id);
    const calls = u.apiCalls.map((id) => {
      const link = linkById.get(id)!;
      let trace: Trace | undefined;
      if (link.endpoint) {
        trace = traceCache.get(link.endpoint.id) ?? traceEndpoint(be, link.endpoint.id);
        traceCache.set(link.endpoint.id, trace);
      }
      return { link, trace };
    });
    nodes.push({ unit: u, depth, calls });
    for (const c of u.calls) { const next = units.get(c); if (next) visit(next, depth + 1); }
  };
  for (const s of starts) visit(s, 0);

  // Drop branches that never reach an API call (navigation helpers etc.), keep the roots.
  const reaches = new Map<string, boolean>();
  const reachesApi = (u: Unit, stack = new Set<string>()): boolean => {
    if (reaches.has(u.id)) return reaches.get(u.id)!;
    if (stack.has(u.id)) return false;
    stack.add(u.id);
    const r = u.apiCalls.length > 0 || u.calls.some((c) => { const n = units.get(c); return n ? reachesApi(n, stack) : false; });
    reaches.set(u.id, r);
    return r;
  };
  return { start: query, nodes: nodes.filter((n) => n.depth === 0 ? reachesApi(n.unit) || starts.length === 1 : reachesApi(n.unit)) };
}

/* ---------------- rendering ---------------- */

const short = (f: string) => f.split("/").slice(-2).join("/");

export function renderFlowText(flow: Flow, opts: { backend?: boolean } = {}): string {
  const out: string[] = [];
  const showBackend = opts.backend ?? true;
  for (const n of flow.nodes) {
    const pad = "  ".repeat(n.depth);
    out.push(`${pad}${n.unit.name}  [${n.unit.kind}]  ${short(n.unit.loc.file)}:${n.unit.loc.line}`);
    for (const { link, trace } of n.calls) {
      const c = link.call;
      out.push(`${pad}  ⇢ ${c.method} ${c.url}  (${c.client}, ${short(c.loc.file)}:${c.loc.line}${c.responseType ? `, expects ${c.responseType}` : ""})`);
      if (!link.endpoint) { out.push(`${pad}    ✗ no backend match — ${link.note}`); continue; }
      const flag = link.status === "ambiguous" ? `  ⚠ ambiguous, also: ${link.alternatives!.join(" | ")}` : link.note ? `  (${link.note})` : "";
      out.push(`${pad}    ⇒ ${link.endpoint.id}  match ${link.score.toFixed(2)}${flag}`);
      if (!showBackend || !trace) continue;
      if (trace.external.length) out.push(`${pad}      before: ${trace.external.join(", ")}`);
      for (const s of trace.steps) {
        const q = s.edge && s.edge.confidence < 0.8 ? " (?)" : "";
        out.push(`${pad}      ${"  ".repeat(s.depth)}→ ${s.role ? `[${s.role}] ` : ""}${s.node.name}${q}`);
      }
      const ret = trace.dtos.find((d) => d.kind === "returns");
      if (trace.entities.length) out.push(`${pad}      tables: ${trace.entities.map((e) => `${e.table}${e.ops ? ` (${e.ops.join("/")})` : ""}`).filter(Boolean).join(", ")}`);
      if (ret) out.push(`${pad}      returns: ${ret.node.name}${dtoFields(ret.node.data)}`);
    }
  }
  return out.join("\n");
}

function dtoFields(d?: Record<string, unknown>): string {
  const f = d?.fields as Record<string, string> | undefined;
  if (!f) return "";
  const k = Object.keys(f);
  return ` { ${k.slice(0, 8).join(", ")}${k.length > 8 ? ", …" : ""} }`;
}

export function renderFlowMermaid(flow: Flow): string {
  const alias = new Map<string, string>();
  const p = (name: string) => { if (!alias.has(name)) alias.set(name, `P${alias.size}`); return alias.get(name)!; };
  const body: string[] = [];
  const unitLabel = (u: Unit) => u.owner ?? u.name;
  const parentOf = (i: number) => flow.nodes.slice(0, i).reverse().find((x) => x.depth === flow.nodes[i].depth - 1);

  flow.nodes.forEach((n, i) => {
    const parent = parentOf(i);
    if (parent && unitLabel(parent.unit) !== unitLabel(n.unit)) {
      body.push(`  ${p(unitLabel(parent.unit))}->>${p(unitLabel(n.unit))}: ${n.unit.name.split(".").pop()}()`);
    }
    for (const { link, trace } of n.calls) {
      const from = p(unitLabel(n.unit));
      if (!link.endpoint || !trace) { body.push(`  Note over ${from}: ✗ ${link.call.method} ${link.call.url} has no backend match`); continue; }
      const ctrl = (trace.steps[0]?.node.data?.className as string) ?? "Backend";
      body.push(`  ${from}->>${p(ctrl)}: ${link.endpoint.method} ${link.endpoint.path}`);
      for (let j = 1; j < trace.steps.length; j++) {
        const s = trace.steps[j];
        const par = trace.steps.slice(0, j).reverse().find((x) => x.depth === s.depth - 1);
        const a = (par?.node.data?.className as string) ?? ctrl;
        const b = (s.node.data?.className as string) ?? s.node.name.split(".")[0];
        body.push(`  ${p(a)}->>${p(b)}: ${s.node.name.split(".").pop()}()`);
      }
      const tables = trace.entities.map((e) => e.table).filter(Boolean);
      if (tables.length) body.push(`  Note over ${p(ctrl)}: tables: ${tables.join(", ")}`);
      const ret = trace.dtos.find((d) => d.kind === "returns");
      body.push(`  ${p(ctrl)}-->>${from}: ${ret?.node.name ?? "response"}`);
    }
  });
  const head = ["sequenceDiagram", "  autonumber", ...[...alias].map(([n, a]) => `  participant ${a} as ${n}`)];
  return [...head, ...body].join("\n");
}

export function renderLinks(all: CallLink[], unused: Endpoint[], opts: { onlyProblems?: boolean } = {}): string {
  const out: string[] = [];
  const ok = all.filter((l) => l.status === "matched").length;
  out.push(`${all.length} frontend calls: ${ok} matched, ${all.filter((l) => l.status === "ambiguous").length} ambiguous, ${all.filter((l) => l.status === "unmatched").length} unmatched\n`);
  const links = opts.onlyProblems ? all.filter((l) => l.status !== "matched") : all;
  if (opts.onlyProblems && !links.length) out.push("No problems: every call reaches a backend route.");
  for (const l of links) {
    const mark = l.status === "matched" ? "✓" : l.status === "ambiguous" ? "⚠" : "✗";
    const target = l.endpoint ? `${l.endpoint.id} → ${l.endpoint.handler?.className}.${l.endpoint.handler?.method}` : l.note;
    out.push(`${mark} ${l.call.method.padEnd(6)} ${l.call.url}\n    ${short(l.call.loc.file)}:${l.call.loc.line}  ⇒ ${target}`);
  }
  if (unused.length) {
    out.push(`\nBackend endpoints this frontend never calls (${unused.length}):`);
    for (const e of unused) out.push(`  ${e.id}`);
  }
  return out.join("\n");
}

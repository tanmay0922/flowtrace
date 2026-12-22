/**
 * Mermaid builders shared by the CLI (--mermaid), the MCP server and `flowtrace diagram`.
 *
 *  - sequence diagram for one endpoint (middleware pipeline → handler → services → Database)
 *  - sequence diagram for one screen (component → services/hooks → HTTP → backend → Database)
 *  - flowchart "app map": screens → endpoints → tables, with drift and unreachable routes in red
 */
import path from "node:path";
import type { FlowGraph } from "../graph/types.js";
import type { FrontendIndex } from "../indexers/frontend.js";
import type { Trace } from "../trace/backend.js";
import { traceEndpoint } from "../trace/backend.js";
import type { Flow, CallLink } from "../trace/flow.js";
import { linkCalls, traceFlow, unusedEndpoints } from "../trace/flow.js";

/** Escape text for Mermaid labels/messages (# and ; are syntax; quotes break node labels). */
export function mtext(s: string): string {
  const ent: Record<string, string> = { "#": "#35;", ";": "#59;", '"': "#quot;", "\n": " " };
  return s.replace(/[#;"\n]/g, (c) => ent[c]); // one pass, so "#35;" isn't re-escaped
}

class Seq {
  private alias = new Map<string, string>();
  readonly body: string[] = [];
  /** Participants listed first, in this order (left side of the diagram). */
  constructor(first: string[] = []) { for (const f of first) this.p(f); }
  p(name: string): string {
    if (!this.alias.has(name)) this.alias.set(name, `P${this.alias.size}`);
    return this.alias.get(name)!;
  }
  msg(from: string, to: string, text: string, reply = false) { this.body.push(`  ${this.p(from)}${reply ? "-->>" : "->>"}${this.p(to)}: ${mtext(text)}`); }
  note(over: string, text: string) { this.body.push(`  Note over ${this.p(over)}: ${mtext(text)}`); }
  render(): string {
    const head = ["sequenceDiagram", "  autonumber"];
    // Database always on the far right
    const order = [...this.alias].sort((x, y) => Number(x[0] === DB) - Number(y[0] === DB));
    for (const [name, a] of order) head.push(`  participant ${a} as ${mtext(name)}`);
    return [...head, ...this.body].join("\n");
  }
}

const DB = "Database";
const cls = (s: Trace["steps"][number]) => (s.node.data?.className as string | undefined) ?? s.node.name.split(".")[0];
const meth = (s: Trace["steps"][number]) => s.node.name.split(".").pop()!;

/**
 * Draw one backend trace into a sequence, starting from `caller`.
 * Depth-0 steps run one after another (middleware / interceptors, then the handler);
 * deeper steps are calls made by their parent. Table access is drawn as arrows to "Database".
 */
function drawTrace(seq: Seq, caller: string, t: Trace) {
  const e = t.endpoint;
  const top = t.steps.filter((s) => s.depth === 0);
  if (!top.length) {
    seq.msg(caller, "Backend", `${e.method} ${e.path}`);
    seq.note("Backend", "handler not found in source");
    seq.msg("Backend", caller, "response", true);
    return;
  }
  let prev = caller;
  const tablesDrawn = new Set<string>();
  t.steps.forEach((s, i) => {
    if (s.depth === 0) {
      const first = prev === caller;
      seq.msg(prev, cls(s), first ? `${e.method} ${e.path}` : `next() → ${meth(s)}()`);
      if (first && t.external.length) seq.note(cls(s), `before: ${t.external.join(", ")}`);
      prev = cls(s);
    } else {
      const parent = t.steps.slice(0, i).reverse().find((x) => x.depth === s.depth - 1);
      const from = parent ? cls(parent) : prev;
      seq.msg(from, cls(s), `${meth(s)}()${s.edge && s.edge.confidence < 0.8 ? " (?)" : ""}`);
    }
    if (s.depth === 0 && s.role && /middleware|interceptor|filter/.test(s.role)) return; // data comes after the guards
    for (const u of (s.node.data?.sql as { table: string; op: string }[] | undefined) ?? []) {
      seq.msg(cls(s), DB, `${u.op} ${u.table}`);
      tablesDrawn.add(u.table);
    }
  });
  const handler = cls(top[top.length - 1]);
  for (const en of t.entities) {
    if (!en.table || tablesDrawn.has(en.table)) continue;
    seq.msg(handler, DB, `${en.ops?.join("/") ?? "read/write"} ${en.table}`);
  }
  const ret = t.dtos.find((d) => d.kind === "returns");
  seq.msg(handler, caller, ret?.node.name ?? "response", true);
}

export function endpointSequence(t: Trace): string {
  const seq = new Seq(["Client"]);
  drawTrace(seq, "Client", t);
  return seq.render();
}

export function flowSequence(flow: Flow): string {
  const label = (u: Flow["nodes"][number]["unit"]) => u.owner ?? u.name;
  const seq = new Seq(flow.nodes[0] ? [label(flow.nodes[0].unit)] : []);
  flow.nodes.forEach((n, i) => {
    const parent = flow.nodes.slice(0, i).reverse().find((x) => x.depth === n.depth - 1);
    if (parent && label(parent.unit) !== label(n.unit)) seq.msg(label(parent.unit), label(n.unit), `${n.unit.name.split(".").pop()}()`);
    for (const { link, trace } of n.calls) {
      const from = label(n.unit);
      if (!link.endpoint || !trace) {
        seq.note(from, `✗ ${link.call.method} ${link.call.url} has no backend match: ${link.note ?? ""}`);
        continue;
      }
      drawTrace(seq, from, trace);
    }
  });
  if (!seq.body.length) seq.note(flow.start, "no HTTP calls reachable from here");
  return seq.render();
}

/* ------------------------------------------------------------------ */
/* App map                                                             */
/* ------------------------------------------------------------------ */

export interface ScreenDiagram { name: string; kind: string; file: string; line: number; calls: number; problems: number; mermaid: string }
export interface EndpointDiagram { id: string; handler: string; file?: string; line?: number; tables: string[]; calledBy: string[]; mermaid: string; unused: boolean; source: string }
export interface Problem { kind: "drift" | "wiring"; title: string; detail: string; where?: string }

export interface Loc { file: string; line: number }

export interface DiagramModel {
  name: string;
  /**
   * Only with { withLocations: true } (the VS Code extension): absolute source locations for
   * app-map node ids ("n12") and sequence participants ("p:OwnerService"), so clicks open the code.
   */
  locs?: Record<string, Loc>;
  generatedAt: string;
  backend?: { framework: string; endpoints: number; libraryEndpoints: number; tables: number };
  frontend?: { framework: string; calls: number; matched: number; components: number };
  map: string;
  screens: ScreenDiagram[];
  endpoints: EndpointDiagram[];
  problems: Problem[];
}

/** Build every diagram for a project. Either side may be missing (backend-only or frontend-only repos). */
export function buildDiagramModel(name: string, fe: FrontendIndex | undefined, be: FlowGraph | undefined, opts: { withLocations?: boolean } = {}): DiagramModel {
  const problems: Problem[] = [];
  const links: CallLink[] = fe && be ? linkCalls(fe, be) : [];
  const traces = new Map<string, Trace>();
  const traceOf = (id: string) => { if (!traces.has(id)) traces.set(id, traceEndpoint(be!, id)); return traces.get(id)!; };

  // screens: one per component (Angular class or React component), in file order
  const screens: ScreenDiagram[] = [];
  const screenCalls = new Map<string, CallLink[]>(); // screen -> links it reaches
  if (fe && be) {
    const seen = new Set<string>();
    for (const u of fe.units.filter((x) => x.kind === "component").sort((a, b) => a.loc.file.localeCompare(b.loc.file) || a.loc.line - b.loc.line)) {
      const key = u.owner ?? u.name;
      if (seen.has(key)) continue;
      seen.add(key);
      let flow: Flow;
      try { flow = traceFlow(fe, be, key); } catch { continue; }
      const reached = flow.nodes.flatMap((n) => n.calls.map((c) => c.link));
      if (!reached.length) continue;
      screenCalls.set(key, reached);
      screens.push({
        name: key, kind: u.kind, file: u.loc.file, line: u.loc.line, calls: reached.length,
        problems: reached.filter((l) => l.status !== "matched").length, mermaid: flowSequence(flow),
      });
    }
  }

  // endpoints
  const calledBy = new Map<string, Set<string>>();
  for (const [screen, ls] of screenCalls) for (const l of ls) if (l.endpoint) {
    if (!calledBy.has(l.endpoint.id)) calledBy.set(l.endpoint.id, new Set());
    calledBy.get(l.endpoint.id)!.add(screen);
  }
  const unused = new Set(be && fe ? unusedEndpoints(links, be).map((e) => e.id) : []);
  const endpoints: EndpointDiagram[] = (be?.endpoints ?? []).filter((e) => e.source !== "library" || calledBy.has(e.id)).map((e) => {
    const t = traceOf(e.id);
    return {
      id: e.id, handler: e.handler ? `${e.handler.className}.${e.handler.method}` : "?",
      file: e.handler?.loc.file, line: e.handler?.loc.line, source: e.source,
      tables: t.entities.map((x) => `${x.table}${x.ops ? ` (${x.ops.join("/")})` : ""}`).filter(Boolean),
      calledBy: [...(calledBy.get(e.id) ?? [])], mermaid: endpointSequence(t), unused: unused.has(e.id),
    };
  });

  // problems
  for (const l of links.filter((x) => x.status !== "matched")) {
    problems.push({ kind: "drift", title: `${l.call.method} ${l.call.url}`, detail: l.note ?? `ambiguous: ${l.alternatives?.join(" | ")}`, where: `${l.call.loc.file}:${l.call.loc.line}` });
  }
  for (const w of be?.warnings ?? []) {
    if (/never mounted|never include|doesn't exist|not found in source|handler not resolved|duplicate route/.test(w)) problems.push({ kind: "wiring", title: w.split(/ — |: /)[0], detail: w });
  }

  const map = appMap(be, screenCalls, endpoints);
  let locs: Record<string, Loc> | undefined;
  if (opts.withLocations) {
    locs = {};
    const abs = (root: string | undefined, f: string | undefined, line?: number): Loc | undefined =>
      root && f && !f.startsWith("(") ? { file: path.resolve(root, f), line: Math.max(1, line ?? 1) } : undefined;
    const put = (key: string, l: Loc | undefined) => { if (l && !locs![key]) locs![key] = l; };
    for (const [key, nid] of map.ids) {
      const [kind, rest] = [key.slice(0, 1), key.slice(2)];
      if (kind === "s") { const sc = screens.find((x) => x.name === rest); put(nid, abs(fe?.root, sc?.file, sc?.line)); }
      if (kind === "e") { const e = endpoints.find((x) => x.id === rest); put(nid, abs(be?.root, e?.file, e?.line)); }
      if (kind === "t") { const t = be?.nodes.find((n) => n.kind === "table" && n.name === rest); put(nid, abs(be?.root, t?.loc?.file, t?.loc?.line)); }
      if (kind === "m") { const l = links.find((x) => !x.endpoint && `${x.call.method} ${x.call.url}` === rest); put(nid, abs(fe?.root, l?.call.loc.file, l?.call.loc.line)); }
      if (kind === "u") put(nid, abs(be?.root, rest, 1));
    }
    // sequence participants: class / module / view names, and frontend units
    for (const n of be?.nodes ?? []) if (n.kind === "class" || n.kind === "entity") put(`p:${n.name}`, abs(be!.root, n.loc?.file, n.loc?.line));
    for (const n of be?.nodes ?? []) if (n.kind === "method" && n.data?.className) put(`p:${n.data.className}`, abs(be!.root, n.loc?.file, n.loc?.line));
    for (const u of fe?.units ?? []) put(`p:${u.owner ?? u.name}`, abs(fe!.root, u.loc.file, u.loc.line));
    for (const s of screens) put(`screen:${s.name}`, abs(fe?.root, s.file, s.line));
    for (const e of endpoints) put(`endpoint:${e.id}`, abs(be?.root, e.file, e.line));
  }

  return {
    name, generatedAt: new Date().toISOString(), locs,
    backend: be ? {
      framework: be.framework ?? "backend",
      endpoints: be.endpoints.filter((e) => e.source !== "library").length,
      libraryEndpoints: be.endpoints.filter((e) => e.source === "library").length,
      tables: be.nodes.filter((n) => n.kind === "table").length,
    } : undefined,
    frontend: fe ? { framework: fe.framework.join(", ") || "js/ts", calls: fe.apiCalls.length, matched: links.filter((l) => l.status === "matched").length, components: screens.length } : undefined,
    map: map.src,
    screens, endpoints, problems,
  };
}

/** Flowchart: screens → endpoints → tables. Unmatched calls and unreachable routes in red. */
function appMap(be: FlowGraph | undefined, screenCalls: Map<string, CallLink[]>, endpoints: EndpointDiagram[]): { src: string; ids: Map<string, string> } {
  const ids = new Map<string, string>();
  const id = (key: string) => { if (!ids.has(key)) ids.set(key, `n${ids.size}`); return ids.get(key)!; };
  const L: string[] = ["flowchart LR"];
  const edges: string[] = [];
  const hasFe = screenCalls.size > 0;

  if (hasFe) {
    L.push(`  subgraph FE["Frontend screens"]`, "    direction TB");
    for (const s of screenCalls.keys()) L.push(`    ${id("s:" + s)}["${mtext(s)}"]:::screen`);
    L.push("  end");
  }

  const shown = endpoints.filter((e) => hasFe ? e.calledBy.length || e.unused : true);
  L.push(`  subgraph API["${mtext(be?.framework ?? "Backend")} endpoints"]`, "    direction TB");
  for (const e of shown) {
    L.push(`    ${id("e:" + e.id)}["<b>${mtext(e.id)}</b><br/><small>${mtext(e.handler)}</small>"]:::${e.unused ? "unused" : "endpoint"}`);
  }
  // unmatched calls become red "missing" nodes next to the endpoints
  const missing = new Map<string, string>();
  for (const [screen, ls] of screenCalls) for (const l of ls) if (!l.endpoint) {
    const key = `m:${l.call.method} ${l.call.url}`;
    if (!missing.has(key)) {
      missing.set(key, id(key));
      L.push(`    ${id(key)}["✗ ${mtext(l.call.method)} ${mtext(l.call.url.replace(/^https?:\/\/[^/]+/, ""))}<br/><small>no backend route</small>"]:::bad`);
    }
    edges.push(`  ${id("s:" + screen)} -.-x ${id(key)}`);
  }
  // unreachable routes grouped per file
  const unreach = new Map<string, { n: number; reason: string; sample: string[] }>();
  for (const u of be?.unreachable ?? []) {
    const g = unreach.get(u.where) ?? { n: 0, reason: u.reason, sample: [] };
    g.n++; if (g.sample.length < 3) g.sample.push(`${u.method} ${u.path}`);
    unreach.set(u.where, g);
  }
  for (const [where, g] of unreach) {
    L.push(`    ${id("u:" + where)}["⚠ ${mtext(where)}<br/><small>${g.n} route(s) unreachable: ${mtext(g.reason)}</small>"]:::bad`);
  }
  L.push("  end");

  const tables = new Set<string>();
  for (const e of shown) for (const t of e.tables) tables.add(t.replace(/ \(.*\)$/, ""));
  if (tables.size) {
    L.push(`  subgraph DB["Tables"]`, "    direction TB");
    for (const t of tables) L.push(`    ${id("t:" + t)}[("${mtext(t)}")]:::table`);
    L.push("  end");
  }

  for (const [screen, ls] of screenCalls) {
    const seen = new Set<string>();
    for (const l of ls) if (l.endpoint && !seen.has(l.endpoint.id)) {
      seen.add(l.endpoint.id);
      edges.push(`  ${id("s:" + screen)} --> ${id("e:" + l.endpoint.id)}`);
    }
  }
  for (const e of shown) for (const t of e.tables) {
    const m = t.match(/^(.*?) \((.*)\)$/);
    const name = m ? m[1] : t;
    const ops = m ? m[2] : "";
    edges.push(`  ${id("e:" + e.id)} ${ops.includes("write") ? "==>" : "-.->"} ${id("t:" + name)}`);
  }

  L.push(...edges);
  L.push(
    "  classDef screen fill:#ddf4ff,stroke:#0969da,color:#0a3069",
    "  classDef endpoint fill:#dafbe1,stroke:#1a7f37,color:#0f3d1d",
    "  classDef unused fill:#f6f8fa,stroke:#8c959f,color:#57606a,stroke-dasharray:4 3",
    "  classDef table fill:#fff8c5,stroke:#9a6700,color:#4d2d00",
    "  classDef bad fill:#ffebe9,stroke:#cf222e,color:#82071e,stroke-width:2px",
    ...["FE", "API", "DB"].filter((g) => L.some((l) => l.includes(`subgraph ${g}[`))).map((g) => `  style ${g} fill:transparent,stroke:#8c959f,stroke-dasharray:3 3`),
  );
  return { src: L.join("\n"), ids };
}

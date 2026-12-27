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
import { buildAppMap, type AreaDiagram } from "./map.js";
import { flowContext, isDrift, linkCalls, traceFlow, unusedEndpoints } from "../trace/flow.js";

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
  get length() { return this.body.length; }
  /** Drop what doesn't fit and say so. */
  cut(max: number) { const n = this.body.length - max; if (n > 0) { this.body.length = max; this.note([...this.alias.keys()][0], `${n} more steps not drawn`); } }
  msg(from: string, to: string, text: string, reply = false) { this.body.push(`  ${this.p(from)}${reply ? "-->>" : "->>"}${this.p(to)}: ${mtext(text)}`); }
  note(over: string, text: string) { this.body.push(`  Note over ${this.p(over)}: ${mtext(text)}`); }
  noteFirst(text: string) { const first = this.alias.values().next().value; if (first) this.body.unshift(`  Note over ${first}: ${mtext(text)}`); }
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
function drawTrace(seq: Seq, caller: string, t: Trace, depth = Infinity) {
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
    if (s.depth > depth) return; // its tables are still drawn below, from the handler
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

/** Past this many arrows a sequence diagram takes seconds to draw and metres to scroll. */
const MAX_ARROWS = 120;

/** The full sequence if it is a sensible size, else the same one without the deepest calls. */
function drawable(draw: (depth: number) => Seq): string {
  for (const depth of [Infinity, 3, 2, 1, 0]) {
    const seq = draw(depth);
    if (seq.length > MAX_ARROWS && depth) continue;
    if (depth !== Infinity) seq.noteFirst(depth ? `Large flow: calls more than ${depth} deep are left out` : "Large flow: only handlers and tables are drawn");
    seq.cut(MAX_ARROWS + 1);
    return seq.render();
  }
  return "";
}

export function endpointSequence(t: Trace): string {
  return drawable((depth) => {
    const seq = new Seq(["Client"]);
    drawTrace(seq, "Client", t, depth);
    return seq;
  });
}

export function flowSequence(flow: Flow): string { return drawable((depth) => drawFlow(flow, depth)); }

function drawFlow(flow: Flow, depth: number): Seq {
  const label = (u: Flow["nodes"][number]["unit"]) => u.owner ?? u.name;
  const seq = new Seq(flow.nodes[0] ? [label(flow.nodes[0].unit)] : []);
  flow.nodes.forEach((n, i) => {
    const parent = flow.nodes.slice(0, i).reverse().find((x) => x.depth === n.depth - 1);
    if (parent && label(parent.unit) !== label(n.unit)) seq.msg(label(parent.unit), label(n.unit), `${n.unit.name.split(".").pop()}()`);
    for (const { link, trace } of n.calls) {
      const from = label(n.unit);
      if (!link.endpoint || !trace) {
        seq.note(from, link.unsure ? `? ${link.call.method} ${link.call.url} not checked: ${link.unsure}` : `✗ ${link.call.method} ${link.call.url} has no backend match: ${link.note ?? ""}`);
        continue;
      }
      drawTrace(seq, from, trace, depth);
    }
  });
  if (!seq.body.length) seq.note(flow.start, "no HTTP calls reachable from here");
  return seq;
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
  /** The whole app; for a big project, an overview of `areas`. */
  map: string;
  /** Big projects only: one map per part of the API. */
  areas: AreaDiagram[];
  /** overview node id -> index in `areas` */
  areaNodes: Record<string, number>;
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
    const shared = flowContext(fe, be, links);
    for (const u of fe.units.filter((x) => x.kind === "component").sort((a, b) => a.loc.file.localeCompare(b.loc.file) || a.loc.line - b.loc.line)) {
      const key = u.owner ?? u.name;
      if (seen.has(key)) continue;
      seen.add(key);
      let flow: Flow;
      try { flow = traceFlow(fe, be, key, undefined, shared); } catch { continue; }
      const reached = flow.nodes.flatMap((n) => n.calls.map((c) => c.link));
      if (!reached.length) continue;
      screenCalls.set(key, reached);
      screens.push({
        name: key, kind: u.kind, file: u.loc.file, line: u.loc.line, calls: reached.length,
        problems: reached.filter(isDrift).length, mermaid: flowSequence(flow),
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
  for (const l of links.filter(isDrift)) {
    problems.push({ kind: "drift", title: `${l.call.method} ${l.call.url}`, detail: l.note ?? `ambiguous: ${l.alternatives?.join(" | ")}`, where: `${l.call.loc.file}:${l.call.loc.line}` });
  }
  for (const w of be?.warnings ?? []) {
    if (/never mounted|never include|doesn't exist|not found in source|handler not resolved|duplicate route/.test(w)) problems.push({ kind: "wiring", title: w.split(/ — |: /)[0], detail: w });
  }

  const map = buildAppMap(be, screenCalls, endpoints, screens);
  const areaNodes = Object.fromEntries(map.areas.map((a, i) => [map.ids.get(`a:${a.name}`)!, i]));
  let locs: Record<string, Loc> | undefined;
  if (opts.withLocations) {
    locs = {};
    const abs = (root: string | undefined, f: string | undefined, line?: number): Loc | undefined =>
      root && f && !f.startsWith("(") ? { file: path.resolve(root, f), line: Math.max(1, line ?? 1) } : undefined;
    const put = (key: string, l: Loc | undefined) => { if (l && !locs![key]) locs![key] = l; };
    const screenBy = new Map(screens.map((x) => [x.name, x])), endpointBy = new Map(endpoints.map((x) => [x.id, x]));
    for (const [key, nid] of map.ids) {
      const [kind, rest] = [key.slice(0, 1), key.slice(2)];
      if (kind === "s") { const sc = screenBy.get(rest); put(nid, abs(fe?.root, sc?.file, sc?.line)); }
      if (kind === "e") { const e = endpointBy.get(rest); put(nid, abs(be?.root, e?.file, e?.line)); }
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
    map: map.src, areas: map.areas, areaNodes,
    screens, endpoints, problems,
  };
}

/**
 * The app map: screens → endpoints → tables, with drift and unreachable routes in red.
 *
 * Small projects get one flowchart. Mermaid needs minutes for a thousand edges (and nobody can read
 * the result), so bigger ones get an overview of areas ("/api/billing/…") plus a flowchart per area.
 */
import path from "node:path";
import type { FlowGraph } from "../graph/types.js";
import type { CallLink } from "../trace/flow.js";
import { mtext, type EndpointDiagram, type ScreenDiagram } from "./mermaid.js";

export interface AreaDiagram { name: string; endpoints: number; screens: number; problems: number; map: string }
export interface AppMap {
  /** The whole app, or the overview when there are areas. */
  src: string;
  areas: AreaDiagram[];
  /** what a node stands for ("e:GET /x") -> its id, shared by all maps */
  ids: Map<string, string>;
}

/** What Mermaid lays out in a second or two, and a person can still follow. */
const MAX_NODES = 90, MAX_EDGES = 140;
const MAX_SCREENS = 24;

interface Item { path: string; ep?: EndpointDiagram; missing?: { key: string; label: string; unsure?: string } }
interface Slice { name: string; items: Item[] }
interface Input { framework: string; items: Item[]; callers: Map<Item, string[]>; screens: Map<string, ScreenDiagram> }

const STYLES = [
  "  classDef screen fill:#ddf4ff,stroke:#0969da,color:#0a3069",
  "  classDef endpoint fill:#dafbe1,stroke:#1a7f37,color:#0f3d1d",
  "  classDef unused fill:#f6f8fa,stroke:#8c959f,color:#57606a,stroke-dasharray:4 3",
  "  classDef table fill:#fff8c5,stroke:#9a6700,color:#4d2d00",
  "  classDef bad fill:#ffebe9,stroke:#cf222e,color:#82071e,stroke-width:2px",
];

export function buildAppMap(be: FlowGraph | undefined, screenCalls: Map<string, CallLink[]>, endpoints: EndpointDiagram[], screens: ScreenDiagram[]): AppMap {
  const ids = new Map<string, string>();
  const id = (key: string) => { if (!ids.has(key)) ids.set(key, `n${ids.size}`); return ids.get(key)!; };
  const hasFe = screenCalls.size > 0;

  const callers = new Map<Item, string[]>();
  const items: Item[] = endpoints.filter((e) => (hasFe ? e.calledBy.length || e.unused : true)).map((ep) => ({ path: ep.id.replace(/^\S+ /, ""), ep }));
  for (const it of items) callers.set(it, it.ep!.calledBy);
  const missing = new Map<string, Item>();
  for (const [screen, ls] of screenCalls) for (const l of ls) if (!l.endpoint) {
    const key = `m:${l.call.method} ${l.call.url}`;
    const p = l.call.url.replace(/^https?:\/\/[^/]+/, "");
    let it = missing.get(key);
    if (!it) { missing.set(key, it = { path: p, missing: { key, label: `${l.call.method} ${p || l.call.url}`, unsure: l.unsure } }); items.push(it); callers.set(it, []); }
    if (!callers.get(it)!.includes(screen)) callers.get(it)!.push(screen);
  }
  const input: Input = { framework: be?.framework ?? "Backend", items, callers, screens: new Map(screens.map((s) => [s.name, s])) };
  const lost = unreachable(be, id);

  if (fits(input, { name: "", items }, false)) return { src: flowchart(input, items, id, lost, false), areas: [], ids };

  const slices = split(input, items);
  const areas = slices.map((s): AreaDiagram => ({
    name: s.name,
    endpoints: s.items.filter((i) => i.ep).length,
    screens: new Set(s.items.flatMap((i) => callers.get(i)!)).size,
    problems: s.items.filter((i) => i.missing && !i.missing.unsure).length,
    map: flowchart(input, s.items, id, [], true),
  }));
  return { src: overview(input, slices, areas, id, lost), areas, ids };
}

/* ---------------- splitting ---------------- */

const tableOf = (t: string) => { const m = /^(.*?) \((.*)\)$/.exec(t); return { name: m ? m[1] : t, writes: !!m && m[2].includes("write") }; };

/** Screens as drawn: themselves, or one box per folder when there are too many to tell apart. */
function screenBoxes(input: Input, items: Item[], mayFold: boolean): Map<string, { key: string; label: string }> {
  const names = [...new Set(items.flatMap((i) => input.callers.get(i)!))];
  const own = new Map(names.map((n) => [n, { key: `s:${n}`, label: n }]));
  if (!mayFold || names.length <= MAX_SCREENS) return own;
  const dirs = new Map(names.map((n) => [n, path.posix.dirname(input.screens.get(n)?.file ?? ".").split("/")]));
  const deepest = Math.max(...[...dirs.values()].map((d) => d.length));
  let best = own;
  for (let depth = deepest; depth >= 1; depth--) {
    const groups = new Map<string, string[]>();
    for (const n of names) { const g = dirs.get(n)!.slice(0, depth).join("/"); groups.set(g, [...(groups.get(g) ?? []), n]); }
    best = new Map();
    for (const [dir, ns] of groups) for (const n of ns) best.set(n, ns.length === 1 ? own.get(n)! : { key: `f:${dir}`, label: `${dir.split("/").slice(-2).join("/")} · ${ns.length} screens` });
    if (groups.size <= MAX_SCREENS) break;
  }
  return best;
}

/** Tables nearly every endpoint here touches (the session, the API key): arrows to them hide all the others, so they get a label instead. */
function everywhere(items: Item[], mayFold: boolean): Map<string, number> {
  const n = new Map<string, number>();
  const eps = items.filter((i) => i.ep);
  if (!mayFold || eps.length < 6) return n;
  for (const i of eps) for (const t of new Set(i.ep!.tables.map((x) => tableOf(x).name))) n.set(t, (n.get(t) ?? 0) + 1);
  for (const [t, k] of n) if (k < eps.length * 0.75) n.delete(t);
  return n;
}

function size(input: Input, items: Item[], mayFold: boolean) {
  const boxes = screenBoxes(input, items, mayFold);
  const tables = new Set<string>();
  const common = everywhere(items, mayFold);
  let edges = 0;
  for (const i of items) {
    edges += new Set(input.callers.get(i)!.map((s) => boxes.get(s)!.key)).size + (i.ep?.tables.filter((t) => !common.has(tableOf(t).name)).length ?? 0);
    for (const t of i.ep?.tables ?? []) tables.add(tableOf(t).name);
  }
  return { nodes: items.length + new Set([...boxes.values()].map((b) => b.key)).size + tables.size, edges };
}
const fits = (input: Input, s: Slice, mayFold: boolean) => { const z = size(input, s.items, mayFold); return z.nodes <= MAX_NODES && z.edges <= MAX_EDGES; };

/** Areas follow the URL: /api/v1/billing/invoices -> "billing", then "billing/invoices" where that is still too big. */
function split(input: Input, items: Item[]): Slice[] {
  const segs = new Map(items.map((i) => {
    const s = i.path.split(/[?#]/)[0].split("/").filter(Boolean);
    let k = 0;
    while (k < s.length - 1 && (/^(api|rest|v\d+)$/i.test(s[k]) || /^\{/.test(s[k]))) k++;
    return [i, s.slice(k)];
  }));
  const groupAt = (list: Item[], depth: number) => {
    const out = new Map<string, Item[]>();
    for (const i of list) { const k = segs.get(i)![depth] ?? ""; const g = out.get(k); if (g) g.push(i); else out.set(k, [i]); }
    return out;
  };
  const cut = (name: string, list: Item[], depth: number): Slice[] => {
    if (fits(input, { name, items: list }, true) || list.length === 1) return [{ name, items: list }];
    if (depth <= Math.max(...list.map((i) => segs.get(i)!.length))) {
      const groups = groupAt(list, depth);
      if (groups.size === 1) return cut(name, list, depth + 1);
      // keep small neighbours together, so an area doesn't fall apart into single endpoints
      const out: Slice[] = [];
      let rest: Item[] = [];
      for (const [k, g] of groups) {
        if (k && g.length >= 4) out.push(...cut(name ? `${name}/${k}` : k, g, depth + 1));
        else rest.push(...g);
      }
      if (rest.length === list.length) return chunk(name, rest);
      if (rest.length) out.unshift(...(fits(input, { name, items: rest }, true) ? [{ name, items: rest }] : chunk(name, rest)));
      return out;
    }
    return chunk(name, list);
  };
  const chunk = (name: string, list: Item[]): Slice[] => {
    const parts: Item[][] = [[]];
    for (const i of list) {
      const last = parts[parts.length - 1];
      if (last.length && !fits(input, { name, items: [...last, i] }, true)) parts.push([i]); else last.push(i);
    }
    return parts.map((p, n) => ({ name: parts.length > 1 ? `${name} (${n + 1})` : name, items: p }));
  };

  const out: Slice[] = [];
  const small: Item[] = [];
  for (const [k, g] of [...groupAt(items, 0)].sort(([a], [b]) => a.localeCompare(b))) {
    if (g.length < 3 || !k) small.push(...g); else out.push(...cut(k, g, 1));
  }
  if (small.length) out.push(...(fits(input, { name: "other", items: small }, true) ? [{ name: "other", items: small }] : chunk("other", small)));
  return out;
}

/* ---------------- drawing ---------------- */

/** Routes that exist in code but are never served, one box per file. */
function unreachable(be: FlowGraph | undefined, id: (k: string) => string): string[] {
  const files = new Map<string, { n: number; reason: string }>();
  for (const u of be?.unreachable ?? []) {
    const g = files.get(u.where) ?? { n: 0, reason: u.reason };
    g.n++;
    files.set(u.where, g);
  }
  return [...files].map(([where, g]) => `    ${id("u:" + where)}["⚠ ${mtext(where)}<br/><small>${g.n} route(s) unreachable: ${mtext(g.reason)}</small>"]:::bad`);
}

const finish = (L: string[], edges: string[]) => [
  ...L, ...edges, ...STYLES,
  ...["FE", "API", "DB"].filter((g) => L.some((l) => l.includes(`subgraph ${g}[`))).map((g) => `  style ${g} fill:transparent,stroke:#8c959f,stroke-dasharray:3 3`),
].join("\n");

function flowchart(input: Input, items: Item[], id: (k: string) => string, lost: string[], mayFold: boolean): string {
  const L = ["flowchart LR"], edges: string[] = [];
  const boxes = screenBoxes(input, items, mayFold);
  if (boxes.size) {
    L.push(`  subgraph FE["Frontend screens"]`, "    direction TB");
    for (const [key, label] of new Map([...boxes.values()].map((b) => [b.key, b.label]))) L.push(`    ${id(key)}["${mtext(label)}"]:::screen`);
    L.push("  end");
  }
  L.push(`  subgraph API["${mtext(input.framework)} endpoints"]`, "    direction TB");
  const tables = new Set<string>();
  const common = everywhere(items, mayFold);
  for (const i of items) {
    const key = i.ep ? `e:${i.ep.id}` : i.missing!.key;
    L.push(i.ep
      ? `    ${id(key)}["<b>${mtext(i.ep.id)}</b><br/><small>${mtext(i.ep.handler)}</small>"]:::${i.ep.unused ? "unused" : "endpoint"}`
      : i.missing!.unsure ? `    ${id(key)}["? ${mtext(i.missing!.label)}<br/><small>not checked: ${mtext(i.missing!.unsure)}</small>"]:::unused`
      : `    ${id(key)}["✗ ${mtext(i.missing!.label)}<br/><small>no backend route</small>"]:::bad`);
    for (const s of new Set(input.callers.get(i)!.map((x) => boxes.get(x)!.key))) edges.push(`  ${id(s)} ${i.ep ? "-->" : i.missing!.unsure ? "-.->" : "-.-x"} ${id(key)}`);
    for (const t of i.ep?.tables ?? []) {
      const { name, writes } = tableOf(t);
      tables.add(name);
      if (common.has(name)) continue;
      edges.push(`  ${id(key)} ${writes ? "==>" : "-.->"} ${id("t:" + name)}`);
    }
  }
  L.push(...lost, "  end", ...tableBoxes(tables, id, new Map([...common].map(([t, n]) => [t, `used by ${n} of ${items.filter((i) => i.ep).length} endpoints`]))));
  return finish(L, edges);
}

function tableBoxes(tables: Iterable<string>, id: (k: string) => string, notes = new Map<string, string>()): string[] {
  const list = [...tables];
  return list.length ? [`  subgraph DB["Tables"]`, "    direction TB", ...list.map((t) => `    ${id("t:" + t)}[("${mtext(t)}${notes.has(t) ? `<br/><small>${notes.get(t)}</small>` : ""}")]:::table`), "  end"] : [];
}

function overview(input: Input, slices: Slice[], areas: AreaDiagram[], id: (k: string) => string, lost: string[]): string {
  const L = ["flowchart LR", `  subgraph API["${mtext(input.framework)} endpoints by area"]`, "    direction TB"];
  const s = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  for (const a of areas) {
    const what = [s(a.endpoints, "endpoint"), a.screens && s(a.screens, "screen"), a.problems && `✗ ${s(a.problems, "problem")}`].filter(Boolean).join(" · ");
    L.push(`    ${id("a:" + a.name)}["<b>${mtext(a.name)}</b><br/><small>${what}</small>"]:::${a.problems ? "bad" : a.screens || !input.screens.size ? "endpoint" : "unused"}`);
  }
  L.push(...lost, "  end");
  const uses = slices.map((sl) => {
    const m = new Map<string, boolean>();
    for (const i of sl.items) for (const t of i.ep?.tables ?? []) { const { name, writes } = tableOf(t); m.set(name, writes || !!m.get(name)); }
    return m;
  });
  // all table use if that stays readable, else only writes, else just the areas
  for (const pick of [() => true, (w: boolean) => w]) {
    const n = uses.reduce((k, m) => k + [...m.values()].filter(pick).length, 0);
    if (!n || n > MAX_EDGES) continue;
    const tables = new Set<string>(), edges: string[] = [];
    uses.forEach((m, i) => { for (const [t, w] of m) if (pick(w)) { tables.add(t); edges.push(`  ${id("a:" + areas[i].name)} ${w ? "==>" : "-.->"} ${id("t:" + t)}`); } });
    return finish([...L, ...tableBoxes(tables, id)], edges);
  }
  // nothing to connect: invisible links lay the areas out in rows instead of one endless line
  const PER_ROW = 5;
  const grid = areas.slice(0, -1).flatMap((a, i) => (i % PER_ROW < PER_ROW - 1 ? [`  ${id("a:" + a.name)} ~~~ ${id("a:" + areas[i + 1].name)}`] : []));
  return finish(L.map((l) => (l === "    direction TB" ? "    direction LR" : /^  subgraph API\[/.test(l) ? `  subgraph API[" "]` : l)), grid);
}

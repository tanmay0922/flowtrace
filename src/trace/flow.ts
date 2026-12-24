/**
 * Frontend ↔ backend: link every frontend API call to a backend endpoint,
 * and trace a full round trip starting from a component.
 */
import type { FlowGraph, Endpoint } from "../graph/types.js";
import type { ApiCall, FrontendIndex, Unit } from "../indexers/frontend.js";
import { staticCount, type EndpointMatch, matchEndpoint, normalizeUrl, traceEndpoint, type Trace } from "./backend.js";

export interface CallLink {
  call: ApiCall;
  endpoint?: Endpoint;
  score: number;
  status: "matched" | "ambiguous" | "unmatched";
  note?: string;
  alternatives?: string[];
  /** Unmatched, but probably not a mistake: a third-party URL, or a base URL that can't be read from the code. */
  unsure?: string;
}

/** Calls worth failing a build over. */
export const isDrift = (l: CallLink) => l.status !== "matched" && !l.unsure;

export const MIN_SCORE = 0.6;

export function linkCalls(fe: FrontendIndex, be: FlowGraph): CallLink[] {
  // A Next.js frontend and its API share an origin, so "/users" is exactly /users and never /api/users.
  // (And api.vercel.com/…/domains/{id} is not our /api/domains/{id}.)
  const exact = (call: ApiCall) => be.framework === "next" && /^(\/|https?:)/.test(call.url);
  const links = fe.apiCalls.map((call): CallLink => {
    // fetch(url): with nothing literal to go on, any match would be made up
    if (normalizeUrl(call.url).every((s) => s === "*") && /\{/.test(call.url)) return { call, score: 0, status: "unmatched", note: "the whole URL is only known at run time", unsure: "the whole URL is only known at run time" };
    const method = call.method === "UNKNOWN" ? undefined : call.method;
    const good = (m: EndpointMatch) => m.score >= MIN_SCORE && (!exact(call) || m.reason === "full path match");
    const ms = be.framework === "next" ? nextMatches(be, call.url, method, good) : matchEndpoint(be, call.url, method).filter(good);
    if (!ms.length) {
      const anyMethod = call.method !== "UNKNOWN" ? (be.framework === "next" ? nextMatches(be, call.url, undefined, good) : matchEndpoint(be, call.url).filter(good)) : [];
      const note = anyMethod.length
        ? `path exists but not for ${call.method} (backend has ${[...new Set(anyMethod.map((m) => m.endpoint.method))].join(", ")})`
        : call.unresolved.length ? `base URL not resolved (${call.unresolved.join(", ")})` : "no backend route with this path";
      return { call, score: 0, status: "unmatched", note: explainMiss(call, be) ?? note };
    }
    const [best, ...rest] = ms;
    if (be.framework === "next" && best.endpoint.source === "library") {
      const why = `next.config sends ${best.endpoint.path} to another server`;
      return { call, score: 0, status: "unmatched", note: why, unsure: why };
    }
    // /logs/count beats /logs/{id}: every router here prefers the literal segment
    const ties = rest.filter((r) => r.score === best.score && r.endpoint.path !== best.endpoint.path && (r.reason === "full path match") === (best.reason === "full path match") && staticCount(r.endpoint) === staticCount(best.endpoint));
    return {
      call, endpoint: best.endpoint, score: best.score,
      status: ties.length ? "ambiguous" : "matched",
      note: best.reason === "full path match" ? undefined : best.reason,
      alternatives: ties.length ? ties.map((t) => t.endpoint.id) : undefined,
    };
  });
  const own = new Set(links.filter((l) => l.endpoint).map((l) => hostOf(l.call.url)));
  for (const l of links) {
    if (l.status === "ambiguous" && be.framework === "next" && l.call.unresolved.length) l.unsure = `base URL not resolved (${l.call.unresolved.join(", ")})`;
    if (l.status !== "unmatched") continue;
    if (l.call.asset) l.unsure = "a file in public/";
    else if (l.call.wrapper) l.unsure = "written inside a wrapper; none of its callers passes a readable URL";
    else if (isExternal(l.call.url, own)) l.unsure = "looks like a third-party URL";
    else if (be.framework === "next" && /^https?:\/\/[^/]*\{/.test(l.call.url)) l.unsure = "the host is only known at run time";
    else if (/\w(\{[^{}]*\}){2,}(\?|$)/.test(l.call.url)) l.unsure = "the end of the path is only known at run time";
    else if (runtimeSegment(l.call, be)) l.unsure = "part of the path is only known at run time";
    else if (be.framework === "next" && l.call.unresolved.length) l.unsure = `base URL not resolved (${l.call.unresolved.join(", ")}), so this may go to another server`;
  }
  return links;
}

/**
 * `/workflows/${id}/${action}` may well be /workflows/{id}/pause. True when some route fits once
 * variables may stand for words too — but not for ones that are plainly an identifier (`${orderId}`).
 */
function runtimeSegment(call: ApiCall, be: FlowGraph): boolean {
  const raw = call.url.replace(/^https?:\/\/[^/]+/i, "").split(/[?#]/)[0].split("/").filter(Boolean);
  const segs = normalizeUrl(call.url);
  const names = raw.slice(raw.length - segs.length);
  if (names.length !== segs.length) return false;
  return be.endpoints.some((e) => {
    if (call.method !== "UNKNOWN" && e.method !== call.method && e.method !== "ANY") return false;
    const r = e.path.split("/").filter(Boolean);
    if (r.length !== segs.length) return false;
    const partly = (x: string, i: number) => segs[i] !== "*" && /\{[^{}]*\}/.test(segs[i]) && !x.startsWith("{") && new RegExp(`^${segs[i].split(/\{[^{}]*\}/).map((t) => t.replace(/[^\w-]/g, "\\$&")).join("[\\w-]+")}$`).test(x); // `${type}s`
    const standsForWord = (x: string, i: number) => partly(x, i) || segs[i] === "*" && !/^\{.+\}$/.test(x) && !/(id|slug|key|token|name)\}?$/i.test(names[i]);
    return r.some(standsForWord) && r.every((x, i) => /^\{.+\}$/.test(x) || x === segs[i] || standsForWord(x, i));
  });
}

const hostOf = (url: string) => /^https?:\/\/([^/]+)/i.exec(url)?.[1].toLowerCase();
function isExternal(url: string, own: Set<string | undefined>): boolean {
  const h = hostOf(url);
  return !!h && !own.has(h) && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|$)/.test(h) && !h.includes("{");
}

/**
 * Next.js picks one file by path first and only then looks at the method: PUT /items/new is a 405 when
 * items/new only exports GET, even though items/[id] has a PUT. Rewrites apply when no file fits.
 */
function nextMatches(be: FlowGraph, url: string, method: string | undefined, good: (m: EndpointMatch) => boolean, hops = 0): EndpointMatch[] {
  const all = matchEndpoint(be, url).map((m) => ({ ...m, score: m.reason === "full path match" ? Math.max(m.score, MIN_SCORE) : m.score })).filter(good);
  const full = all.filter((m) => m.reason === "full path match" && m.endpoint.source !== "library");
  if (full.length) {
    const winner = full.map((m) => m.endpoint.path).sort(byRoutePriority)[0];
    return full.filter((m) => m.endpoint.path === winner && (!method || m.endpoint.method === method || m.endpoint.method === "ANY"));
  }
  if (hops < 3) for (const f of be.forwards ?? []) {
    const to = forward(f, url);
    if (to) return nextMatches(be, to, method, good, hops + 1);
  }
  return all.filter((m) => !method || m.endpoint.method === method || m.endpoint.method === "ANY");
}

/** Left to right: a word beats [id], [id] beats [...slug], and that beats [[...slug]]. */
function byRoutePriority(a: string, b: string): number {
  const rank = (s: string | undefined) => (s === undefined ? 0 : !/^\{.+\}$/.test(s) ? 1 : !s.startsWith("{...") ? 2 : s.endsWith("?}") ? 4 : 3);
  const [x, y] = [a, b].map((p) => p.split("/").filter(Boolean));
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = rank(x[i]) - rank(y[i]); if (d) return d; }
  return 0;
}

/** "/old/a/b" through { from: "/old/{...p?}", to: "/api/{...p?}" } -> "/api/a/b" */
function forward(f: { from: string; to: string }, url: string): string | undefined {
  const segs = normalizeUrl(url), src = f.from.split("/").filter(Boolean);
  const vars = new Map<string, string[]>();
  for (let i = 0; i < src.length; i++) {
    const v = /^\{(\.\.\.)?(\w+)(\?)?\}$/.exec(src[i]);
    if (v?.[1]) { if (!v[3] && segs.length <= i) return; vars.set(v[2], segs.slice(i)); segs.length = i; src.length = i; break; }
    if (segs[i] === undefined || (!v && segs[i] !== src[i])) return;
    if (v) vars.set(v[2], [segs[i]]);
  }
  if (segs.length !== src.length) return;
  return "/" + f.to.split("/").filter(Boolean).flatMap((s) => { const v = /^\{(?:\.\.\.)?(\w+)\??\}$/.exec(s); return v ? (vars.get(v[1]) ?? []).map((x) => (x === "*" ? "{x}" : x)) : [s]; }).join("/");
}

/** Backend endpoints no call in this frontend reaches (library routes like allauth's are left out). */
export function unusedEndpoints(links: CallLink[], be: FlowGraph): Endpoint[] {
  const used = new Set(links.filter((l) => l.endpoint).map((l) => l.endpoint!.id));
  // the verb is decided at run time (isEdit ? "PUT" : "POST"): count every verb on that path as used
  const anyVerb = new Set(links.filter((l) => l.endpoint && l.call.method === "UNKNOWN").map((l) => l.endpoint!.path));
  return be.endpoints.filter((e) => !used.has(e.id) && !anyVerb.has(e.path) && e.method !== "ANY" && e.source !== "library");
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


export function renderLinks(all: CallLink[], unused: Endpoint[], opts: { onlyProblems?: boolean } = {}): string {
  const out: string[] = [];
  const ok = all.filter((l) => l.status === "matched").length;
  out.push(`${all.length} frontend calls: ${ok} matched, ${all.filter((l) => l.status === "ambiguous").length} ambiguous, ${all.filter((l) => l.status === "unmatched" && !l.unsure).length} unmatched${all.some((l) => l.unsure) ? `, ${all.filter((l) => l.unsure).length} not checked` : ""}\n`);
  const links = opts.onlyProblems ? all.filter(isDrift) : all;
  if (opts.onlyProblems && !links.length) out.push("No problems: every call reaches a backend route.");
  for (const l of links) {
    const mark = l.status === "matched" ? "✓" : l.status === "ambiguous" ? "⚠" : l.unsure ? "?" : "✗";
    const target = l.endpoint ? `${l.endpoint.id} → ${l.endpoint.handler ? `${l.endpoint.handler.className}.${l.endpoint.handler.method}` : "(no handler in this repo)"}` : l.unsure ?? l.note;
    out.push(`${mark} ${l.call.method.padEnd(6)} ${l.call.url}\n    ${short(l.call.loc.file)}:${l.call.loc.line}  ⇒ ${target}`);
  }
  if (unused.length) {
    out.push(`\nBackend endpoints this frontend never calls (${unused.length}):`);
    for (const e of unused) out.push(`  ${e.id}`);
  }
  return out.join("\n");
}

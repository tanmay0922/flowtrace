/**
 * Compare two versions of a project and report what the change did to the frontend ↔ backend contract.
 *
 * Everything is compared by meaning (method + path, file + method + URL), never by line number,
 * and each finding lands in one of three buckets:
 *   breaks       — caused by this change; worth failing a build over
 *   unsure       — might be a problem, but the URL can't be resolved or looks external
 *   preExisting  — was already broken before the change
 */
import type { Endpoint, FlowGraph } from "../graph/types.js";
import type { ApiCall, FrontendIndex } from "../indexers/frontend.js";
import { BACKENDS } from "../indexers/detect.js";
import { normalizeUrl } from "./backend.js";
import { linkCalls, type CallLink } from "./flow.js";

export interface Side { frontend?: FrontendIndex; backend?: FlowGraph }

export interface Finding {
  kind: "call" | "wiring" | "parse";
  /** "DELETE /api/books/{id}" or the wiring warning. */
  title: string;
  detail: string;
  at?: string;
  /** Components that reach this call. */
  screens?: string[];
}

export interface ContractDiff {
  ok: boolean;
  breaks: Finding[];
  unsure: Finding[];
  preExisting: Finding[];
  fixed: string[];
  /** Set when there was nothing to check, so "ok" says nothing about the code. */
  empty?: string;
  endpoints: { added: string[]; removed: string[]; renamed: { from: string; to: string }[] };
  checked: { frontendCalls: number; endpoints: number };
}

const WIRING = /never mounted|never include|doesn't exist|not found in source|handler not resolved|duplicate route/;
const unreadable = (s: Side) => [...(s.backend?.warnings ?? []), ...(s.frontend?.warnings ?? [])].filter((w) => w.startsWith("parse failed"));
/**
 * "No problems" means nothing if nothing was compared: an unsupported framework or HTTP wrapper
 * looks exactly like a clean project. Returns why, or undefined when there was something to check.
 */
export function nothingToCompare(s: Side, calls: number): string | undefined {
  if (s.frontend && !s.backend) return `no backend was found (looked for ${BACKENDS}). If it lives elsewhere, pass its path as the second argument`;
  if (!s.frontend && !s.backend) return "no backend and no frontend calls were found";
  if (s.backend && !s.backend.endpoints.length) return `no ${s.backend.framework} routes were found in the backend`;
  if (s.frontend && s.backend && !calls) return "no HTTP calls were found in the frontend (flowtrace reads fetch, axios and Angular HttpClient)";
  return;
}

/** Backend warnings that mean "this route or module is broken", as opposed to "couldn't parse". */
export const wiringProblems = (be?: FlowGraph): string[] => (be?.warnings ?? []).filter((w) => WIRING.test(w));

const endpointKey = (e: Pick<Endpoint, "method" | "path">) => `${e.method} /${normalizeUrl(e.path).join("/")}`;
const label = (e: Pick<Endpoint, "method" | "path">) => `${e.method} ${e.path}`;
const handlerKey = (e: Endpoint) => (e.handler?.hash ? `#${e.handler.hash}` : e.handler ? `${e.handler.className}.${e.handler.method}` : undefined);
const samePath = (a: Endpoint, b: Endpoint) => normalizeUrl(a.path).join("/") === normalizeUrl(b.path).join("/");
const urlKey = (c: ApiCall) => `${c.method} ${/^https?:\/\/[^/]+/i.exec(c.url)?.[0].toLowerCase() ?? ""}/${normalizeUrl(c.url).join("/")}`;
const callKey = (c: ApiCall) => `${c.loc.file} ${urlKey(c)}`;
const wiringKey = (w: string) => w.replace(/:\d+/g, "");
const withoutFolders = (w: string) => wiringKey(w).replace(/[\w.@-]+\//g, "");
const wiring = (w: string): Finding => ({ kind: "wiring", title: w.split(/ — |: /)[0], detail: w });
const at = (c: ApiCall) => `${c.loc.file}:${c.loc.line}`;

export function diffContract(base: Side, head: Side): ContractDiff {
  const beBase = base.backend?.endpoints ?? [];
  const beHead = head.backend?.endpoints ?? [];
  const baseKeys = new Map(beBase.map((e) => [endpointKey(e), e]));
  const headKeys = new Map(beHead.map((e) => [endpointKey(e), e]));
  const removed = [...baseKeys].filter(([k]) => !headKeys.has(k)).map(([, e]) => e);
  const added = [...headKeys].filter(([k]) => !baseKeys.has(k)).map(([, e]) => e);
  const renames = pairRenames(removed, added);

  const link = (s: Side): CallLink[] => (s.frontend && s.backend ? linkCalls(s.frontend, s.backend) : []);
  const [baseLinks, headLinks] = [link(base), link(head)];
  const previous = indexPrevious(baseLinks, headLinks);

  const breaks: Finding[] = [], unsure: Finding[] = [], preExisting: Finding[] = [], fixed: string[] = [];

  for (const l of headLinks) {
    const c = l.call;
    const before = previous(c);
    const f = (detail: string): Finding => ({ kind: "call", title: `${c.method} ${c.url}`, detail, at: at(c), screens: screensOf(head.frontend!, c.unitId) });

    if (l.status === "unmatched") {
      if (before?.endpoint) breaks.push(f(whyLost(before.endpoint, l)));
      else if (before && l.unsure) continue;
      else if (before) preExisting.push(f(l.note ?? "no backend route"));
      else if (c.unresolved.length || l.unsure) unsure.push(f(l.unsure ?? l.note ?? "URL could not be fully resolved"));
      else breaks.push(f(`this call is new or was changed, and ${l.note ?? "no backend route matches it"}`));
      continue;
    }
    if (before && !before.endpoint) fixed.push(`${c.method} ${c.url} (${at(c)}) now reaches ${label(l.endpoint!)}`);
    // Still "matched", but to something else: the route it used is gone and a looser match took over,
    // e.g. /orders/search now falling through to /orders/{id}, or /api/x moved to /v2/api/x.
    if (before?.endpoint && !headKeys.has(endpointKey(before.endpoint)) && !samePath(before.endpoint, l.endpoint!)) {
      const now = l.endpoint!;
      const other = `${whyLost(before.endpoint, l)}. The closest remaining route is ${label(now)}, which is not the same one`;
      if (handlerKey(now) !== handlerKey(before.endpoint) || (!before.note && l.note)) breaks.push(f(other));
      // it only ever matched by suffix, so a proxy or gateway may be adding the prefix
      else if (l.note) unsure.push(f(`${label(before.endpoint)} was changed to ${label(now)}; fine only if the missing prefix is added outside this code (proxy, gateway)`));
      continue;
    }
    if (l.status === "ambiguous" && before?.status !== "ambiguous") unsure.push(f(`could hit more than one route: ${[l.endpoint!.id, ...(l.alternatives ?? [])].join(" | ")}`));
  }

  function whyLost(was: Endpoint, l: CallLink): string {
    const to = renames.get(was);
    if (to) return `${label(was)} was changed to ${label(to)}, but this call still uses the old one`;
    if (!headKeys.has(endpointKey(was))) return `${label(was)} was removed, but this call still uses it`;
    return `it used to reach ${label(was)}${l.note ? `; now ${l.note}` : ""}`;
  }

  // Same problem before and after? Compare the text, then (for files that moved) the text without folders.
  // Without line numbers two problems can read the same, so every one is matched off separately.
  const gone = wiringProblems(base.backend);
  const take = (same: (old: string) => boolean): boolean => { const i = gone.findIndex(same); if (i >= 0) gone.splice(i, 1); return i >= 0; };
  const now = wiringProblems(head.backend);
  const fresh = now.filter((w) => (take((old) => wiringKey(old) === wiringKey(w)) ? (preExisting.push(wiring(w)), false) : true));
  for (const w of fresh) {
    (take((old) => withoutFolders(old) === withoutFolders(w)) ? preExisting : breaks).push(wiring(w));
  }
  fixed.push(...gone);

  const failedBefore = new Set(unreadable(base));
  for (const w of unreadable(head)) if (!failedBefore.has(w)) unsure.push({ kind: "parse", title: w, detail: w });

  const renamedTo = new Set(renames.values());
  return {
    ok: !breaks.length, breaks, unsure, preExisting, fixed, empty: nothingToCompare(head, headLinks.length) ?? (headLinks.length && headLinks.every((l) => l.unsure) ? "all frontend calls go to third-party or unknown URLs" : undefined),
    endpoints: {
      added: added.filter((e) => !renamedTo.has(e)).map(label),
      removed: removed.filter((e) => !renames.has(e)).map(label),
      renamed: [...renames].map(([a, b]) => ({ from: label(a), to: label(b) })),
    },
    checked: { frontendCalls: headLinks.length, endpoints: beHead.length },
  };
}

/** A removed route and an added one served by the same handler are one route that moved. */
function pairRenames(removed: Endpoint[], added: Endpoint[]): Map<Endpoint, Endpoint> {
  const out = new Map<Endpoint, Endpoint>();
  const free = new Set(added);
  // same verb first, so a CRUD handler that serves several verbs pairs up correctly
  for (const sameVerb of [true, false]) {
    for (const r of removed) {
      const h = handlerKey(r);
      if (!h || out.has(r)) continue;
      const hit = [...free].filter((a) => handlerKey(a) === h && (a.method === r.method) === sameVerb);
      if (hit.length === 1) { out.set(r, hit[0]); free.delete(hit[0]); }
    }
  }
  return out;
}

/** Find a call's earlier self: same file and URL, or same URL in a file that has since moved. */
function indexPrevious(baseLinks: CallLink[], headLinks: CallLink[]) {
  const byCall = new Map(baseLinks.map((l) => [callKey(l.call), l]));
  const still = new Set(headLinks.map((l) => callKey(l.call)));
  const moved = new Map(baseLinks.filter((l) => !still.has(callKey(l.call))).map((l) => [urlKey(l.call), l]));
  return (c: ApiCall): CallLink | undefined => byCall.get(callKey(c)) ?? moved.get(urlKey(c));
}

/** Components that end up making this call, following service / hook callers upwards. */
export function screensOf(fe: FrontendIndex, unitId: string): string[] {
  const callers = new Map<string, string[]>();
  for (const u of fe.units) for (const c of u.calls) callers.set(c, [...(callers.get(c) ?? []), u.id]);
  const units = new Map(fe.units.map((u) => [u.id, u]));
  const seen = new Set<string>([unitId]);
  const out = new Set<string>();
  for (const id of seen) {
    const u = units.get(id);
    if (u?.kind === "component") out.add(u.owner ?? u.name);
    for (const p of callers.get(id) ?? []) seen.add(p);
  }
  return [...out].sort();
}

/* ---------------- rendering ---------------- */

export function renderDiff(d: ContractDiff, against: string): string {
  const out: string[] = [];
  const list = (title: string, fs: Finding[], mark: string, max = 20) => {
    if (!fs.length) return;
    out.push("", `${title} (${fs.length}):`);
    for (const f of fs.slice(0, max)) {
      out.push(`  ${mark} ${f.kind !== "call" ? f.detail : `${f.title}  ${f.at}`}`);
      if (f.kind === "call") out.push(`      ${f.detail}`);
      if (f.screens?.length) out.push(`      screens: ${f.screens.join(", ")}`);
    }
    if (fs.length > max) out.push(`  … ${fs.length - max} more`);
  };
  const unread = d.unsure.filter((f) => f.kind === "parse").length;
  out.push(d.ok && d.empty
    ? `? Nothing was checked: ${d.empty}.`
    : d.ok && unread
    ? `? Can't confirm: ${unread} changed file${unread > 1 ? "s" : ""} could not be read properly, so connections in ${unread > 1 ? "them" : "it"} may be missed. Nothing else broke compared with ${against}.`
    : d.ok
    ? `✓ No broken connections compared with ${against}.`
    : `✗ ${d.breaks.length} connection${d.breaks.length > 1 ? "s" : ""} broken compared with ${against}.`);
  out.push(`  checked ${d.checked.frontendCalls} frontend calls against ${d.checked.endpoints} endpoints`);
  list("Broken by this change", d.breaks, "✗");
  list("Not sure, please check", d.unsure, "?");
  const e = d.endpoints;
  if (e.added.length || e.removed.length || e.renamed.length) {
    out.push("", "Routes changed:");
    for (const r of e.renamed) out.push(`  ~ ${r.from} → ${r.to}`);
    for (const r of e.removed) out.push(`  - ${r}`);
    for (const r of e.added) out.push(`  + ${r}`);
  }
  if (d.fixed.length) out.push("", `Fixed by this change (${d.fixed.length}):`, ...d.fixed.map((x) => `  ✓ ${x}`));
  list("Already broken before this change", d.preExisting, "·", 5);
  return out.join("\n");
}

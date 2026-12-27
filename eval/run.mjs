#!/usr/bin/env node
/**
 * Runs flowtrace on real open-source projects and checks the answers.
 *
 *   npm run build && npm run eval                 all projects, at the commits in projects.json
 *   npm run eval -- plane juice-shop              only these
 *   npm run eval -- --latest                      their newest commit: finds new patterns, so counts may differ
 *   npm run eval -- --update                      accept the current numbers as the new baseline
 *
 * The projects are only read, never installed or run. Clones are kept in $FLOWTRACE_EVAL_DIR (default: a temp folder).
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "..", "dist");
if (!existsSync(dist)) { console.error("Run `npm run build` first."); process.exit(2); }
const { indexBackend, indexFrontendOnly } = await import(`${dist}/indexers/project.js`);
const { indexFrontend } = await import(`${dist}/indexers/frontend.js`);
const { linkCalls, isDrift } = await import(`${dist}/trace/flow.js`);
const { buildDiagramModel } = await import(`${dist}/render/mermaid.js`);
const { verifyChange } = await import(`${dist}/trace/verify.js`);

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const only = args.filter((a) => !a.startsWith("--"));
const latest = flag("--latest"), update = flag("--update");
const file = path.join(here, "projects.json");
const all = JSON.parse(readFileSync(file, "utf8"));
const unknown = only.filter((n) => !all.some((p) => p.name === n));
if (unknown.length) { console.error(`Unknown project: ${unknown.join(", ")}. Known: ${all.map((p) => p.name).join(", ")}`); process.exit(2); }
if (latest && update) { console.error("--update records the pinned commits; it can't be combined with --latest."); process.exit(2); }

const store = process.env.FLOWTRACE_EVAL_DIR ?? path.join(os.tmpdir(), "flowtrace-eval");
mkdirSync(store, { recursive: true });
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });

/** What a reply may cost (the server's own cap is 16,000 characters) and how long clients wait. */
const MAX_REPLY = 17_000, MAX_SECONDS = 60, MAX_MAP_CHARS = 50_000, MAX_MODEL_SECONDS = 10;
const COUNTS = ["endpoints", "calls", "matched", "problems"];

function checkout(p) {
  const dir = path.join(store, p.name);
  if (!existsSync(path.join(dir, ".git"))) { mkdirSync(dir, { recursive: true }); git(dir, "init", "-q"); git(dir, "remote", "add", "origin", `https://github.com/${p.repo}`); }
  const want = latest ? "HEAD" : p.commit;
  let have = "";
  try { have = git(dir, "rev-parse", "HEAD").trim(); } catch { /* empty clone */ }
  if (latest || have !== p.commit) { git(dir, "fetch", "-q", "--depth", "1", "origin", want); git(dir, "checkout", "-q", "--force", "FETCH_HEAD"); }
  clean(dir);
  return dir;
}
const clean = (dir) => { git(dir, "checkout", "-q", "HEAD", "--", "."); git(dir, "clean", "-fdq"); };

async function evaluate(p) {
  const start = Date.now(), step = (s) => process.env.FLOWTRACE_EVAL_DEBUG && console.error(`  ${p.name} ${s} +${Math.round((Date.now() - start) / 1000)} s`);
  const fails = [], notes = [];
  const dir = checkout(p);
  step("cloned");
  const fd = path.join(dir, p.frontend), bd = path.join(dir, p.backend);
  const be = await indexBackend(bd);
  const fe = fd === bd ? await indexFrontend(fd, { exclude: be.files ?? [] }) : await indexFrontendOnly(fd);
  const links = linkCalls(fe, be);
  const got = { endpoints: be.endpoints.length, calls: links.length, matched: links.filter((l) => l.status === "matched").length, problems: links.filter(isDrift).length };

  // 1. the same answers as last time, or better
  if (latest) {
    for (const k of ["endpoints", "matched"]) if (got[k] < p.expect[k] * 0.7) fails.push(`${k} fell from ${p.expect[k]} to ${got[k]} on the newest commit`);
  } else if (!update) for (const k of COUNTS) {
    if (got[k] === p.expect[k]) continue;
    const worse = k === "problems" ? got[k] > p.expect[k] : got[k] < p.expect[k];
    (worse ? fails : notes).push(`${k}: ${p.expect[k]} → ${got[k]}`);
  }
  if (new Set(fe.apiCalls.map((c) => c.id)).size !== fe.apiCalls.length) fails.push("two calls share an id");

  step("indexed");
  // 2. diagrams that a browser can draw
  const t = performance.now();
  const model = buildDiagramModel(p.name, fe, be);
  const took = (performance.now() - t) / 1000;
  if (took > MAX_MODEL_SECONDS) fails.push(`diagram took ${took.toFixed(1)} s to build`);
  for (const d of [{ name: "app map", mermaid: model.map }, ...model.areas.map((a) => ({ name: `area ${a.name}`, mermaid: a.map })), ...model.screens, ...model.endpoints.map((e) => ({ name: e.id, mermaid: e.mermaid }))])
    if (d.mermaid.length > MAX_MAP_CHARS) fails.push(`${d.name}: diagram source is ${d.mermaid.length} characters`);

  // 3. what an agent sees: small replies, in time
  const mcp = await throughMcp(fd, bd, path.join(store, `${p.name}.html`));
  for (const r of mcp) {
    if (r.error) fails.push(`${r.tool}: ${r.error}`);
    if (r.chars > MAX_REPLY) fails.push(`${r.tool} returned ${r.chars} characters`);
  }

  step("mcp");
  // 4. break routes on purpose; verify_change has to name every call that used them, and nothing else
  const broke = await breakRoutes(p, dir, fd, bd, be, links, fails);
  step("broke");
  return { name: p.name, framework: be.framework, got, fails, notes, broke, slowest: Math.max(...mcp.map((r) => r.seconds)), largest: Math.max(...mcp.map((r) => r.chars)), areas: model.areas.length };
}

async function throughMcp(frontend, backend, out) {
  const client = new Client({ name: "eval", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(dist, "mcp", "server.js")], stderr: "ignore" }));
  const res = [];
  try {
    for (const [tool, a] of [["render_diagram", { frontend, backend, out }], ["list_endpoints", { backend }], ["list_endpoints", { backend, limit: 500 }], ["list_api_calls", { frontend, backend }], ["list_api_calls", { frontend, backend, limit: 500, show_unused: true }]]) {
      const t = performance.now();
      let chars = 0, error;
      try { const r = await client.callTool({ name: tool, arguments: a }, undefined, { timeout: MAX_SECONDS * 1000 }); chars = r.content[0].text.length; if (r.isError) error = r.content[0].text.slice(0, 200); }
      catch (e) { error = e.message; }
      res.push({ tool, chars, error, seconds: (performance.now() - t) / 1000 });
    }
  } finally { await client.close(); }
  return res;
}

async function breakRoutes(p, dir, fd, bd, be, links, fails) {
  const at = (l) => `${l.call.loc.file}:${l.call.loc.line}`;
  const used = links.filter((l) => l.endpoint && l.endpoint.source !== "library");
  let tried = 0, caught = 0;
  for (const m of mutations(p, bd, be, used)) {
    if (tried >= p.breaks) break;
    if (!m.apply()) continue;
    tried++;
    const t0 = Date.now();
    try {
      const { diff } = await verifyChange({ frontend: fd, backend: bd });
      const named = new Set(diff.breaks.map((b) => b.at));
      // a call whose verb is only known at run time may keep working through another verb
      const must = m.hit.filter((l) => l.status === "matched" && l.call.method !== "UNKNOWN").map(at), may = new Set(m.hit.map(at));
      const missed = must.filter((x) => !named.has(x)), extra = [...named].filter((x) => !may.has(x));
      if (missed.length || extra.length) fails.push(`renamed ${m.what}: ${[missed.length && `missed ${missed.slice(0, 3).join(", ")}`, extra.length && `wrongly blamed ${extra.slice(0, 3).join(", ")}`].filter(Boolean).join("; ")}`);
      else caught++;
      if (process.env.FLOWTRACE_EVAL_DEBUG) console.error(`    ${m.what} ${Math.round((Date.now() - t0) / 1000)} s`);
    } finally { clean(dir); }
  }
  if (tried < p.breaks) fails.push(`only found ${tried} of ${p.breaks} routes to break`);
  // and a harmless edit must stay quiet
  const nodes = new Map(be.nodes.map((n) => [n.id, n]));
  const quiet = used.map((l) => l.endpoint.handler?.loc?.file ?? nodes.get(`endpoint:${l.endpoint.id}`)?.loc?.file).find((x) => x && existsSync(path.join(bd, x)));
  if (!quiet) { fails.push("no handler file to edit"); return `${caught}/${tried}`; }
  const f = path.join(bd, quiet);
  try {
    writeFileSync(f, `${f.endsWith(".py") ? "#" : "//"} a comment\n${readFileSync(f, "utf8")}`);
    const { diff } = await verifyChange({ frontend: fd, backend: bd });
    if (diff.breaks.length) fails.push(`a comment in ${path.relative(bd, f)} was reported as ${diff.breaks.length} broken connection(s)`);
  } finally { clean(dir); }
  return `${caught}/${tried}`;
}

/** Ways to rename a word that is used by a handful of calls, spread over the project. */
function* mutations(p, bd, be, used) {
  const words = new Map();
  for (const l of used) for (const s of new Set(l.endpoint.path.split("/"))) if (/^[a-z][a-zA-Z-]{5,}$/.test(s)) words.set(s, [...(words.get(s) ?? []), l]);
  const list = [...words].filter(([, ls]) => ls.length <= 8 && ls.some((l) => l.call.method !== "UNKNOWN" && l.status === "matched")).sort(([a], [b]) => a.localeCompare(b));
  const step = Math.max(1, Math.floor(list.length / (p.breaks * 2)));
  for (let start = 0; start < step; start++) for (let i = start; i < list.length; i += step) {
    const [word, hit] = list[i];
    if (be.framework === "next") {
      // the folder is the route
      const files = [...new Set(hit.map((l) => be.nodes.find((n) => n.id === `endpoint:${l.endpoint.id}`)?.loc?.file).filter(Boolean))];
      const dirs = new Set(files.map((f) => { const s = f.split("/"), k = s.lastIndexOf(word); return k > 0 ? s.slice(0, k + 1).join("/") : ""; }));
      if (dirs.size !== 1 || dirs.has("")) continue;
      const d = path.join(bd, [...dirs][0]);
      yield { what: `/${word}`, hit, apply: () => { renameSync(d, `${d}-renamed`); return true; } };
    } else {
      yield { what: `/${word}`, hit, apply: () => {
        const src = git(bd, "ls-files", "-z", "--", ".").split("\0").filter((f) => (be.framework === "django" ? /urls.*\.py$|\/api\.py$/ : be.framework === "spring" ? /(Controller|Resource)\.java$/ : /^(?!frontend).*\.[jt]s$/).test(f) && !/(^|\/)tests?\//.test(f));
        const re = new RegExp(`(["'\`/])${word}(?=[/"'\`{])`, "g");
        let n = 0;
        for (const f of src) { const abs = path.join(bd, f), s = readFileSync(abs, "utf8"); if (re.test(s)) { n++; writeFileSync(abs, s.replace(re, `$1${word}-renamed`)); } }
        return n > 0;
      } };
    }
  }
}

/* ---------------- run ---------------- */

const rows = [];
for (const p of all.filter((x) => !only.length || only.includes(x.name))) {
  const t = Date.now();
  let r;
  try { r = await evaluate(p); } catch (e) { r = { name: p.name, fails: [`crashed: ${e.stack?.split("\n").slice(0, 3).join(" ") ?? e}`], notes: [] }; }
  rows.push(r);
  if (update && r.got) p.expect = r.got;
  console.log(`${r.fails.length ? "✗" : "✓"} ${r.name}  ${r.got ? `${r.got.endpoints} endpoints, ${r.got.matched}/${r.got.calls} calls matched, ${r.got.problems} problems, breaks caught ${r.broke}, slowest reply ${r.slowest.toFixed(1)} s, largest ${r.largest} chars` : ""}  (${Math.round((Date.now() - t) / 1000)} s)`);
  for (const f of r.fails) console.log(`    ✗ ${f}`);
  for (const n of r.notes) console.log(`    + ${n} (better; run with --update to keep it)`);
}
if (update) writeFileSync(file, JSON.stringify(all, null, 2) + "\n");

if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/</g, "&lt;");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`### ${latest ? "Newest commits" : "Pinned commits"}`, "", "| | Project | Endpoints | Calls matched | Problems | Breaks caught | Slowest reply | Notes |", "|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.fails.length ? "❌" : "✅"} | ${r.name} | ${r.got?.endpoints ?? ""} | ${r.got ? `${r.got.matched}/${r.got.calls}` : ""} | ${r.got?.problems ?? ""} | ${r.broke ?? ""} | ${r.slowest ? `${r.slowest.toFixed(1)} s` : ""} | ${cell([...r.fails, ...r.notes].join("; "))} |`), ""].join("\n") + "\n");
}
const bad = rows.filter((r) => r.fails.length);
console.log(bad.length ? `\n${bad.length} of ${rows.length} projects failed: ${bad.map((r) => r.name).join(", ")}` : `\nAll ${rows.length} projects passed.`);
process.exit(bad.length ? 1 : 0);

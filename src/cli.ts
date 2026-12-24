#!/usr/bin/env node
import { Command } from "commander";
import { loadGraph } from "./graph/store.js";
import { matchEndpoint, traceEndpoint, renderTraceText } from "./trace/backend.js";
import { endpointSequence, flowSequence, buildDiagramModel } from "./render/mermaid.js";
import { renderDiagramHtml, renderDiagramMarkdown } from "./render/html.js";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { BACKENDS } from "./indexers/detect.js";
import { indexFrontendOnly, indexProject } from "./indexers/project.js";
import { loadFrontend, saveFrontend } from "./graph/store.js";
import type { FlowGraph } from "./graph/types.js";
import type { FrontendIndex } from "./indexers/frontend.js";
import { VERSION } from "./version.js";
import { nothingToCompare, renderDiff, wiringProblems } from "./trace/diff.js";
import { verifyChange } from "./trace/verify.js";
import { isDrift, linkCalls, unusedEndpoints, renderLinks, traceFlow, renderFlowText } from "./trace/flow.js";

const program = new Command();
program.name("flowtrace").description("Trace how a frontend talks to the backend.").version(VERSION);

program
  .command("index")
  .argument("<project>", "path to a backend (Spring Boot / Express / Django), a frontend, or a repo with both")
  .description("Parse a project and write its index to <project>/.flowtrace/")
  .action(async (project: string) => {
    const t0 = Date.now();
    const res = await indexProject(project);
    console.log(`Indexed ${project} in ${Date.now() - t0} ms`);
    if (res.backend) {
      const g = res.backend;
      const bySource = g.endpoints.reduce<Record<string, number>>((a, e) => ((a[e.source] = (a[e.source] ?? 0) + 1), a), {});
      console.log(`  backend [${g.framework}]: ${g.endpoints.length} endpoints ${JSON.stringify(bySource)}, ${g.nodes.filter((n) => n.kind === "table").length} tables`);
      for (const w of g.warnings.slice(0, 20)) console.log(`    ⚠ ${w}`);
      if (g.warnings.length > 20) console.log(`    … ${g.warnings.length - 20} more in graph.json`);
    }
    if (res.frontend) {
      const ix = res.frontend;
      console.log(`  frontend [${ix.framework.join(", ") || "js/ts"}]: ${ix.apiCalls.length} api calls, ${ix.units.filter((u) => u.kind === "component").length} components`);
      for (const [k, v] of Object.entries(ix.env)) console.log(`    base url: ${k} = ${v}`);
      for (const w of ix.warnings.slice(0, 10)) console.log(`    ⚠ ${w}`);
    }
    for (const f of res.files) console.log(`  → ${f}`);
  });

program
  .command("endpoints")
  .argument("<backend>", "backend project path")
  .option("-f, --filter <text>", "only paths/handlers containing text")
  .option("--cached", "reuse the existing .flowtrace/ index")
  .action(async (backend: string, opts: { filter?: string; cached?: boolean }) => {
    const g = await backendOf(backend, opts.cached);
    const f = opts.filter?.toLowerCase();
    for (const e of g.endpoints) {
      const h = e.handler ? `${e.handler.className}.${e.handler.method}` : "?";
      if (f && !`${e.path} ${h}`.toLowerCase().includes(f)) continue;
      console.log(`${e.method.padEnd(6)} ${e.path.padEnd(48)} → ${h}${e.responseType ? `  : ${e.responseType}` : ""}`);
    }
  });

program
  .command("match")
  .argument("<backend>", "backend project path")
  .argument("<url>", "URL as written in frontend code, e.g. '/api/owners/${id}'")
  .option("-m, --method <method>", "HTTP method")
  .option("--cached", "reuse the existing .flowtrace/ index")
  .action(async (backend: string, url: string, opts: { method?: string; cached?: boolean }) => {
    const g = await backendOf(backend, opts.cached);
    const ms = matchEndpoint(g, url, opts.method);
    if (!ms.length) return console.log("No matching endpoint.");
    for (const m of ms.slice(0, 5)) console.log(`${m.score.toFixed(2)}  ${m.endpoint.id}   (${m.reason})`);
  });

program
  .command("trace")
  .argument("<backend>", "backend project path")
  .argument("<url>", "endpoint path or frontend URL")
  .option("-m, --method <method>", "HTTP method", undefined)
  .option("--mermaid", "print a Mermaid sequence diagram")
  .option("--cached", "reuse the existing .flowtrace/ index")
  .action(async (backend: string, url: string, opts: { method?: string; mermaid?: boolean; cached?: boolean }) => {
    const g = await backendOf(backend, opts.cached);
    const [best, ...rest] = matchEndpoint(g, url, opts.method);
    if (!best) return console.log("No matching endpoint.");
    if (rest.length && rest[0].score === best.score && rest[0].endpoint.method !== best.endpoint.method) {
      console.log(`(also matches ${rest.filter((r) => r.score === best.score).map((r) => r.endpoint.method).join(", ")} — pass --method)\n`);
    }
    const t = traceEndpoint(g, best.endpoint.id);
    console.log(opts.mermaid ? endpointSequence(t) : renderTraceText(t));
  });

/* ---------- loading: index fresh by default (fast), or reuse .flowtrace/ with --cached ---------- */

async function backendOf(dir: string, cached?: boolean): Promise<FlowGraph> {
  if (cached) { try { return await loadGraph(dir); } catch { /* fall through */ } }
  const res = await indexProject(dir);
  if (!res.backend) throw new Error(`No backend (${BACKENDS}) found in ${dir}`);
  return res.backend;
}

async function frontendOf(dir: string, cached?: boolean): Promise<FrontendIndex> {
  if (cached) { try { return await loadFrontend(dir); } catch { /* fall through */ } }
  const fe = await indexFrontendOnly(dir);
  await saveFrontend(fe);
  return fe;
}

/** One path = frontend and backend live in the same repo. */
async function pair(a: string, b: string | undefined, cached?: boolean): Promise<[FrontendIndex, FlowGraph]> {
  if (!b || b === a) {
    if (cached) { try { return [await loadFrontend(a), await loadGraph(a)]; } catch { /* fall through */ } }
    const res = await indexProject(a);
    if (!res.frontend) throw new Error(`No frontend found in ${a}. Pass the backend as a second path: flowtrace <cmd> <frontend> <backend>`);
    if (!res.backend) throw new Error(`No backend found in ${a}. Pass it as a second path: flowtrace <cmd> <frontend> <backend>`);
    return [res.frontend, res.backend];
  }
  return Promise.all([frontendOf(a, cached), backendOf(b, cached)]);
}

program
  .command("calls")
  .argument("<frontend>", "frontend path (or a repo with both sides)")
  .argument("[backend]", "backend path, if it's a different repo")
  .option("--unmatched", "only show calls with no or ambiguous backend match")
  .option("--cached", "reuse the existing .flowtrace/ index instead of re-indexing")
  .description("Every frontend API call and the backend endpoint it hits; plus endpoints no one calls")
  .action(async (frontend: string, backend: string | undefined, opts: { unmatched?: boolean; cached?: boolean }) => {
    const [fe, be] = await pair(frontend, backend, opts.cached);
    const links = linkCalls(fe, be);
    console.log(renderLinks(links, unusedEndpoints(links, be), { onlyProblems: opts.unmatched }));
  });

program
  .command("flow")
  .argument("<frontend>", "frontend path (or a repo with both sides)")
  .argument("<backendOrStart>", "backend path, or the start point if frontend and backend share a repo")
  .argument("[start]", "component / function / class name, file path, or file:line")
  .option("--mermaid", "print a Mermaid sequence diagram")
  .option("--no-backend", "stop at the endpoint, don't expand backend internals")
  .option("--cached", "reuse the existing .flowtrace/ index instead of re-indexing")
  .description("Full round trip: component → service → HTTP call → endpoint → services → tables")
  .action(async (frontend: string, second: string, third: string | undefined, opts: { mermaid?: boolean; backend: boolean; cached?: boolean }) => {
    const [backendDir, start] = third === undefined ? [undefined, second] : [second, third];
    const [fe, be] = await pair(frontend, backendDir, opts.cached);
    const flow = traceFlow(fe, be, start);
    console.log(opts.mermaid ? flowSequence(flow) : renderFlowText(flow, { backend: opts.backend }));
  });

program
  .command("check")
  .argument("<project>", "frontend path, backend path, or a repo with both")
  .argument("[backend]", "backend path, if the frontend lives in a different repo")
  .option("--json", "machine-readable output")
  .option("--warn-only", "report problems but always exit 0")
  .description("CI gate: fail (exit 1) on frontend calls with no backend route and on broken backend wiring")
  .action(async (project: string, backend: string | undefined, opts: { json?: boolean; warnOnly?: boolean }) => {
    const res = backend ? { frontend: await frontendOf(project), backend: await backendOf(backend) } : await indexProject(project);
    const be = res.backend;
    const fe = res.frontend;
    const wiring = wiringProblems(be);
    const links = fe && be ? linkCalls(fe, be) : [];
    const drift = links.filter(isDrift);
    const skipped = links.filter((l) => l.unsure);
    const unread = [...(be?.warnings ?? []), ...(fe?.warnings ?? [])].filter((w) => w.startsWith("parse failed"));
    const empty = nothingToCompare({ backend: be, frontend: fe }, links.length)
      ?? (links.length && skipped.length === links.length ? `all ${links.length} frontend calls go to third-party or unknown URLs` : undefined);
    // a gate that looked at nothing must not be green
    const ok = !wiring.length && !drift.length && !unread.length && !empty;
    if (opts.json) {
      console.log(JSON.stringify({
        ok, backend: be?.framework, endpoints: be?.endpoints.length ?? 0, frontendCalls: links.length,
        ...(empty && { empty }), unread, wiring, notChecked: skipped.map((l) => ({ method: l.call.method, url: l.call.url, at: `${l.call.loc.file}:${l.call.loc.line}`, reason: l.unsure })), drift: drift.map((l) => ({ method: l.call.method, url: l.call.url, at: `${l.call.loc.file}:${l.call.loc.line}`, status: l.status, reason: l.note ?? l.alternatives?.join(" | ") })),
      }, null, 2));
    } else {
      const parts = [be && `${be.framework}: ${be.endpoints.length} endpoints`, fe && be && `${links.length} frontend calls${skipped.length ? ` (${links.length - skipped.length} checked)` : ""}`].filter(Boolean);
      console.log(`flowtrace check — ${parts.join(", ") || "no backend found"}`);
      for (const w of wiring) console.log(`  ✗ wiring: ${w}`);
      for (const l of drift) console.log(`  ✗ ${l.call.method} ${l.call.url}  (${l.call.loc.file}:${l.call.loc.line})\n      ${l.note ?? `ambiguous: ${l.alternatives?.join(" | ")}`}`);
      for (const w of unread) console.log(`  ✗ ${w}`);
      if (skipped.length) console.log(`  ? ${skipped.length} call${skipped.length > 1 ? "s" : ""} not checked (third-party, static files, or a URL only known at run time): ${[...new Set(skipped.map((l) => l.call.url))].slice(0, 3).join(", ")}${skipped.length > 3 ? ", …" : ""}`);
      if (empty) console.log(`  ✗ nothing was checked: ${empty}`);
      else console.log(ok ? "  ✓ no problems" : `  ${wiring.length + drift.length + unread.length} problem(s)`);
    }
    if (!ok && !opts.warnOnly) process.exitCode = 1;
  });

program
  .command("diff")
  .argument("<project>", "frontend path, or a repo with both sides")
  .argument("[backend]", "backend path, if it's a different folder or repo")
  .option("-b, --base <ref>", "git revision to compare with, e.g. main or origin/main", "HEAD")
  .option("--backend-base <ref>", "revision for the backend, when it is a separate repo")
  .option("--json", "machine-readable output")
  .option("--warn-only", "report problems but always exit 0")
  .description("What did my change break? Compares the code now with a git revision; exit 1 only on NEW problems")
  .action(async (project: string, backend: string | undefined, opts: { base: string; backendBase?: string; json?: boolean; warnOnly?: boolean }) => {
    const r = await verifyChange({ frontend: project, backend: backend ?? project, base: opts.base, backendBase: opts.backendBase });
    if (opts.json) console.log(JSON.stringify({ against: r.against, changed: r.changed, ...r.diff }, null, 2));
    else {
      console.log(renderDiff(r.diff, r.against));
      if (!r.changed) console.log(`\nNothing has changed since ${r.against}. Use --base to compare with an older revision.`);
    }
    if (!r.diff.ok && !opts.warnOnly) process.exitCode = 1;
  });

program
  .command("diagram")
  .argument("<project>", "frontend path, backend path, or a repo with both")
  .argument("[backend]", "backend path, if the frontend lives in a different repo")
  .option("-o, --out <file>", "output file: .html (interactive page) or .md (Mermaid markdown for GitHub)")
  .description("Write diagrams: an app map (screens → endpoints → tables) plus a sequence diagram per screen and endpoint")
  .action(async (project: string, backend: string | undefined, opts: { out?: string }) => {
    const res = backend ? { frontend: await frontendOf(project), backend: await backendOf(backend) } : await indexProject(project);
    if (!res.backend && !res.frontend) throw new Error(`Nothing to draw in ${project}`);
    const name = path.basename(path.resolve(project));
    const model = buildDiagramModel(name, res.frontend, res.backend);
    const out = opts.out ?? `flowtrace-${name.replace(/[^\w.-]+/g, "-").replace(/^-+/, "")}.html`;
    const md = /\.(md|markdown)$/i.test(out);
    await writeFile(out, md ? renderDiagramMarkdown(model) : renderDiagramHtml(model));
    console.log(`Wrote ${out}: app map, ${model.screens.length} screen diagrams, ${model.endpoints.length} endpoint diagrams, ${model.problems.length} problem(s)`);
    if (!md) console.log(`Open it in a browser (diagrams load Mermaid from cdn.jsdelivr.net).`);
  });

program.parseAsync().catch((e) => { console.error(e.message); process.exit(1); });

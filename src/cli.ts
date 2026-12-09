#!/usr/bin/env node
import { Command } from "commander";
import { indexSpringBackend } from "./indexers/spring.js";
import { loadGraph, saveGraph } from "./graph/store.js";
import { matchEndpoint, traceEndpoint, renderTraceText, renderTraceMermaid } from "./trace/backend.js";
import { indexFrontend } from "./indexers/frontend.js";
import { detectSide } from "./indexers/detect.js";
import { loadFrontend, saveFrontend } from "./graph/store.js";
import { linkCalls, unusedEndpoints, renderLinks, traceFlow, renderFlowText, renderFlowMermaid } from "./trace/flow.js";

const program = new Command();
program.name("flowtrace").description("Trace how a frontend talks to the backend.").version("0.3.0");

program
  .command("index")
  .argument("<project>", "path to a Spring Boot backend or a JS/TS frontend")
  .description("Parse a project and write its index to <project>/.flowtrace/")
  .action(async (backend: string) => {
    const t0 = Date.now();
    if (detectSide(backend) === "frontend") {
      const ix = await indexFrontend(backend);
      const file = await saveFrontend(ix);
      console.log(`Indexed frontend ${ix.root} in ${Date.now() - t0} ms  [${ix.framework.join(", ") || "plain js/ts"}]`);
      console.log(`  api calls: ${ix.apiCalls.length}  units: ${ix.units.length} (${ix.units.filter((u) => u.kind === "component").length} components)`);
      for (const [k, v] of Object.entries(ix.env)) console.log(`  base url: ${k} = ${v}`);
      for (const w of ix.warnings.slice(0, 15)) console.log(`  warning: ${w}`);
      console.log(`  → ${file}`);
      return;
    }
    const g = await indexSpringBackend(backend);
    const file = await saveGraph(g);
    const bySource = g.endpoints.reduce<Record<string, number>>((a, e) => ((a[e.source] = (a[e.source] ?? 0) + 1), a), {});
    console.log(`Indexed ${g.root} in ${Date.now() - t0} ms`);
    console.log(`  endpoints: ${g.endpoints.length}  ${JSON.stringify(bySource)}`);
    console.log(`  nodes: ${g.nodes.length}  edges: ${g.edges.length}`);
    if (g.warnings.length) {
      console.log(`  warnings (${g.warnings.length}):`);
      for (const w of g.warnings.slice(0, 15)) console.log(`    - ${w}`);
      if (g.warnings.length > 15) console.log(`    … ${g.warnings.length - 15} more in graph.json`);
    }
    console.log(`  → ${file}`);
  });

program
  .command("endpoints")
  .argument("<backend>", "indexed project path")
  .option("-f, --filter <text>", "only paths/handlers containing text")
  .action(async (backend: string, opts: { filter?: string }) => {
    const g = await loadGraph(backend);
    const f = opts.filter?.toLowerCase();
    for (const e of g.endpoints) {
      const h = e.handler ? `${e.handler.className}.${e.handler.method}` : "?";
      if (f && !`${e.path} ${h}`.toLowerCase().includes(f)) continue;
      console.log(`${e.method.padEnd(6)} ${e.path.padEnd(48)} → ${h}${e.responseType ? `  : ${e.responseType}` : ""}`);
    }
  });

program
  .command("match")
  .argument("<backend>", "indexed project path")
  .argument("<url>", "URL as written in frontend code, e.g. '/api/owners/${id}'")
  .option("-m, --method <method>", "HTTP method")
  .action(async (backend: string, url: string, opts: { method?: string }) => {
    const g = await loadGraph(backend);
    const ms = matchEndpoint(g, url, opts.method);
    if (!ms.length) return console.log("No matching endpoint.");
    for (const m of ms.slice(0, 5)) console.log(`${m.score.toFixed(2)}  ${m.endpoint.id}   (${m.reason})`);
  });

program
  .command("trace")
  .argument("<backend>", "indexed project path")
  .argument("<url>", "endpoint path or frontend URL")
  .option("-m, --method <method>", "HTTP method", undefined)
  .option("--mermaid", "print a Mermaid sequence diagram")
  .action(async (backend: string, url: string, opts: { method?: string; mermaid?: boolean }) => {
    const g = await loadGraph(backend);
    const [best, ...rest] = matchEndpoint(g, url, opts.method);
    if (!best) return console.log("No matching endpoint.");
    if (rest.length && rest[0].score === best.score && rest[0].endpoint.method !== best.endpoint.method) {
      console.log(`(also matches ${rest.filter((r) => r.score === best.score).map((r) => r.endpoint.method).join(", ")} — pass --method)\n`);
    }
    const t = traceEndpoint(g, best.endpoint.id);
    console.log(opts.mermaid ? renderTraceMermaid(t) : renderTraceText(t));
  });

program
  .command("calls")
  .argument("<frontend>", "indexed frontend path")
  .argument("<backend>", "indexed backend path")
  .option("--unmatched", "only show calls with no or ambiguous backend match")
  .description("Every frontend API call and the backend endpoint it hits; plus endpoints no one calls")
  .action(async (frontend: string, backend: string, opts: { unmatched?: boolean }) => {
    const [fe, be] = await Promise.all([loadFrontend(frontend), loadGraph(backend)]);
    let links = linkCalls(fe, be);
    const unused = unusedEndpoints(links, be);
    if (opts.unmatched) links = links.filter((l) => l.status !== "matched");
    console.log(renderLinks(links, unused));
  });

program
  .command("flow")
  .argument("<frontend>", "indexed frontend path")
  .argument("<backend>", "indexed backend path")
  .argument("<start>", "component / function / class name, file path, or file:line")
  .option("--mermaid", "print a Mermaid sequence diagram")
  .option("--no-backend", "stop at the endpoint, don't expand backend internals")
  .description("Full round trip: component → service → HTTP call → endpoint → services → tables")
  .action(async (frontend: string, backend: string, start: string, opts: { mermaid?: boolean; backend: boolean }) => {
    const [fe, be] = await Promise.all([loadFrontend(frontend), loadGraph(backend)]);
    const flow = traceFlow(fe, be, start);
    console.log(opts.mermaid ? renderFlowMermaid(flow) : renderFlowText(flow, { backend: opts.backend }));
  });

program.parseAsync().catch((e) => { console.error(e.message); process.exit(1); });

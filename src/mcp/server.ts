#!/usr/bin/env node
/**
 * flowtrace MCP server (stdio).
 *
 * Gives a coding agent (Claude Code, Cursor, …) structured answers about how
 * the backend serves a request, so it explains flows from the real graph
 * instead of guessing.
 *
 *   claude mcp add flowtrace -- npx -y flowtrace-mcp
 *
 * With arguments it behaves as the CLI, so `npx flowtrace-mcp check .` works too.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { indexBackend, indexFrontendOnly } from "../indexers/project.js";
import { detectProject } from "../indexers/detect.js";
import { saveGraph } from "../graph/store.js";
import { matchEndpoint, traceEndpoint, renderTraceText } from "../trace/backend.js";
import { endpointSequence, flowSequence, buildDiagramModel } from "../render/mermaid.js";
import { renderDiagramHtml } from "../render/html.js";
import { stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { listFiles } from "../indexers/files.js";
import path from "node:path";
import type { FlowGraph } from "../graph/types.js";
import { indexFrontend, type FrontendIndex } from "../indexers/frontend.js";
import { saveFrontend } from "../graph/store.js";
import { linkCalls, unusedEndpoints, renderLinks, traceFlow, renderFlowText } from "../trace/flow.js";

import { renderDiff } from "../trace/diff.js";
import { verifyChange } from "../trace/verify.js";
import { VERSION } from "../version.js";

const server = new McpServer({ name: "flowtrace", version: VERSION });

/**
 * Agents edit files between calls, so an index is only reused while the files it came from are
 * unchanged. (Indexes on disk are ignored here: they may be from another day or branch.)
 */
async function fingerprint(root: string): Promise<string> {
  const h = createHash("sha1");
  for (const f of await listFiles(root)) {
    try { const s = await stat(path.join(root, f)); h.update(`${f}\0${s.size}\0${s.mtimeMs}\n`); } catch { /* dead symlink, or just deleted */ }
  }
  return h.digest("hex");
}
function freshCache<T>(build: (root: string) => Promise<T>) {
  const held = new Map<string, { print: string; value: Promise<T> }>();
  return async (dir: string): Promise<T> => {
    const root = path.resolve(dir);
    if (!existsSync(root)) throw new Error(`${root} does not exist. Pass an absolute path.`);
    const print = await fingerprint(root);
    const hit = held.get(root);
    if (hit?.print === print) return hit.value;
    const value = build(root);
    held.set(root, { print, value });
    value.catch(() => held.delete(root)); // don't remember failures
    return value;
  };
}
const graphFor = freshCache<FlowGraph>(async (root) => { const g = await indexBackend(root); await saveGraph(g); return g; });
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const backendArg = z.string().describe("Absolute path to the backend project root (Spring Boot, Express, Django, or a Next.js app with API routes)");

server.registerTool(
  "index_backend",
  {
    description: "Parse a backend — Spring Boot (controllers, OpenAPI, services, JPA, SQL), Express (routers, middleware, Mongoose/Sequelize/Prisma/SQL) or Django/DRF (urls, ViewSets, models) — and cache the graph. Warnings include broken wiring (unmounted routers, never-included urls.py, missing requires). Optional: the other tools index on demand and notice edits by themselves.",
    inputSchema: { backend: backendArg },
  },
  async ({ backend }) => {
    const g = await graphFor(backend);
    return text(`Indexed ${g.framework} backend: ${g.endpoints.length} endpoints, ${g.nodes.length} nodes, ${g.edges.length} edges.` +
      (g.warnings.length ? `\nWarnings:\n- ${g.warnings.slice(0, 20).join("\n- ")}` : ""));
  },
);

server.registerTool(
  "list_endpoints",
  {
    description: "List the backend's HTTP endpoints with handler method and response type. Optional text filter on path or handler.",
    inputSchema: { backend: backendArg, filter: z.string().optional() },
  },
  async ({ backend, filter }) => {
    const g = await graphFor(backend);
    const f = filter?.toLowerCase();
    const rows = g.endpoints
      .filter((e) => !f || `${e.path} ${e.handler?.className}.${e.handler?.method}`.toLowerCase().includes(f))
      .map((e) => `${e.method} ${e.path} → ${e.handler ? `${e.handler.className}.${e.handler.method}` : "?"}${e.responseType ? ` : ${e.responseType}` : ""}`);
    return text(rows.join("\n") || "No endpoints match.");
  },
);

server.registerTool(
  "find_endpoint",
  {
    description: "Given a URL as written in frontend code (e.g. `${API}/owners/${id}`, '/api/owners/12'), return the backend endpoint(s) it hits, with a match score.",
    inputSchema: { backend: backendArg, url: z.string(), method: z.string().optional() },
  },
  async ({ backend, url, method }) => {
    const g = await graphFor(backend);
    const ms = matchEndpoint(g, url, method).slice(0, 5);
    if (!ms.length) return text(`No endpoint matches ${method ?? ""} ${url}. Use list_endpoints to see what exists.`);
    return text(ms.map((m) => `${m.score.toFixed(2)}  ${m.endpoint.id}  (${m.reason})`).join("\n"));
  },
);

server.registerTool(
  "trace_endpoint",
  {
    description: "Explain what the backend does for a request: controller → services → repositories → entities/tables, plus params, security, request/response DTO fields and source locations. Accepts an endpoint path or a frontend-style URL.",
    inputSchema: {
      backend: backendArg,
      url: z.string().describe("Endpoint path or frontend URL"),
      method: z.string().optional().describe("HTTP method; strongly recommended"),
      format: z.enum(["text", "mermaid", "both"]).optional(),
    },
  },
  async ({ backend, url, method, format }) => {
    const g = await graphFor(backend);
    const [best] = matchEndpoint(g, url, method);
    if (!best) return text(`No endpoint matches ${method ?? ""} ${url}.`);
    const t = traceEndpoint(g, best.endpoint.id);
    const f = format ?? "both";
    const parts: string[] = [];
    if (f !== "mermaid") parts.push(renderTraceText(t));
    if (f !== "text") parts.push("```mermaid\n" + endpointSequence(t) + "\n```");
    parts.push("Lines marked (?) are lower-confidence guesses; say so when explaining them.");
    return text(parts.join("\n\n"));
  },
);

const frontendFor = freshCache<FrontendIndex>(async (root) => {
  const ix = await indexFrontend(root, { exclude: await backendFilesIn(root) });
  await saveFrontend(ix);
  return ix;
});
const frontendOnlyFor = freshCache<FrontendIndex>(async (root) => { const ix = await indexFrontendOnly(root); await saveFrontend(ix); return ix; });
/** One folder with both sides, or a frontend whose backend is somewhere else. */
const frontendWith = (frontend: string, backend: string) => (path.resolve(frontend) === path.resolve(backend) ? frontendFor : frontendOnlyFor)(frontend);
/** In a repo with both sides (React + Express), keep server files out of the frontend index. */
async function backendFilesIn(root: string): Promise<string[]> {
  try { const d = await detectProject(root); return d.backend ? (await graphFor(root)).files ?? [] : []; } catch { return []; }
}
const frontendArg = z.string().describe("Absolute path to the frontend project root (Angular / React / TS / JS)");

server.registerTool(
  "index_frontend",
  {
    description: "Parse a frontend (Angular HttpClient, axios incl. axios.create instances, fetch): find every HTTP call, rebuild its URL from environment files/.env/constants, and map which component/service/hook makes it.",
    inputSchema: { frontend: frontendArg },
  },
  async ({ frontend }) => {
    const ix = await frontendFor(frontend);
    return text(`Indexed ${ix.framework.join(", ") || "js/ts"} frontend: ${ix.apiCalls.length} API calls, ${ix.units.filter((u) => u.kind === "component").length} components.` +
      (Object.keys(ix.env).length ? `\nBase URLs: ${Object.entries(ix.env).map(([k, v]) => `${k}=${v}`).join(", ")}` : "") +
      (ix.warnings.length ? `\nWarnings:\n- ${ix.warnings.join("\n- ")}` : ""));
  },
);

server.registerTool(
  "list_api_calls",
  {
    description: "Every HTTP call in the frontend, with the backend endpoint and handler it hits. Also lists backend endpoints the frontend never calls. Use only_problems to see just unmatched/ambiguous calls (contract drift).",
    inputSchema: { frontend: frontendArg, backend: backendArg, only_problems: z.boolean().optional() },
  },
  async ({ frontend, backend, only_problems }) => {
    const [fe, be] = await Promise.all([frontendWith(frontend, backend), graphFor(backend)]);
    const links = linkCalls(fe, be);
    return text(renderLinks(links, unusedEndpoints(links, be), { onlyProblems: only_problems }));
  },
);

server.registerTool(
  "trace_flow",
  {
    description: "Full round trip starting from a frontend component, hook, service method, file, or file:line: component → service → HTTP call → backend endpoint → services → repositories → tables, with the response DTO fields. The best tool for 'how does this screen get/save its data?'.",
    inputSchema: {
      frontend: frontendArg,
      backend: backendArg,
      start: z.string().describe("Component/class/function name (e.g. OwnerDetailComponent, OrderPage, useOrders), a file path, or file:line"),
      format: z.enum(["text", "mermaid", "both"]).optional(),
    },
  },
  async ({ frontend, backend, start, format }) => {
    const [fe, be] = await Promise.all([frontendWith(frontend, backend), graphFor(backend)]);
    const flow = traceFlow(fe, be, start);
    const f = format ?? "both";
    const parts: string[] = [];
    if (f !== "mermaid") parts.push(renderFlowText(flow));
    if (f !== "text") parts.push("```mermaid\n" + flowSequence(flow) + "\n```");
    parts.push("⚠ / ✗ / (?) mark uncertain or missing links; mention them when explaining.");
    return text(parts.join("\n\n"));
  },
);

server.registerTool(
  "render_diagram",
  {
    description: "Write an interactive HTML page of diagrams for a project (app map of screens → endpoints → tables with problems in red, plus a sequence diagram per screen and per endpoint) and return its path and the app-map Mermaid source. Give the user the path to open.",
    inputSchema: {
      frontend: z.string().optional().describe("Frontend project root (omit for a backend-only project)"),
      backend: z.string().optional().describe("Backend project root (omit for a frontend-only project; same path for a repo with both)"),
      out: z.string().optional().describe("Absolute output path; defaults to <project>/flowtrace-diagram.html"),
    },
  },
  async ({ frontend, backend, out }) => {
    const root = frontend ?? backend;
    if (!root) return text("Pass frontend and/or backend.");
    const [fe, be] = await Promise.all([frontend ? (backend ? frontendWith(frontend, backend) : frontendFor(frontend)) : undefined, backend ? graphFor(backend) : undefined]);
    const model = buildDiagramModel(path.basename(path.resolve(root)), fe, be);
    const file = out ?? path.join(path.resolve(root), "flowtrace-diagram.html");
    await writeFile(file, renderDiagramHtml(model));
    return text(`Wrote ${file} (${model.screens.length} screens, ${model.endpoints.length} endpoints, ${model.problems.length} problems).\n\nApp map:\n\`\`\`mermaid\n${model.map}\n\`\`\``);
  },
);

server.registerTool(
  "verify_change",
  {
    description: "Run this after editing API routes or frontend HTTP calls, before saying the work is done. Compares the code on disk with a git revision and reports which frontend ↔ backend connections the change broke, with file:line and the affected screens. Always re-reads the files, so no re-index is needed. Problems that existed before are listed separately. Checks routes and methods, not request/response field names.",
    inputSchema: {
      frontend: z.string().optional().describe("Absolute path to the frontend project root"),
      backend: z.string().optional().describe("Absolute path to the backend project root (same path as frontend for a repo with both)"),
      base: z.string().optional().describe("Git revision to compare with. Default HEAD, meaning uncommitted changes. If you already committed, pass the branch or commit you started from, e.g. main"),
      backend_base: z.string().optional().describe("Revision for the backend, only when it is a separate git repo"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ frontend, backend, base, backend_base }) => {
    const r = await verifyChange({ frontend, backend, base, backendBase: backend_base });
    const notes: string[] = [];
    if (!r.changed) notes.push(`Nothing differs from ${r.against}, so this checked no change. If you already committed, pass base (e.g. "main").`);
    if (!frontend || !backend) notes.push(`Only the ${frontend ? "frontend" : "backend"} was given, so calls were not matched to routes. Pass both paths for a full check.`);
    if (!r.diff.ok) notes.push("Fix the broken connections, then run verify_change again.");
    return text([renderDiff(r.diff, r.against), ...notes].join("\n\n"));
  },
);

if (process.argv.length > 2) await import("../cli.js");
else await server.connect(new StdioServerTransport());

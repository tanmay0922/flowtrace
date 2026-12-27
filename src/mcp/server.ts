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
import { linkCalls, unusedEndpoints, renderLinksPage, pageNote, traceFlow, renderFlowText } from "../trace/flow.js";

import { renderDiff } from "../trace/diff.js";
import { verifyChange } from "../trace/verify.js";
import { VERSION } from "../version.js";

const server = new McpServer({ name: "flowtrace", version: VERSION });

/** Reading a very large project takes a while. Clients that ask for progress get a sign of life, so they don't time out. */
const register = server.registerTool.bind(server) as (name: string, config: object, handler: (args: any, extra: any) => Promise<unknown>) => unknown;
server.registerTool = ((name: string, config: object, handler: (args: any, extra: any) => Promise<unknown>) => register(name, config, async (args, extra) => {
  const token = extra?._meta?.progressToken;
  if (token === undefined) return handler(args, extra);
  let n = 0;
  const beat = setInterval(() => { extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message: "reading the project" } }).catch(() => {}); }, 2000);
  try { return await handler(args, extra); } finally { clearInterval(beat); }
})) as typeof server.registerTool;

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

/** Everything returned is read by a model that pays for it, so no reply may be enormous. ~4k tokens. */
const MAX_CHARS = 16_000;
/** Cut at a line end and say how to get the rest. */
function clip(s: string, how: string): string {
  if (s.length <= MAX_CHARS) return s;
  const kept = s.slice(0, s.lastIndexOf("\n", MAX_CHARS));
  return `${kept}\n… ${s.slice(kept.length + 1).split("\n").length} more lines left out. ${how}`;
}
/** Half a diagram doesn't draw, so it's all or nothing. */
const mermaidBlock = (src: string) => src.length > MAX_CHARS ? "The diagram is too big to return here; render_diagram writes it to a page instead." : "```mermaid\n" + src + "\n```";
const limitArg = z.number().int().min(1).max(500).optional().describe("Rows to return, default 50");
const offsetArg = z.number().int().min(0).optional().describe("Rows to skip, for the next page");
const areaOf = (p: string) => { const s = p.split("/").filter(Boolean); return "/" + s.slice(0, Math.max(1, s.findIndex((x) => !/^(api|rest|v\d+)$/i.test(x)) + 1)).join("/"); };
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
    description: "List the backend's HTTP endpoints with handler method and response type, 50 at a time. On a big backend it starts with a count per area; pass filter (text in the method, path or handler, e.g. '/billing' or 'POST /api/users') to get just the ones you need.",
    inputSchema: { backend: backendArg, filter: z.string().optional(), limit: limitArg, offset: offsetArg },
  },
  async ({ backend, filter, limit, offset }) => {
    const g = await graphFor(backend);
    const f = filter?.toLowerCase();
    const page = { filter, limit: limit ?? 50, offset: offset ?? 0 };
    const hits = g.endpoints.filter((e) => !f || `${e.method} ${e.path} ${e.handler?.className}.${e.handler?.method}`.toLowerCase().includes(f));
    const rows = hits.slice(page.offset, page.offset + page.limit).map((e) => `${e.method} ${e.path} → ${e.handler ? `${e.handler.className}.${e.handler.method}` : "?"}${e.responseType ? ` : ${e.responseType}` : ""}`);
    if (!hits.length) return text("No endpoints match.");
    const areas = new Map<string, number>();
    if (hits.length > page.limit && !page.offset) for (const e of hits) areas.set(areaOf(e.path), (areas.get(areaOf(e.path)) ?? 0) + 1);
    const summary = [...areas].sort((a, b) => b[1] - a[1]);
    const head = summary.length > 1 ? [`${hits.length} endpoints: ${summary.slice(0, 40).map(([a, n]) => `${a} ${n}`).join(", ")}${summary.length > 40 ? `, and ${summary.length - 40} more areas` : ""}`, ""] : [];
    return text(clip([...head, ...rows, pageNote(rows.length, hits.length, page)].filter((x, i, all) => x || i < all.length - 1).join("\n"), "Use filter or a smaller limit."));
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
      format: z.enum(["text", "mermaid", "both"]).optional().describe("Default text. Ask for mermaid when the user wants to see a diagram"),
    },
  },
  async ({ backend, url, method, format }) => {
    const g = await graphFor(backend);
    const [best] = matchEndpoint(g, url, method);
    if (!best) return text(`No endpoint matches ${method ?? ""} ${url}.`);
    const t = traceEndpoint(g, best.endpoint.id);
    const f = format ?? "text";
    const parts: string[] = [];
    if (f !== "mermaid") parts.push(clip(renderTraceText(t), "Read the handler's file for the rest."));
    if (f !== "text") parts.push(mermaidBlock(endpointSequence(t)));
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
    description: "Every HTTP call in the frontend, with the backend endpoint and handler it hits. Problems come first, 50 rows at a time. Start with only_problems to see just the calls that reach no route (contract drift).",
    inputSchema: {
      frontend: frontendArg, backend: backendArg, only_problems: z.boolean().optional(),
      filter: z.string().optional().describe("Text in the URL, file or endpoint"), limit: limitArg, offset: offsetArg,
      show_unused: z.boolean().optional().describe("Also list backend endpoints this frontend never calls (otherwise just their number)"),
    },
  },
  async ({ frontend, backend, only_problems, filter, limit, offset, show_unused }) => {
    const [fe, be] = await Promise.all([frontendWith(frontend, backend), graphFor(backend)]);
    const links = linkCalls(fe, be);
    return text(clip(renderLinksPage(links, unusedEndpoints(links, be), { filter, limit: limit ?? 50, offset: offset ?? 0 }, { onlyProblems: only_problems, showUnused: show_unused }), "Use filter or a smaller limit."));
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
      format: z.enum(["text", "mermaid", "both"]).optional().describe("Default text. Ask for mermaid when the user wants to see a diagram"),
    },
  },
  async ({ frontend, backend, start, format }) => {
    const [fe, be] = await Promise.all([frontendWith(frontend, backend), graphFor(backend)]);
    const flow = traceFlow(fe, be, start);
    const f = format ?? "text";
    const parts: string[] = [];
    if (f !== "mermaid") parts.push(clip(renderFlowText(flow), "Start from a smaller component or function (file:line works)."));
    if (f !== "text") parts.push(mermaidBlock(flowSequence(flow)));
    parts.push("⚠ / ✗ / (?) mark uncertain or missing links; mention them when explaining.");
    return text(parts.join("\n\n"));
  },
);

server.registerTool(
  "render_diagram",
  {
    description: "Write an interactive HTML page of diagrams for a project (app map of screens → endpoints → tables with problems in red, plus a sequence diagram per screen and per endpoint) and return its path. Give the user the path to open. Big projects get an overview with one map per area; pass area to get that map's Mermaid source here.",
    inputSchema: {
      frontend: z.string().optional().describe("Frontend project root (omit for a backend-only project)"),
      backend: z.string().optional().describe("Backend project root (omit for a frontend-only project; same path for a repo with both)"),
      out: z.string().optional().describe("Absolute output path; defaults to <project>/flowtrace-diagram.html"),
      area: z.string().optional().describe("Return the Mermaid source of this area's map, e.g. \"billing\". \"all\" returns the whole map or overview"),
    },
  },
  async ({ frontend, backend, out, area }) => {
    const root = frontend ?? backend;
    if (!root) return text("Pass frontend and/or backend.");
    const [fe, be] = await Promise.all([frontend ? (backend ? frontendWith(frontend, backend) : frontendFor(frontend)) : undefined, backend ? graphFor(backend) : undefined]);
    const model = buildDiagramModel(path.basename(path.resolve(root)), fe, be);
    const file = out ?? path.join(path.resolve(root), "flowtrace-diagram.html");
    await writeFile(file, renderDiagramHtml(model));
    return text(`Wrote ${file} (${model.screens.length} screens, ${model.endpoints.length} endpoints, ${model.problems.length} problems).` + mapText(model, area));
  },
);

/** The map source is only worth its tokens when it's small or was asked for. */
function mapText(model: ReturnType<typeof buildDiagramModel>, area?: string): string {
  const list = model.areas.length ? `\n\nAreas: ${model.areas.map((a) => `${a.name} (${a.endpoints}${a.problems ? `, ✗${a.problems}` : ""})`).join(", ")}` : "";
  const q = area?.toLowerCase();
  if (q && q !== "all") {
    const hits = model.areas.filter((a) => a.name.toLowerCase() === q);
    const near = hits.length ? hits : model.areas.filter((a) => a.name.toLowerCase().includes(q));
    if (near.length === 1) return `\n\n${near[0].name}:\n${mermaidBlock(near[0].map)}`;
    if (model.areas.length) return `\n\n${near.length ? `Several areas match "${area}": ${near.map((a) => a.name).join(", ")}.` : `No area "${area}".${list}`}`;
  }
  if (q || model.map.length <= 4000 && !model.areas.length) return `\n\nApp map:\n${mermaidBlock(model.map)}`;
  return `${list || "\n"}\n${model.areas.length ? "Pass area to get one area's map as Mermaid." : "Pass area=\"all\" to get the map as Mermaid."}`;
}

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
    return text([clip(renderDiff(r.diff, r.against), "Fix these first, then run it again."), ...notes].join("\n\n"));
  },
);

if (process.argv.length > 2) await import("../cli.js");
else await server.connect(new StdioServerTransport());

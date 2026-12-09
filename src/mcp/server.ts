#!/usr/bin/env node
/**
 * flowtrace MCP server (stdio).
 *
 * Gives a coding agent (Claude Code, Cursor, …) structured answers about how
 * the backend serves a request, so it explains flows from the real graph
 * instead of guessing.
 *
 *   claude mcp add flowtrace -- npx tsx /path/to/flowtrace/src/mcp/server.ts
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { indexSpringBackend } from "../indexers/spring.js";
import { loadGraph, saveGraph } from "../graph/store.js";
import { matchEndpoint, traceEndpoint, renderTraceText, renderTraceMermaid } from "../trace/backend.js";
import type { FlowGraph } from "../graph/types.js";
import { indexFrontend, type FrontendIndex } from "../indexers/frontend.js";
import { loadFrontend, saveFrontend } from "../graph/store.js";
import { linkCalls, unusedEndpoints, renderLinks, traceFlow, renderFlowText, renderFlowMermaid } from "../trace/flow.js";

const server = new McpServer({ name: "flowtrace", version: "0.3.0" });

const cache = new Map<string, FlowGraph>();
async function graphFor(backend: string): Promise<FlowGraph> {
  let g = cache.get(backend);
  if (!g) {
    try { g = await loadGraph(backend); }
    catch { g = await indexSpringBackend(backend); await saveGraph(g); }
    cache.set(backend, g);
  }
  return g;
}
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const backendArg = z.string().describe("Absolute path to the Spring Boot backend project root");

server.registerTool(
  "index_backend",
  {
    description: "Parse a Spring Boot backend (controllers, OpenAPI spec, services, repositories, JPA entities) and cache the graph. Run again after big code changes.",
    inputSchema: { backend: backendArg },
  },
  async ({ backend }) => {
    const g = await indexSpringBackend(backend);
    await saveGraph(g);
    cache.set(backend, g);
    return text(`Indexed ${g.endpoints.length} endpoints, ${g.nodes.length} nodes, ${g.edges.length} edges.` +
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
    if (f !== "text") parts.push("```mermaid\n" + renderTraceMermaid(t) + "\n```");
    parts.push("Lines marked (?) are lower-confidence guesses; say so when explaining them.");
    return text(parts.join("\n\n"));
  },
);

const feCache = new Map<string, FrontendIndex>();
async function frontendFor(frontend: string): Promise<FrontendIndex> {
  let ix = feCache.get(frontend);
  if (!ix) {
    try { ix = await loadFrontend(frontend); }
    catch { ix = await indexFrontend(frontend); await saveFrontend(ix); }
    feCache.set(frontend, ix);
  }
  return ix;
}
const frontendArg = z.string().describe("Absolute path to the frontend project root (Angular / React / TS / JS)");

server.registerTool(
  "index_frontend",
  {
    description: "Parse a frontend (Angular HttpClient, axios incl. axios.create instances, fetch): find every HTTP call, rebuild its URL from environment files/.env/constants, and map which component/service/hook makes it.",
    inputSchema: { frontend: frontendArg },
  },
  async ({ frontend }) => {
    const ix = await indexFrontend(frontend);
    await saveFrontend(ix);
    feCache.set(frontend, ix);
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
    const [fe, be] = await Promise.all([frontendFor(frontend), graphFor(backend)]);
    let links = linkCalls(fe, be);
    const unused = unusedEndpoints(links, be);
    if (only_problems) links = links.filter((l) => l.status !== "matched");
    return text(renderLinks(links, unused));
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
    const [fe, be] = await Promise.all([frontendFor(frontend), graphFor(backend)]);
    const flow = traceFlow(fe, be, start);
    const f = format ?? "both";
    const parts: string[] = [];
    if (f !== "mermaid") parts.push(renderFlowText(flow));
    if (f !== "text") parts.push("```mermaid\n" + renderFlowMermaid(flow) + "\n```");
    parts.push("⚠ / ✗ / (?) mark uncertain or missing links; mention them when explaining.");
    return text(parts.join("\n\n"));
  },
);

await server.connect(new StdioServerTransport());

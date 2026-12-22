import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexProject } from "../src/indexers/project.js";
import { indexSpringBackend } from "../src/indexers/spring.js";
import { buildDiagramModel, endpointSequence, mtext } from "../src/render/mermaid.js";
import { renderDiagramHtml, renderDiagramMarkdown } from "../src/render/html.js";
import { traceEndpoint } from "../src/trace/backend.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ex = path.join(here, "fixtures", "express-api");

test("mtext escapes Mermaid syntax characters", () => {
  assert.equal(mtext('a;b #c "d"'), "a#59;b #35;c #quot;d#quot;");
});

test("app map: screens → endpoints → tables, drift and unreachable routes in red", async () => {
  const { frontend, backend } = await indexProject(ex);
  const m = buildDiagramModel("express-api", frontend, backend);
  assert.equal(m.screens.length, 1);
  assert.equal(m.screens[0].name, "BookPage");
  assert.equal(m.screens[0].problems, 1);
  assert.match(m.map, /^flowchart LR/);
  assert.match(m.map, /✗ DELETE \/api\/books\/\{id\}.*:::bad/);
  assert.match(m.map, /⚠ routes\/admin\.js.*router never mounted.*:::bad/);
  assert.match(m.map, /\[\("books"\)\]:::table/);
  assert.match(m.map, /==> /, "a write edge to a table");
  assert.deepEqual(m.problems.map((p) => p.kind).sort(), ["drift", "wiring", "wiring"]);
  const put = m.endpoints.find((e) => e.id === "PUT /api/books/{id}")!;
  assert.deepEqual(put.calledBy, ["BookPage"]);
  assert.equal(m.endpoints.find((e) => e.id === "GET /health")!.unused, true);
});

test("sequence: middleware pipeline, then handler, Database on the right with read/write", async () => {
  const { backend } = await indexProject(ex);
  const seq = endpointSequence(traceEndpoint(backend!, "PUT /api/books/{id}"));
  const participants = [...seq.matchAll(/participant P\d+ as (.+)/g)].map((x) => x[1]);
  assert.deepEqual(participants, ["Client", "auth", "books", "Database"]);
  assert.match(seq, /P0->>P1: PUT \/api\/books\/\{id\}/, "Client → first middleware");
  assert.match(seq, /next\(\) → admin\(\)/);
  assert.match(seq, /next\(\) → update\(\)/);
  assert.match(seq, /->>P3: write books/);
});

test("spring: repository method names give read vs write", async () => {
  const g = await indexSpringBackend(path.join(here, "fixtures", "shop"));
  const seq = endpointSequence(traceEndpoint(g, "GET /shop/api/v1/orders/{id}"));
  assert.match(seq, /: read orders/);
  const post = endpointSequence(traceEndpoint(g, "POST /shop/api/v1/orders"));
  assert.match(post, /: write orders/);
});

test("html and markdown outputs", async () => {
  const { frontend, backend } = await indexProject(ex);
  const m = buildDiagramModel("express-api", frontend, backend);
  const html = renderDiagramHtml(m);
  assert.match(html, /<script id="data" type="application\/json">/);
  const json = html.slice(html.indexOf('type="application/json">') + 24, html.indexOf("</script>"));
  assert.equal(JSON.parse(json).screens.length, 1, "embedded data parses and can't close the script tag early");
  assert.match(html, /cdn\.jsdelivr\.net\/npm\/mermaid@11/);
  const md = renderDiagramMarkdown(m);
  assert.ok((md.match(/```mermaid/g) ?? []).length >= 1 + m.screens.length + m.endpoints.length);
  assert.match(md, /## Problems/);
});

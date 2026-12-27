import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { indexProject } from "../src/indexers/project.js";
import { traceFlow } from "../src/trace/flow.js";
import { buildDiagramModel } from "../src/render/mermaid.js";
import { renderDiagramHtml } from "../src/render/html.js";

const here = path.dirname(fileURLToPath(import.meta.url));

test("several calls on one line stay separate", async () => {
  const { frontend, backend } = await indexProject(path.join(here, "fixtures", "one-line"));
  assert.equal(new Set(frontend!.apiCalls.map((c) => c.id)).size, frontend!.apiCalls.length, "ids are unique");
  const urls = traceFlow(frontend!, backend!, "Dashboard").nodes.flatMap((n) => n.calls.map((c) => c.link.call.url));
  assert.deepEqual(urls, ["/api/a", "/api/b", "/api/c", "/api/nope", "/api/a", "/api/b"]);
  const m = buildDiagramModel("one-line", frontend, backend);
  assert.equal(m.screens[0].problems, 1);
  for (const x of ["a", "b", "c"]) assert.deepEqual(m.endpoints.find((e) => e.id === `GET /api/${x}`)!.calledBy, ["Dashboard"]);
});

/** 60 areas × 6 routes, 120 screens, tables shared by everything. */
async function bigApp(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "flowtrace-big-"));
  const put = async (f: string, s: string) => { await mkdir(path.dirname(path.join(root, f)), { recursive: true }); await writeFile(path.join(root, f), s); };
  await put("package.json", '{"dependencies":{"next":"16.0.0","react":"19.0.0","@prisma/client":"7.0.0"}}');
  await put("lib/db.ts", 'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();');
  await put("lib/auth.ts", 'import { prisma } from "./db";\nexport async function auth() { await prisma.session.findFirst(); await prisma.user.update({}); }');
  for (let a = 0; a < 60; a++) {
    for (const r of ["one", "two", "three"]) {
      await put(`app/api/v1/area${a}/${r}/route.ts`, `import { prisma } from "../../../../../lib/db";\nimport { auth } from "../../../../../lib/auth";
export async function GET() { await auth(); return Response.json(await prisma.thing${a % 9}.findMany()); }
export async function POST() { await auth(); return Response.json(await prisma.thing${a % 9}.create({})); }`);
    }
    for (const s of ["List", "Form"]) await put(`app/area${a}/${s}.tsx`, `export function Area${a}${s}() { fetch("/api/v1/area${a}/one"); fetch("/api/v1/area${a}/two", { method: "POST" }); return <p/>; }`);
  }
  return root;
}

test("a big project: the diagram is built fast and split into maps a browser can draw", async () => {
  const root = await bigApp();
  try {
    const { frontend, backend } = await indexProject(root);
    assert.equal(backend!.endpoints.length, 360);
    const t = performance.now();
    const m = buildDiagramModel("big", frontend, backend);
    assert.ok(performance.now() - t < 5000, `took ${Math.round(performance.now() - t)} ms`);
    assert.equal(m.areas.length, 60);
    assert.equal(m.areas.reduce((n, a) => n + a.endpoints, 0), 360, "every endpoint is on exactly one map");
    for (const a of [{ name: "overview", map: m.map }, ...m.areas]) {
      const edges = (a.map.match(/-->|==>|-\.->|-\.-x/g) ?? []).length;
      assert.ok(edges <= 140 && a.map.length < 50_000, `${a.name}: ${edges} edges, ${a.map.length} chars`);
    }
    const one = m.areas.find((a) => a.name === "area7")!;
    assert.match(one.map, /Area7List/);
    assert.match(one.map, /used by 6 of 6 endpoints/);
    assert.equal(m.areas[Object.values(m.areaNodes)[0]].name, m.areas[0].name);
    assert.match(renderDiagramHtml(m), /Overview \(60 areas\)/);

    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", path.join(here, "..", "src", "mcp", "server.ts")] }));
    try {
      const call = async (name: string, args: object) => ((await client.callTool({ name, arguments: { frontend: root, backend: root, ...args } })) as any).content[0].text as string;
      const list = await call("list_endpoints", {});
      assert.ok(list.length < 6000, `${list.length} chars`);
      assert.match(list, /^360 endpoints: /);
      assert.match(list, /Showing 1-50 of 360\. .*offset=50/);
      const seen = new Set<string>();
      for (let offset = 0; offset < 360; offset += 50) for (const l of (await call("list_endpoints", { offset })).matchAll(/^(GET|POST) \S+/gm)) seen.add(l[0]);
      assert.equal(seen.size, 360, "paging reaches every endpoint");
      const some = await call("list_endpoints", { filter: "post /api/v1/area12/" });
      assert.equal(some.split("\n").length, 3);
      const calls = await call("list_api_calls", {});
      assert.ok(calls.length < 8000, `${calls.length} chars`);
      assert.match(calls, /240 frontend calls: 240 matched, 0 problems/);
      assert.match(calls, /Showing 1-50 of 240/);
      const out = path.join(root, "d.html");
      const d = await call("render_diagram", { out });
      assert.ok(d.length < 3000 && !d.includes("flowchart"), d.slice(0, 200));
      assert.match(await call("render_diagram", { out, area: "area7" }), /flowchart LR[\s\S]*Area7List/);
      assert.match(await call("render_diagram", { out, area: "area1" }), /flowchart LR[\s\S]*Area1List/, "an exact name wins over area10…area19");
      assert.match(await call("render_diagram", { out, area: "zzz" }), /No area "zzz"/);
    } finally { await client.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

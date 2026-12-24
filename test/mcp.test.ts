import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const shop = path.join(here, "fixtures", "shop");

test("MCP server: tools list and trace_endpoint over stdio", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.join(here, "..", "src", "mcp", "server.ts")],
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "find_endpoint", "index_backend", "index_frontend", "list_api_calls", "list_endpoints", "render_diagram", "trace_endpoint", "trace_flow", "verify_change",
    ]);

    const res: any = await client.callTool({ name: "trace_endpoint", arguments: { backend: shop, url: "/orders/${id}", method: "GET", format: "both" } });
    const out = res.content[0].text as string;
    assert.match(out, /GET \/shop\/api\/v1\/orders\/\{id\}/);
    assert.match(out, /DefaultOrderService\.get/);
    assert.match(out, /sequenceDiagram/);

    const flow: any = await client.callTool({ name: "trace_flow", arguments: { frontend: path.join(here, "fixtures", "shop-web"), backend: shop, start: "OrderPage", format: "text" } });
    const ft = flow.content[0].text as string;
    assert.match(ft, /OrderPage/);
    assert.match(ft, /POST \/shop\/api\/v1\/orders\/\{id\}\/cancel/);
    assert.match(ft, /no backend match/);
  } finally {
    await client.close();
  }
});

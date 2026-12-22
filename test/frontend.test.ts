import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexFrontend } from "../src/indexers/frontend.js";
import { indexSpringBackend } from "../src/indexers/spring.js";
import { linkCalls, traceFlow, unusedEndpoints } from "../src/trace/flow.js";
import { flowSequence } from "../src/render/mermaid.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.join(here, "fixtures", "shop-web");
const shop = path.join(here, "fixtures", "shop");

test("React: axios.create instance across files, .env base URL, fetch, object-literal API", async () => {
  const ix = await indexFrontend(web);
  assert.deepEqual(ix.framework, ["react"]);
  assert.equal(ix.env.VITE_API_URL, "http://localhost:8080/shop/api/v1");
  const calls = ix.apiCalls.map((c) => `${c.method} ${c.url} ${c.client}`).sort();
  assert.deepEqual(calls, [
    "GET http://localhost:8080/shop/api/v1/orders axios",
    "GET http://localhost:8080/shop/api/v1/orders/{id} axios",
    "POST http://localhost:8080/shop/api/v1/orders axios",
    "POST http://localhost:8080/shop/api/v1/orders/{id}/cancel fetch",
    "POST http://localhost:8080/shop/api/v1/orders/{id}/refund axios",
  ]);
  assert.equal(ix.apiCalls.find((c) => c.url.endsWith("/orders/{id}"))?.responseType, "OrderDto");
});

test("links calls to endpoints and reports drift both ways", async () => {
  const [fe, be] = await Promise.all([indexFrontend(web), indexSpringBackend(shop)]);
  const links = linkCalls(fe, be);
  const bad = links.filter((l) => l.status !== "matched");
  assert.equal(bad.length, 1);
  assert.match(bad[0].call.url, /refund$/);
  assert.equal(links.find((l) => l.call.client === "fetch")?.endpoint?.id, "POST /shop/api/v1/orders/{id}/cancel");
  assert.deepEqual(unusedEndpoints(links, be).map((e) => e.id), []);
});

test("flow: component → hook → api module → endpoint → service → table", async () => {
  const [fe, be] = await Promise.all([indexFrontend(web), indexSpringBackend(shop)]);
  const flow = traceFlow(fe, be, "OrdersList");
  assert.deepEqual(flow.nodes.map((n) => n.unit.name), ["OrdersList", "useOrders", "ordersApi.list"]);
  const call = flow.nodes[2].calls[0];
  assert.equal(call.link.endpoint?.id, "GET /shop/api/v1/orders");
  assert.ok(call.trace?.steps.some((s) => s.node.name === "OrderRepository.findByStatus"));
  assert.equal(call.trace?.entities[0].table, "orders");

  const page = traceFlow(fe, be, "src/pages/OrderPage.tsx");
  assert.equal(page.nodes.filter((n) => n.calls.some((c) => !c.link.endpoint)).length, 1, "refund is the one unmatched call");
  assert.match(flowSequence(page), /has no backend match/);
});

test("matcher does not confuse method: GET on a POST-only path is unmatched with a reason", async () => {
  const be = await indexSpringBackend(shop);
  const fe = await indexFrontend(web);
  fe.apiCalls[0] = { ...fe.apiCalls[0], method: "DELETE", url: "http://localhost:8080/shop/api/v1/orders/{id}/cancel" };
  const [l] = linkCalls(fe, be);
  assert.equal(l.status, "unmatched");
  assert.match(l.note!, /not for DELETE/);
});

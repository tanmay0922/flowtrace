import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexSpringBackend } from "../src/indexers/spring.js";
import { matchEndpoint, normalizeUrl, traceEndpoint } from "../src/trace/backend.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const shop = path.join(here, "fixtures", "shop");

test("annotated controllers: context path + ${placeholder} prefix + method paths", async () => {
  const g = await indexSpringBackend(shop);
  const ids = g.endpoints.map((e) => e.id).sort();
  assert.deepEqual(ids, [
    "GET /shop/api/v1/orders",
    "GET /shop/api/v1/orders/{id}",
    "POST /shop/api/v1/orders",
    "POST /shop/api/v1/orders/{id}/cancel",
  ]);
  const get = g.endpoints.find((e) => e.id === "GET /shop/api/v1/orders/{id}")!;
  assert.equal(get.responseType, "OrderDto");
  assert.deepEqual(get.params.map((p) => [p.name, p.in]), [["id", "path"]]);
  const list = g.endpoints.find((e) => e.id === "GET /shop/api/v1/orders")!;
  assert.equal(list.params[0].required, false);
  const create = g.endpoints.find((e) => e.id === "POST /shop/api/v1/orders")!;
  assert.equal(create.requestBody, "CreateOrderRequest");
});

test("trace follows @Primary impl, Spring Data repo, entity and table", async () => {
  const g = await indexSpringBackend(shop);
  const t = traceEndpoint(g, "POST /shop/api/v1/orders");
  const names = t.steps.map((s) => s.node.name);
  assert.ok(names.includes("DefaultOrderService.create"), names.join(","));
  assert.ok(!names.some((n) => n.startsWith("LegacyOrderService")), "@Primary should win");
  assert.ok(names.includes("PricingService.priceFor"));
  assert.ok(names.includes("OrderRepository.save"));
  assert.equal(t.entities[0]?.table, "orders");
  assert.equal(t.entities[0]?.columns?.customerName, "customer_name");
  assert.equal(t.entities[0]?.columns?.totalAmount, "total_amount");
  assert.equal(t.entities[0]?.columns?.debugNote, undefined, "@Transient excluded");
});

test("frontend-style URLs match backend routes", async () => {
  const g = await indexSpringBackend(shop);
  assert.deepEqual(normalizeUrl("${environment.apiUrl}/orders/${id}"), ["orders", "*"]);
  assert.deepEqual(normalizeUrl("http://localhost:8080/shop/api/v1/orders/:id?x=1"), ["shop", "api", "v1", "orders", "*"]);

  const [m] = matchEndpoint(g, "`${API}/orders/${orderId}/cancel`", "POST");
  assert.equal(m.endpoint.id, "POST /shop/api/v1/orders/{id}/cancel");

  const literal = matchEndpoint(g, "/api/v1/orders/42", "GET");
  assert.equal(literal[0].endpoint.id, "GET /shop/api/v1/orders/{id}");

  assert.equal(matchEndpoint(g, "/orders/42/refund", "POST").length, 0);
});

test("interceptors run before matching routes; excludePathPatterns respected", async () => {
  const g = await indexSpringBackend(shop);
  const get = g.endpoints.find((e) => e.id === "GET /shop/api/v1/orders/{id}")!;
  assert.deepEqual(get.before?.map((b) => `${b.kind}:${b.className}.${b.method}`), ["interceptor:AuthInterceptor.preHandle"]);
  const cancel = g.endpoints.find((e) => e.id === "POST /shop/api/v1/orders/{id}/cancel")!;
  assert.equal(cancel.before, undefined, "cancel is excluded");
  const t = traceEndpoint(g, get.id);
  assert.equal(t.steps[0].node.name, "AuthInterceptor.preHandle");
  assert.equal(t.steps[0].role, "interceptor");
});

test("raw SQL tables (JdbcTemplate text blocks), FOR UPDATE SKIP LOCKED not a table", async () => {
  const g = await indexSpringBackend(shop);
  const t = traceEndpoint(g, "POST /shop/api/v1/orders/{id}/cancel");
  const audit = t.entities.find((e) => e.table === "order_audit");
  assert.deepEqual(audit?.ops, ["write"]);
  const lock = g.nodes.find((n) => n.name === "AuditRepository.lockNextPending");
  assert.deepEqual(lock?.data?.sql, [{ table: "orders", op: "read" }]);
});

test("overloads resolved by arg count; non-bean domain classes followed, getters not", async () => {
  const g = await indexSpringBackend(shop);
  const t = traceEndpoint(g, "POST /shop/api/v1/orders");
  const names = t.steps.map((s) => s.node.name);
  assert.equal(names.filter((n) => n === "PricingService.priceFor").length, 2, "both overloads appear");
  assert.ok(names.includes("DiscountCalculator.apply"));
  assert.ok(!names.some((n) => /\.get[A-Z]/.test(n)), names.join(","));
});

test("ant path patterns", async () => {
  const { antMatch } = await import("../src/indexers/spring.js");
  assert.ok(antMatch("/api/**", "/api/x/y"));
  assert.ok(antMatch("/api/**", "/api"));
  assert.ok(!antMatch("/api/**", "/apix"));
  assert.ok(antMatch("/api/v1/orders/*/cancel", "/api/v1/orders/{id}/cancel"));
  assert.ok(!antMatch("/api/*", "/api/a/b"));
});

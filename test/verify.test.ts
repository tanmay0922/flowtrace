import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { verifyChange } from "../src/trace/verify.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });

/** One git repo with web/ (React, git-ignored .env) and api/ (Spring), like a real monorepo. */
function shop(t: TestContext) {
  const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), "ft-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [from, to] of [["shop-web", "web"], ["shop", "api"]]) {
    cpSync(path.join(here, "fixtures", from), path.join(dir, to), { recursive: true, filter: (f) => !f.includes(".flowtrace") });
  }
  writeFileSync(path.join(dir, ".gitignore"), ".env\n");
  git(dir, "init", "-q", "-b", "main"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  const edit = (f: string, a: string, b: string) => {
    const p = path.join(dir, f), s = readFileSync(p, "utf8");
    assert.ok(s.includes(a), `${f} should contain ${a}`);
    writeFileSync(p, s.replace(a, b));
  };
  return { dir, edit, args: { frontend: path.join(dir, "web"), backend: path.join(dir, "api") } };
}
const CTRL = "api/src/main/java/com/acme/shop/web/OrderController.java";
const API = "web/src/api/orders.ts";

test("verify: untouched repo is clean, old drift is not blamed on the change", async (t) => {
  const { dir, args } = shop(t);
  const r = await verifyChange(args);
  assert.equal(r.changed, false);
  assert.equal(r.diff.ok, true);
  assert.deepEqual(r.diff.breaks, []);
  assert.deepEqual(r.diff.preExisting.map((f) => f.title), ["POST http://localhost:8080/shop/api/v1/orders/{id}/refund"]);
  assert.equal(git(dir, "status", "--porcelain"), "", "verifying must not dirty the repo");
});

test("verify: renamed route is reported with the call, the new route and the screen", async (t) => {
  const { edit, args } = shop(t);
  edit(CTRL, "/{id}/cancel", "/{id}/void");
  const { diff, changed } = await verifyChange(args);
  assert.equal(changed, true);
  assert.equal(diff.breaks.length, 1);
  assert.match(diff.breaks[0].at!, /src\/api\/orders\.ts:9$/);
  assert.match(diff.breaks[0].detail, /cancel was changed to POST .*\/void/);
  assert.deepEqual(diff.breaks[0].screens, ["OrderPage"]);
  assert.deepEqual(diff.endpoints.removed, []);
  assert.equal(diff.endpoints.renamed.length, 1);
});

test("verify: fixing the frontend too makes it pass", async (t) => {
  const { edit, args } = shop(t);
  edit(CTRL, "/{id}/cancel", "/{id}/void");
  edit(API, "/cancel`", "/void`");
  assert.equal((await verifyChange(args)).diff.ok, true);
});

test("verify: removed route and changed verb", async (t) => {
  const { edit, args } = shop(t);
  edit(CTRL, `    @PostMapping\n    public OrderDto create(@RequestBody CreateOrderRequest req) {\n        return orderService.create(req);\n    }\n`, "");
  edit(CTRL, "method = RequestMethod.POST", "method = RequestMethod.PUT");
  const { diff } = await verifyChange(args);
  assert.deepEqual(diff.breaks.map((b) => b.at!.split(":").pop()).sort(), ["20", "9"]);
  assert.match(diff.breaks.find((b) => b.at!.endsWith(":20"))!.detail, /was removed/);
  assert.match(diff.breaks.find((b) => b.at!.endsWith(":9"))!.detail, /changed to PUT/);
});

test("verify: a moved prefix is caught even though a suffix still matches", async (t) => {
  const { edit, args } = shop(t);
  edit(CTRL, `@RequestMapping("\${app.api-prefix}/orders")`, `@RequestMapping("/v2\${app.api-prefix}/orders")`);
  edit("web/.env", "/shop/api/v1", "/api/v1");
  // same .env on both sides: calls matched by suffix before and after, so a proxy may explain it
  const loose = (await verifyChange(args)).diff;
  assert.equal(loose.ok, true);
  assert.equal(loose.unsure.length, 4);
  edit("web/.env", "/api/v1", "/shop/api/v1");
  assert.equal((await verifyChange(args)).diff.breaks.length, 4);
});

test("verify: a call that silently falls through to another route is a break", async (t) => {
  const { dir, edit, args } = shop(t);
  edit(CTRL, `    @GetMapping("/{id}")`, `    @GetMapping("/recent")\n    public List<OrderDto> recent() { return orderService.findAll(null); }\n\n    @GetMapping("/{id}")`);
  edit(API, "export const getOrder", "export const recent = () => api.get('/orders/recent');\nexport const getOrder");
  assert.equal((await verifyChange(args)).diff.ok, true);
  git(dir, "commit", "-qam", "recent");
  edit(CTRL, `@GetMapping("/recent")`, `@GetMapping("/latest")`);
  const { breaks } = (await verifyChange(args)).diff;
  assert.equal(breaks.length, 1);
  assert.match(breaks[0].detail, /recent was changed to GET .*latest.*closest remaining route is GET .*\{id\}/);
});

test("verify: harmless edits raise nothing (moved lines, moved file, renamed path variable, new route)", async (t) => {
  const { dir, edit, args } = shop(t);
  edit(API, "import { api }", "// a comment\n// another\nimport { api }");
  edit(CTRL, `@GetMapping("/{id}")\n    public ResponseEntity<OrderDto> get(@PathVariable("id")`, `@GetMapping("/{orderId}")\n    public ResponseEntity<OrderDto> get(@PathVariable("orderId")`);
  edit(CTRL, "    @PostMapping\n", `    @DeleteMapping("/{id}")\n    public void remove(@PathVariable Long id) { orderService.cancel(id); }\n\n    @PostMapping\n`);
  renameSync(path.join(dir, API), path.join(dir, "web/src/api/order-api.ts"));
  const { diff } = await verifyChange(args);
  assert.deepEqual(diff.breaks, []);
  assert.equal(diff.preExisting.length, 1, "the refund drift is still old, even in a moved file");
  assert.equal(diff.endpoints.added.length, 1);
  assert.deepEqual(diff.endpoints.removed, []);
});

test("verify: new frontend calls — wrong route breaks, third-party URL is only 'unsure'", async (t) => {
  const { edit, args } = shop(t);
  edit(API, "export const getOrder", "export const a = () => api.get('/invoices');\nexport const b = () => fetch('https://api.stripe.com/v1/charges');\nexport const getOrder");
  const { diff } = await verifyChange(args);
  assert.deepEqual(diff.breaks.map((b) => b.title), ["GET http://localhost:8080/shop/api/v1/invoices"]);
  assert.deepEqual(diff.unsure.map((b) => b.title), ["GET https://api.stripe.com/v1/charges"]);
});

test("verify: --base sees committed work; bad refs and non-repos explain themselves", async (t) => {
  const { dir, edit, args } = shop(t);
  git(dir, "checkout", "-qb", "feature");
  edit(CTRL, "/{id}/cancel", "/{id}/void");
  git(dir, "commit", "-qam", "agent work");
  assert.equal((await verifyChange(args)).changed, false);
  assert.equal((await verifyChange({ ...args, base: "main" })).diff.breaks.length, 1);
  await assert.rejects(verifyChange({ ...args, base: "nope" }), /not a commit, branch or tag/);
  await assert.rejects(verifyChange({ ...args, base: "--output=/tmp/x" }), /not a commit, branch or tag/);
  rmSync(path.join(dir, ".git"), { recursive: true });
  await assert.rejects(verifyChange(args), /not in a git repository/);
  assert.deepEqual(readdirSync(os.tmpdir()).filter((f) => f.startsWith("flowtrace-base-")), [], "temp copies are cleaned up");
});

test("verify: Express repo with both sides — unmounting a router is a break, over MCP", async (t) => {
  const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), "ft-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(path.join(here, "fixtures", "express-api"), dir, { recursive: true, filter: (f) => !f.includes(".flowtrace") });
  git(dir, "init", "-q"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  const idx = path.join(dir, "routes/index.js");
  const original = readFileSync(idx, "utf8");
  writeFileSync(idx, original.replace("router.use('/books', bookRoutes);\n", ""));

  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", path.join(here, "..", "src", "mcp", "server.ts")] }));
  t.after(() => client.close());
  const call = async () => ((await client.callTool({ name: "verify_change", arguments: { frontend: dir, backend: dir } })) as any).content[0].text as string;
  const bad = await call();
  assert.match(bad, /^✗ 3 connections broken/);
  assert.match(bad, /GET http:\/\/localhost:4000\/api\/books\/\{id\}/);
  assert.match(bad, /screens: BookPage/);
  assert.match(bad, /Fix the broken connections/);
  writeFileSync(idx, original);
  assert.match(await call(), /^✓ No broken connections/);
});

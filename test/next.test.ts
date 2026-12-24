import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexProject } from "../src/indexers/project.js";
import { parseJsonc } from "../src/indexers/frontend.js";
import { nextRouteFile } from "../src/indexers/next-routes.js";
import { matchEndpoint, traceEndpoint } from "../src/trace/backend.js";
import { isDrift, linkCalls, unusedEndpoints } from "../src/trace/flow.js";
import { renderDiff } from "../src/trace/diff.js";
import { verifyChange } from "../src/trace/verify.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.join(here, "fixtures/next-app");
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });
const tmp = (t: TestContext) => { const d = mkdtempSync(path.join(realpathSync(os.tmpdir()), "ft-test-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const put = (dir: string, f: string, s: string) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), s); };
const cli = (...a: string[]) => { const r = spawnSync(process.execPath, ["--import", "tsx", path.join(here, "../src/cli.ts"), ...a], { encoding: "utf8" }); return { code: r.status, out: r.stdout + r.stderr }; };

test("next: file paths become URLs", () => {
  const p = (f: string, roots?: string[]) => nextRouteFile(f, roots && new Set(roots))?.path;
  assert.equal(p("app/api/users/route.ts"), "/api/users");
  assert.equal(p("src/app/(admin)/api/users/[user-id]/route.tsx"), "/api/users/{user_id}");
  assert.equal(p("app/api/[...slug]/route.js"), "/api/{...slug}");
  assert.equal(p("app/api/[[...slug]]/route.js"), "/api/{...slug?}");
  assert.equal(p("app/route.ts"), "/");
  assert.equal(p("pages/api/index.ts"), "/api");
  assert.equal(p("pages/api/users/[id].ts"), "/api/users/{id}");
  assert.equal(p("apps/app/src/app/api/x/route.ts", ["", "apps/app"]), "/api/x");
  assert.equal(p("app/api/users/page.tsx"), undefined);
  assert.equal(p("server/route.ts"), undefined);
  assert.equal(p("pages/api/users.test.ts"), undefined);
  assert.ok(nextRouteFile("app/api/_lib/route.ts")!.ignored);
});

test("next: tsconfig globs are not comments", () => {
  assert.deepEqual(parseJsonc(`{ // note\n "paths": { "@/*": ["./*"], }, /* x */ "include": ["**/*.ts", "http://a//b",], }`), { paths: { "@/*": ["./*"] }, include: ["**/*.ts", "http://a//b"] });
});

test("next: endpoints from exports, aliases, wrappers, catch-alls, pages/api and rewrites", async () => {
  const { backend: be } = await indexProject(app);
  assert.equal(be!.framework, "next");
  assert.deepEqual(be!.endpoints.map((e) => e.id), [
    "GET /api/auth/{...nextauth}", "POST /api/auth/{...nextauth}", "GET /api/docs/{...slug}", "POST /api/legacy/report", "GET /api/orders", "POST /api/orders",
    "ANY /api/search/{...path?}", "GET /api/shop/{...path?}", "DELETE /api/users/{id}", "GET /api/users/{id}",
  ]);
  assert.deepEqual(be!.unreachable!.map((u) => u.path), ["/api/_internal/debug", "/api/broken"]);
});

test("next: a request is followed through withAuth, services and barrels to the Prisma tables", async () => {
  const { backend: be } = await indexProject(app);
  const del = traceEndpoint(be!, "DELETE /api/users/{id}");
  assert.deepEqual(del.steps.map((s) => s.node.name), ["proxy.proxy", "auth.withAuth", "api/(protected)/users/[id].DELETE", "user-service.removeUser"]);
  assert.deepEqual(del.entities.map((e) => [e.table, e.ops]), [["Order", ["write"]], ["users", ["write"]]]);
  assert.deepEqual(del.entities[1].columns, { id: "String", email: "String" }, "relations are not columns");
  const post = traceEndpoint(be!, "POST /api/orders");
  assert.deepEqual(post.steps.slice(1).map((s) => s.node.name), ["api/orders.POST", "order-service.OrderService.create", "order-service.OrderService.check"]);
  assert.equal(traceEndpoint(be!, "GET /api/auth/{...nextauth}").endpoint.before, undefined, "the matcher leaves api/auth out");
});

test("next: calls match exactly; what can't be known is not reported as broken", async () => {
  const { backend: be, frontend: fe } = await indexProject(app);
  const links = linkCalls(fe!, be!);
  assert.deepEqual(links.filter(isDrift).map((l) => `${l.call.method} ${l.call.url}`), [
    "GET /orders", "GET /api/user/1", "DELETE /api/orders", "GET /api/docs", "GET /api/internal/debug", "GET /api/broken", "GET /api/legacy/report",
  ]);
  assert.deepEqual(links.filter((l) => l.unsure).map((l) => l.call.url), ["{u}", "https://api.github.com/repos/x/y"]);
  assert.deepEqual(unusedEndpoints(links, be!).map((e) => e.id), ["POST /api/auth/{...nextauth}"]);
  assert.equal(matchEndpoint(be!, "/api/shop/a/b", "GET")[0].endpoint.id, "GET /api/shop/{...path?}");
  assert.equal(matchEndpoint(be!, "/api/docs", "GET").length, 0);
});

test("next: a literal route beats [id], a runtime segment is only 'unsure', third parties are left alone", async (t) => {
  const dir = tmp(t);
  put(dir, "package.json", `{"dependencies":{"next":"16","react":"19"}}`);
  put(dir, "app/api/logs/[id]/route.ts", "export async function GET() {}");
  put(dir, "app/api/logs/count/route.ts", "export async function GET() {}");
  put(dir, "app/api/jobs/[id]/pause/route.ts", "export const POST = createRoute({ schema: {}, handler: async () => work() });\nfunction work() {}");
  put(dir, "app/page.tsx", `export default function P({ q, id, action }) {
    fetch(\`/api/logs/count\${q}\`); fetch(\`/api/jobs/\${id}/\${action}\`, { method: "POST" });
    fetch(\`https://api.vercel.com/v9/logs/\${id}\`); fetch(\`\${process.env.NEXT_PUBLIC_BASE ?? ""}/api/logs/\${id}\`); return <p/>; }`);
  const { backend: be, frontend: fe } = await indexProject(dir);
  const links = linkCalls(fe!, be!);
  assert.deepEqual(links.map((l) => [l.status, l.endpoint?.id, !!l.unsure]), [
    ["matched", "GET /api/logs/count", false], ["unmatched", undefined, true], ["unmatched", undefined, true], ["matched", "GET /api/logs/{id}", false],
  ]);
  assert.deepEqual(traceEndpoint(be!, "POST /api/jobs/{id}/pause").steps.map((s) => s.node.name), ["api/jobs/[id]/pause.POST", "api/jobs/[id]/pause.work"]);
});

test("check: never green when nothing was checked", (t) => {
  const dir = tmp(t);
  put(dir, "package.json", `{"dependencies":{"react":"19"}}`);
  put(dir, "src/App.jsx", "export default function App() { fetch('/api/nope'); return <p/>; }");
  const none = cli("check", dir);
  assert.equal(none.code, 1);
  assert.match(none.out, /nothing was checked: no backend was found/);
  assert.doesNotMatch(none.out, /no problems/);
  assert.equal(cli("check", dir, "--warn-only").code, 0);
  assert.equal(JSON.parse(cli("check", dir, "--json").out).ok, false);
});

function repo(t: TestContext) {
  const dir = tmp(t);
  cpSync(app, dir, { recursive: true, filter: (f) => !f.includes(".flowtrace") });
  rmSync(path.join(dir, "src/app/users/broken.tsx"));
  git(dir, "init", "-q", "-b", "main"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  return { dir, api: path.join(dir, "src/app/api"), run: async () => (await verifyChange({ frontend: dir, backend: dir })).diff };
}

test("verify (next): renaming a route folder breaks its callers and names the new path", async (t) => {
  const { api, run } = repo(t);
  renameSync(path.join(api, "(protected)/users"), path.join(api, "(protected)/members"));
  const d = await run();
  assert.deepEqual(d.breaks.map((b) => b.title).sort(), ["DELETE /api/users/{id}", "GET /api/users/{id}"]);
  assert.match(d.breaks[0].detail, /was changed to \w+ \/api\/members\/\{id\}/);
  assert.deepEqual(d.breaks[0].screens, ["UsersPage"]);
});

test("verify (next): moving a route between groups is harmless; dropping an exported method is not", async (t) => {
  const { api, run } = repo(t);
  mkdirSync(path.join(api, "(open)"));
  renameSync(path.join(api, "(protected)/users"), path.join(api, "(open)/users"));
  assert.deepEqual((await run()).breaks, []);
  const f = path.join(api, "(open)/users/[id]/route.ts");
  writeFileSync(f, readFileSync(f, "utf8").replace("export const DELETE", "const DELETE"));
  const d = await run();
  assert.deepEqual(d.breaks.map((b) => b.title), ["DELETE /api/users/{id}"]);
  assert.match(d.breaks[0].detail, /was removed/);
});

test("verify: adding the first backend, or having none, is explained in terms of the user's own folder", async (t) => {
  const { dir, api, run } = repo(t);
  rmSync(path.join(dir, "src/pages"), { recursive: true });
  renameSync(api, path.join(dir, "parked"));
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "no api");
  await assert.rejects(run(), (e: Error) => e.message.includes(dir) && !e.message.includes("flowtrace-base") && /No supported backend/.test(e.message));
  renameSync(path.join(dir, "parked"), api);
  const d = await run();
  assert.deepEqual(d.breaks, []);
  assert.match(renderDiff(d, "HEAD"), /Fixed by this change/);
});

test("next in front of a separate backend: its route handlers are a proxy, so their calls are checked", async (t) => {
  const web = tmp(t);
  put(web, "package.json", `{"dependencies":{"next":"16","react":"19"}}`);
  put(web, "app/api/proxy/route.ts", "export async function GET() { return fetch('http://localhost:4000/api/nothing-here'); }");
  const r = cli("check", web, path.join(here, "fixtures/express-api"));
  assert.equal(r.code, 1);
  assert.match(r.out, /nothing-here/);
});

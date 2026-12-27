/** Patterns that broke flowtrace on real open-source projects (Plane, InvenTree, ThingsBoard, JHipster, papermark, inbox-zero, Juice Shop). */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { indexBackend, indexFrontendOnly, indexProject } from "../src/indexers/project.js";
import { isDrift, linkCalls, type CallLink } from "../src/trace/flow.js";

async function project<T>(files: Record<string, string>, run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(tmpdir(), "flowtrace-rw-"));
  try {
    for (const [f, s] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, f)), { recursive: true }); await writeFile(path.join(root, f), s); }
    return await run(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}
const show = (ls: CallLink[]) => ls.map((l) => `${l.call.method} ${l.call.url} -> ${l.endpoint?.id ?? (l.unsure ? "?" : "MISSING")}`).sort();

test("Django: splatted, imported and conditional url lists, helpers, an app called build", async () => {
  await project({
    "manage.py": "", "shop/settings.py": 'ROOT_URLCONF = "shop.urls"',
    "shop/urls.py": `from django.urls import include, path
import build.api
from users import urls as user_module
api = [
    path("build/", include(build.api.build_urls)),
    path("things/", include("things.urls")),
    path("users/", include(user_module)),
]
urlpatterns = [path("api/", include(api))]
if settings.DEBUG:
    try:
        import debug_toolbar
        urlpatterns = [path("__debug__/", include("debug_toolbar.urls"))] + urlpatterns
    except ImportError:
        pass`,
    "build/__init__.py": "",
    "build/api.py": `from django.urls import include, path
from shop.helpers import meta_path
from .views import BuildList, BuildDetail
build_urls = [
    path("<int:pk>/", include([meta_path(BuildDetail), path("", BuildDetail.as_view())])),
    path("", BuildList.as_view()),
]`,
    "build/views.py": "class BuildList(APIView):\n    def get(self, request): pass\nclass BuildDetail(APIView):\n    def get(self, request, pk): pass\n    def delete(self, request, pk): pass",
    "shop/helpers.py": 'from django.urls import path\nfrom build.views import BuildDetail\ndef meta_path(view):\n    """Metadata route."""\n    return path("metadata/", BuildDetail.as_view())',
    "things/__init__.py": "",
    "things/urls/__init__.py": "from .a import urlpatterns as a_urls\nfrom .b import urlpatterns as b_urls\nurlpatterns = [*a_urls, *b_urls]",
    "things/urls/a.py": 'from django.urls import path\nfrom things.views import AView\nurlpatterns = [path("a/", AView.as_view())]',
    "things/urls/b.py": 'from django.urls import path\nfrom things.views import AView\nurlpatterns = [path("b/<uuid:id>/", AView.as_view())]',
    "things/views/__init__.py": "from .a import AView",
    "things/views/a.py": "class AView(APIView):\n    def post(self, request): pass",
    "users/__init__.py": "", "users/urls.py": 'from django.urls import path\nfrom . import views\nurlpatterns = [path("me/", views.me)]',
    "users/views.py": '@api_view(["GET"])\ndef me(request): pass',
  }, async (root) => {
    const g = await indexBackend(root);
    assert.deepEqual(g.endpoints.map((e) => e.id).sort(), [
      "DELETE /api/build/{pk}", "DELETE /api/build/{pk}/metadata", "GET /api/build", "GET /api/build/{pk}", "GET /api/build/{pk}/metadata",
      "GET /api/users/me", "POST /api/things/a", "POST /api/things/b/{id}",
    ]);
    assert.ok(!g.warnings.some((w) => /never include/.test(w)), g.warnings.join("\n"));
  });
});

test("Spring: paths built from constants, a variable called constructor, framework URLs", async () => {
  await project({
    "pom.xml": "<project/>",
    "src/main/java/x/Urls.java": 'package x; public class Urls { public static final String ROOT = "/api"; public static final String TELEMETRY = ROOT + "/telemetry"; }',
    "src/main/java/x/ImageController.java": `package x; import org.springframework.web.bind.annotation.*;
@RestController public class ImageController {
  private static final String IMAGE_URL = "/api/images/{key}";
  @GetMapping(IMAGE_URL + "/info") public String info() { Object constructor = find(); constructor.toString(); return ""; }
  @DeleteMapping(value = IMAGE_URL) public void remove() {}
}`,
    "src/main/java/x/TelemetryController.java": `package x; import org.springframework.web.bind.annotation.*;
@RestController @RequestMapping(Urls.TELEMETRY) public class TelemetryController { @RequestMapping(value = "/{id}", method = RequestMethod.GET) public String get() { return ""; } }`,
    "src/main/java/x/Security.java": "package x; @EnableWebSecurity public class Security { SecurityFilterChain chain(HttpSecurity http) { return null; } }",
    "web/package.json": '{"dependencies":{"react":"19.0.0"}}',
    "web/src/api.ts": `import axios from "axios";
export const login = () => axios.post("/api/auth/login");
export const health = () => axios.get(\`\${SERVER_API_URL}management/health\`);
export const info = (k: string) => axios.get(\`\${SERVER_API_URL}api/images/\${k}/info\`);
export const list = (q: any, type: string) => axios.get(\`/api/telemetry/1\${q.toQuery()}&type=\${type}\`);
export const lost = () => axios.get("/api/nothing");`,
  }, async (root) => {
    const be = await indexBackend(root), fe = await indexFrontendOnly(path.join(root, "web"));
    assert.deepEqual(be.endpoints.map((e) => e.id).sort(), ["DELETE /api/images/{key}", "GET /api/images/{key}/info", "GET /api/telemetry/{id}"]);
    const ls = linkCalls(fe, be);
    assert.deepEqual(show(ls), [
      "GET /api/nothing -> MISSING", "GET /api/telemetry/1{toQuery}&type={type} -> GET /api/telemetry/{id}", "GET {SERVER_API_URL}api/images/{k}/info -> GET /api/images/{key}/info",
      "GET {SERVER_API_URL}management/health -> ?", "POST /api/auth/login -> ?",
    ]);
    assert.match(ls.find((l) => /login/.test(l.call.url))!.unsure!, /Spring Security/);
  });
});

test("Next.js: routes in folders called public or build, default handler re-exported from elsewhere, `${id ?? \"\"}`", async () => {
  await project({
    "package.json": '{"dependencies":{"next":"16.0.0","react":"19.0.0"}}', "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./*"]}}}',
    "app/api/public/bookings/route.ts": "export async function POST() { return new Response(); }",
    "app/api/build/route.ts": "export async function GET() { return new Response(); }",
    "pages/api/rooms/generate.ts": 'export { default } from "@/ee/generate";',
    "ee/generate.ts": 'export default async function handle(req, res) { if (req.method !== "POST") return res.status(405).end(); res.end(); }',
    "app/api/rooms/[id]/groups/[groupId]/route.ts": "export async function GET() { return new Response(); }",
    "app/tools/Screen.tsx": `export function Screen({ id, group }) {
  fetch("/api/public/bookings", { method: "POST" }); fetch("/api/build"); fetch("/api/rooms/generate", { method: "POST" });
  fetch(\`/api/rooms/\${encodeURIComponent(id ?? "")}/groups/\${group}\`); fetch("http://localhost:8025/api/v1/messages"); return <p/>; }`,
    "public/app.js": 'fetch("/api/never")',
  }, async (root) => {
    const { frontend, backend } = await indexProject(root);
    assert.deepEqual(show(linkCalls(frontend!, backend!)), [
      "GET /api/build -> GET /api/build", "GET /api/rooms/{id}/groups/{group} -> GET /api/rooms/{id}/groups/{groupId}", "GET http://localhost:8025/api/v1/messages -> ?",
      "POST /api/public/bookings -> POST /api/public/bookings", "POST /api/rooms/generate -> POST /api/rooms/generate",
    ]);
  });
});

test("frontend: service base classes, enums, rest arguments, edited URLs", async () => {
  await project({
    "api/package.json": '{"dependencies":{"express":"5.0.0"}}',
    "api/server.js": `const express = require("express"); const app = express();
app.get("/api/hooks/:id", (q, r) => r.end()); app.patch("/api/hooks/:id", (q, r) => r.end()); app.get("/api/user/tokens", (q, r) => r.end());
app.get("/api/labels", (q, r) => r.end()); app.delete("/api/labels/:id", (q, r) => r.end()); app.get("/api/notes", (q, r) => r.end()); app.listen(1);`,
    "web/package.json": '{"dependencies":{"react":"19.0.0","axios":"1.0.0"}}',
    "web/src/base.ts": `import { create } from "axios";
export abstract class APIService {
  private client;
  constructor(baseURL: string) { this.client = create({ baseURL }); }
  get(url: string, params = {}) { return this.client.get(url, params); }
  patch(url: string, data = {}) { return this.client.patch(url, data); }
}`,
    "web/src/hooks.ts": `import { APIService } from "./base";
export class HookService extends APIService {
  constructor() { super(API_BASE_URL); }
  async one(id: string) { return this.get(\`/api/hooks/\${id}/\`).then((r) => r.data); }
  async save(id: string, d: any) { return this.patch(\`/api/hooks/\${id}/\`, d); }
  async gone() { return this.get("/api/removed/"); }
}`,
    "web/src/labels.ts": `import axios from "axios"; import { entityUrl } from "./entity-url"; import { Api, apiUrl } from "./enum";
class Labels { protected url = \`\${serverApiUrl}api/labels\`; }
export class LabelService extends Labels {
  all() { return axios.get(this.url); }
  remove(id: number) { return axios.delete(entityUrl(this.url, id)); }
}
export const tokens = () => axios.get(Api.tokens);
export const note = (id: number) => axios.patch(apiUrl(Api.notes, id));
const labelPath = (id: string, sub?: string) => { const p = \`/api/labels/\${id}\`; return sub ? \`\${p}/\${sub}\` : p; };
export const drop = (id: string) => axios.delete(labelPath(id));
const keyOf = (src: string) => { if (!src) return ""; return src.split("/").pop(); };
export const dropBySrc = (src: string) => axios.delete(\`/api/labels/\${keyOf(src)}/\`);
export const script = () => fetch("/js/widget.umd.cjs");
export const search = (q: string) => { let url = "/api/notes"; if (q) url += "?q=" + q; return axios.get(url); };`,
    "web/src/entity-url.ts": 'export const entityUrl = (base: string, ...ids: (string | number)[]) => [base, ...ids.map((p) => encodeURIComponent(p))].join("/");',
    "web/src/enum.ts": `export enum Api { tokens = "/api/user/tokens", notes = "notes/" }
export function apiUrl(endpoint: Api, pk?: any) { let url = endpoint; if (!url.startsWith("/")) { url = "/api/" + url; } if (pk) { url += pk + "/"; } return url; }`,
  }, async (root) => {
    const be = await indexBackend(path.join(root, "api")), fe = await indexFrontendOnly(path.join(root, "web"));
    const ls = linkCalls(fe, be);
    assert.deepEqual(show(ls).map((s) => s.replace(/\{(baseURL|serverApiUrl)\}\/?/, "/")).sort(), [
      "DELETE /api/labels/{id} -> DELETE /api/labels/{id}", "DELETE /api/labels/{id} -> DELETE /api/labels/{id}", "DELETE /api/labels/{keyOf}/ -> DELETE /api/labels/{id}", "GET /js/widget.umd.cjs -> ?", "GET /api/hooks/{id}/ -> GET /api/hooks/{id}", "GET /api/labels -> GET /api/labels", "GET /api/notes -> GET /api/notes", "GET /api/removed/ -> MISSING",
      "GET /api/user/tokens -> GET /api/user/tokens", "PATCH /api/hooks/{id}/ -> PATCH /api/hooks/{id}", "PATCH notes/ -> ?",
    ].sort());
    assert.equal(ls.filter(isDrift).length, 1);
  });
});

test("Express: a library that generates routes turns \"missing\" into \"can't tell\"", async () => {
  await project({
    "package.json": '{"dependencies":{"express":"5.0.0","finale-rest":"1.0.0","react":"19.0.0"}}',
    "server.js": 'const express = require("express"); const finale = require("finale-rest"); const app = express(); app.get("/api/me", (q, r) => r.end()); finale.initialize({ app });',
    "src/App.jsx": 'export function App() { fetch("/api/me"); fetch("/api/Products"); return <p/>; }',
  }, async (root) => {
    const { frontend, backend } = await indexProject(root);
    assert.deepEqual(show(linkCalls(frontend!, backend!)), ["GET /api/Products -> ?", "GET /api/me -> GET /api/me"]);
  });
});

test("monorepo: each app's own @/ alias, and shared workspace packages", async () => {
  await project({
    "package.json": '{"workspaces":["apps/*","packages/*"]}',
    "apps/api/package.json": '{"name":"api","dependencies":{"express":"5.0.0"}}',
    "apps/api/server.js": 'const express = require("express"); const app = express(); app.get("/api/a", (q, r) => r.end()); app.get("/api/b", (q, r) => r.end()); app.get("/api/c", (q, r) => r.end()); app.listen(1);',
    "apps/web/package.json": '{"name":"web","dependencies":{"react":"19.0.0","axios":"1.0.0"}}',
    "apps/web/tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
    "apps/web/src/http.ts": 'import axios from "axios"; export const http = axios.create({ baseURL: "/api" });',
    "apps/web/src/Page.tsx": 'import { http } from "@/http"; import { getC } from "@acme/client"; export function Page() { http.get("/a"); getC(); return <p/>; }',
    "apps/admin/package.json": '{"name":"admin","dependencies":{"react":"19.0.0"}}',
    "apps/admin/tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./app/*"]}}}',
    "apps/admin/app/http.ts": 'import axios from "axios"; export const http = axios.create({ baseURL: "/api" });',
    "apps/admin/app/Page.tsx": 'import { http } from "@/http"; export function Admin() { http.get("/b"); return <p/>; }',
    "packages/client/package.json": '{"name":"@acme/client"}',
    "packages/client/src/index.ts": 'export const getC = () => fetch("/api/c");',
  }, async (root) => {
    const { frontend, backend } = await indexProject(root);
    assert.deepEqual(show(linkCalls(frontend!, backend!)), ["GET /api/a -> GET /api/a", "GET /api/b -> GET /api/b", "GET /api/c -> GET /api/c"]);
    const page = frontend!.units.find((u) => u.name === "Page")!;
    assert.ok(page.calls.some((c) => c.endsWith("#getC")), "the screen reaches the shared package");
  });
});

test("Express: stacked handlers, handler factories and JSON imports are not problems; a deleted handler is", async () => {
  const server = `const express = require("express"); const books = require("./books"); const security = require("./security"); const pkg = require("./package.json");
const app = express();
app.post("/api/books", security.check());
app.post("/api/books", (req, res, next) => { next(); });
app.post("/api/books", books.create);
app.get("/api/books", security.guard("a"), handle(books.list));
app.delete("/api/books/:id", books.remove);
app.get("/api/twice", (req, res) => res.end());
app.get("/api/twice", books.list);
app.listen(1);`;
  await project({
    "package.json": '{"dependencies":{"express":"5.0.0"}}', "server.js": server,
    "security.js": "exports.check = () => (req, res, next) => next(); exports.guard = (x) => (req, res, next) => next();",
    "books.js": "exports.create = (req, res) => res.end(); exports.list = (req, res) => res.end();",
  }, async (root) => {
    const g = await indexBackend(root);
    assert.deepEqual(g.warnings, ["DELETE /api/books/{id}: handler not resolved (server.js:7)", "duplicate route GET /api/twice: only the first one runs"]);
    const post = g.endpoints.find((e) => e.id === "POST /api/books")!;
    assert.equal(post.handler?.method, "create");
    assert.ok(post.before!.length >= 1);
    assert.equal(g.endpoints.find((e) => e.id === "GET /api/books")!.handler?.method, "list");
    assert.match(g.endpoints.find((e) => e.id === "GET /api/twice")!.handler!.method, /inline/);
  });
});

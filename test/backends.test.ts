import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexExpressBackend } from "../src/indexers/express.js";
import { indexDjangoBackend } from "../src/indexers/django.js";
import { indexProject } from "../src/indexers/project.js";
import { detectProject } from "../src/indexers/detect.js";
import { traceEndpoint } from "../src/trace/backend.js";
import { linkCalls, explainMiss } from "../src/trace/flow.js";
import type { ApiCall } from "../src/indexers/frontend.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ex = path.join(here, "fixtures", "express-api");
const dj = path.join(here, "fixtures", "django-api");

/* ---------------- detection ---------------- */

test("detects backend kind; a repo can be backend + frontend", async () => {
  assert.deepEqual(await detectProject(ex), { backend: "express", maybeFrontend: true });
  assert.equal((await detectProject(dj)).backend, "django");
  assert.equal((await detectProject(path.join(here, "fixtures", "shop"))).backend, "spring");
});

/* ---------------- Express ---------------- */

test("express: nested mounts across require/ESM, route() chains, path params", async () => {
  const g = await indexExpressBackend(ex);
  assert.deepEqual(g.endpoints.map((e) => e.id), [
    "GET /api/books", "POST /api/books", "GET /api/books/{id}", "PUT /api/books/{id}", "GET /api/users/me", "GET /health",
  ]);
  const put = g.endpoints.find((e) => e.id === "PUT /api/books/{id}")!;
  assert.equal(`${put.handler?.className}.${put.handler?.method}`, "books.update");
});

test("express: middleware order — router.use(protect) guards later mounts only", async () => {
  const g = await indexExpressBackend(ex);
  const names = (id: string) => (g.endpoints.find((e) => e.id === id)!.before ?? []).map((b) => b.method);
  assert.deepEqual(names("GET /api/books/{id}"), ["cors()", "express.json()"]);
  assert.deepEqual(names("PUT /api/books/{id}"), ["cors()", "express.json()", "protect", "admin"]);
  assert.deepEqual(names("GET /api/users/me"), ["cors()", "express.json()", "protect"]);
  // exported array handler: [validateBody, fn] -> validateBody is middleware, fn is "create"
  const post = g.endpoints.find((e) => e.id === "POST /api/books")!;
  assert.equal(post.handler?.method, "create");
  assert.deepEqual(post.before?.map((b) => b.method), ["cors()", "express.json()", "protect", "validateBody"]);
});

test("express: Mongoose + raw SQL data access through services", async () => {
  const g = await indexExpressBackend(ex);
  const t = traceEndpoint(g, "POST /api/books");
  assert.ok(t.steps.some((s) => s.node.name === "bookService.audit"));
  assert.deepEqual(t.entities.map((e) => `${e.table}:${e.ops}:${e.via}`).sort(), ["book_audit:write:sql", "books:write:mongoose"]);
  assert.deepEqual(Object.keys(t.entities.find((e) => e.table === "books")!.columns!), ["title", "author", "copies"]);
  const me = traceEndpoint(g, "GET /api/users/me");
  assert.deepEqual(me.entities.map((e) => `${e.table}:${e.ops}`), ["app_users:read"]);
});

test("express: reports unmounted routers and missing requires", async () => {
  const g = await indexExpressBackend(ex);
  assert.ok(g.warnings.some((w) => /routes\/admin\.js is never mounted/.test(w)), g.warnings.join("\n"));
  assert.ok(g.warnings.some((w) => /bookService\.js: require\('\.\/mailer'\)/.test(w)));
  assert.deepEqual(g.unreachable?.map((u) => `${u.method} ${u.path}`), ["DELETE /purge"]);
});

test("mixed repo: frontend index skips server files; drift explains method mismatch", async () => {
  const res = await indexProject(ex);
  assert.ok(res.backend && res.frontend);
  assert.ok(res.frontend.apiCalls.every((c) => c.loc.file.startsWith("client/")), "no server files in frontend index");
  const links = linkCalls(res.frontend, res.backend);
  const del = links.find((l) => l.call.method === "DELETE")!;
  assert.equal(del.status, "unmatched");
  assert.match(del.note!, /not for DELETE \(backend has GET, PUT\)/);
  assert.equal(links.filter((l) => l.status === "matched").length, 2);
});

/* ---------------- Django ---------------- */

test("django: ROOT_URLCONF → include → DefaultRouter, mixins, @action, generics, re_path", async () => {
  const g = await indexDjangoBackend(dj);
  const own = g.endpoints.filter((e) => e.source === "django").map((e) => e.id);
  assert.deepEqual(own, [
    "GET /api/order-history", "GET /api/order-history/{pk}",
    "GET /api/orders", "POST /api/orders",
    "GET /api/products", "POST /api/products", "DELETE /api/products/{pk}", "GET /api/products/{pk}",
    "PATCH /api/products/{pk}", "PUT /api/products/{pk}", "POST /api/products/{pk}/restock",
    "GET /api/stats/{year}",
  ]);
  // known library URLconf expanded
  assert.ok(g.endpoints.some((e) => e.id === "POST /api/auth/login" && e.source === "library"));
});

test("django: models → tables (db_table, app_label, FK _id, abstract parents, AUTH_USER_MODEL)", async () => {
  const g = await indexDjangoBackend(dj);
  const tables = Object.fromEntries(g.nodes.filter((n) => n.kind === "table").map((n) => [n.name, n.data!.columns]));
  assert.deepEqual(Object.keys(tables).sort(), ["catalog_products", "shop_customer", "shop_order"]);
  assert.equal((tables.shop_order as Record<string, string>).customer, "customer_id → Customer");
  assert.equal((tables.catalog_products as Record<string, string>).created, "DateTime");
  const user = traceEndpoint(g, "GET /api/auth/user");
  assert.equal(user.entities[0].table, "shop_customer", "dj_rest_auth user routes hit the custom user table");
});

test("django: reads vs writes per action, permissions, serializer fields", async () => {
  const g = await indexDjangoBackend(dj);
  const op = (id: string) => traceEndpoint(g, id).entities.map((e) => `${e.table}:${e.ops}`).join();
  assert.equal(op("GET /api/products"), "catalog_products:read");
  assert.equal(op("DELETE /api/products/{pk}"), "catalog_products:write");
  assert.equal(op("POST /api/products/{pk}/restock"), "catalog_products:write");
  assert.equal(op("POST /api/orders"), "shop_order:write");
  assert.equal(op("GET /api/stats/{year}"), "shop_order:read", "raw SQL in a function view");
  const perm = (id: string) => g.endpoints.find((e) => e.id === id)!.before?.map((b) => b.method);
  assert.deepEqual(perm("GET /api/products"), ["AllowAny"]);
  assert.deepEqual(perm("GET /api/orders"), ["IsAuthenticated"], "settings DEFAULT_PERMISSION_CLASSES");
  const dto = traceEndpoint(g, "GET /api/products").dtos[0];
  assert.deepEqual(Object.keys(dto.node.data!.fields as object), ["id", "name", "stock"]);
});

test("django: never-included urls.py is reported, and explains a frontend miss", async () => {
  const g = await indexDjangoBackend(dj);
  assert.ok(g.warnings.some((w) => /legacy\/urls\.py is never include\(\)d/.test(w)));
  const call = { method: "GET", url: "http://localhost:8000/api/old-orders/", unresolved: [] } as unknown as ApiCall;
  assert.match(explainMiss(call, g)!, /exists in legacy\/urls\.py, but urls\.py never include\(\)d/);
  const renamed = { method: "GET", url: "http://localhost:8000/api/product/{id}/", unresolved: [] } as unknown as ApiCall;
  assert.match(explainMiss(renamed, g)!, /closest is GET \/api\/products\/\{pk\}/);
});

test("django: get_queryset() counts as the view's table, in inherited actions and through get_object()", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync(path.join((await import("node:os")).tmpdir(), "ft-dj-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (f: string, s: string) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), s); };
  put("manage.py", "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'proj.settings')\n");
  put("proj/__init__.py", ""); put("proj/settings.py", "ROOT_URLCONF = 'proj.urls'\nINSTALLED_APPS = ['jobs']\n");
  put("proj/urls.py", "from django.urls import path, include\nurlpatterns = [path('api/', include('jobs.urls')), path('api/auth/', include('dj_rest_auth.urls'))]\n");
  put("jobs/__init__.py", "");
  put("jobs/models.py", "from django.db import models\nclass Job(models.Model):\n    title = models.CharField()\nclass Team(models.Model):\n    name = models.CharField()\nclass Application(models.Model):\n    job = models.ForeignKey(Job, on_delete=models.CASCADE)\n");
  put("jobs/serializers.py", "from rest_framework import serializers\nfrom .models import Application\nclass AppSerializer(serializers.ModelSerializer):\n    class Meta:\n        model = Application\n        fields = ['id']\n");
  put("jobs/urls.py", "from rest_framework.routers import DefaultRouter\nfrom .views import ApplicationViewSet\nrouter = DefaultRouter()\nrouter.register(r'applications', ApplicationViewSet, basename='application')\nurlpatterns = router.urls\n");
  put("jobs/views.py", `from rest_framework import viewsets
from rest_framework.decorators import action
from .models import Application, Team
from .serializers import AppSerializer

class ApplicationViewSet(viewsets.ModelViewSet):
    serializer_class = AppSerializer

    def get_queryset(self):
        teams = Team.objects.filter(members=self.request.user)
        return Application.objects.filter(team__in=teams)

    @action(detail=True, methods=['get'])
    def summary(self, request, pk=None):
        return Response(self.get_object().id)

    @action(detail=False, methods=['get'])
    def ping(self, request):
        return Response('ok')
`);
  const g = await indexDjangoBackend(dir);
  const ops = (id: string) => traceEndpoint(g, id).entities.map((e) => `${e.table}:${e.ops}`).sort();
  assert.deepEqual(ops("GET /api/applications"), ["jobs_application:read", "jobs_team:read"]);
  assert.deepEqual(ops("GET /api/applications/{pk}"), ["jobs_application:read", "jobs_team:read"]);
  assert.deepEqual(ops("DELETE /api/applications/{pk}"), ["jobs_application:write", "jobs_team:read"]);
  assert.deepEqual(ops("POST /api/applications"), ["jobs_application:write"]);
  assert.deepEqual(ops("GET /api/applications/{pk}/summary"), ["jobs_application:read", "jobs_team:read"]);
  assert.deepEqual(ops("GET /api/applications/ping"), []);
  assert.deepEqual(ops("GET /api/auth/user"), ["auth_user:read"]);
  assert.deepEqual(ops("PUT /api/auth/user"), ["auth_user:write"]);
});

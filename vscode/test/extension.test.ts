/**
 * Runs the real bundled extension (dist/extension.js) against a mocked `vscode` module
 * on the flowtrace test fixtures.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Module from "node:module";
import { createRequire } from "node:module";
import * as vscode from "./mock-vscode.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(here, "..");
const fx = (p: string) => path.resolve(extRoot, "..", "test", "fixtures", p);

// route `require("vscode")` inside the bundle to the mock
const origLoad = (Module as any)._load;
(Module as any)._load = function (req: string, ...rest: unknown[]) { return req === "vscode" ? vscode : origLoad.call(this, req, ...rest); };
const require = createRequire(import.meta.url);

async function activate(workspace: string, config: Record<string, unknown> = {}) {
  vscode.reset();
  vscode.state.workspace = workspace;
  vscode.state.config = config;
  delete require.cache[path.join(extRoot, "dist", "extension.js")];
  const ext = require(path.join(extRoot, "dist", "extension.js"));
  const subs: { dispose(): void }[] = [];
  const api = ext.activate({ extensionPath: extRoot, subscriptions: subs });
  await api.refresh();
  return { api, dispose: () => subs.forEach((s) => s.dispose()) };
}
const lenses = (file: string) => vscode.codeLensProviders[0].provideCodeLenses({ uri: vscode.Uri.file(file) }).map((l: any) => l.command.title as string);
const tree = () => {
  const t = vscode.trees[0];
  return Object.fromEntries(t.getChildren().map((g: any) => [t.getTreeItem(g).label, t.getChildren(g).map((c: any) => t.getTreeItem(c).label)]));
};

let current: { dispose(): void } | undefined;
beforeEach(() => current?.dispose());

test("mixed React + Express repo: status bar, Problems panel, CodeLens, sidebar", async () => {
  const { api, dispose } = await activate(fx("express-api"));
  current = { dispose };
  assert.equal(vscode.statusBar.text, "$(warning) flowtrace: 3");
  assert.match(api.summary(), /6 endpoints \(express\) · 2\/3 calls matched · 3 problem\(s\)/);

  // Problems panel: the DELETE call at its line, the unmounted router, the missing require at its line
  const page = vscode.diagnostics.get(fx("express-api/client/src/BookPage.jsx"))!;
  assert.equal(page.length, 1);
  assert.equal(page[0].code, "no-backend-route");
  assert.equal(page[0].range.start.line + 1, 10);
  assert.match(page[0].message, /No backend route for DELETE .*not for DELETE \(backend has GET, PUT\)/);
  assert.equal(vscode.diagnostics.get(fx("express-api/routes/admin.js"))![0].code, "broken-wiring");
  const svc = vscode.diagnostics.get(fx("express-api/services/bookService.js"))![0];
  assert.equal(svc.range.start.line + 1, 3, "points at the require('./mailer') line");

  // CodeLens on the frontend file
  const fe = lenses(fx("express-api/client/src/BookPage.jsx"));
  assert.ok(fe.some((t) => /flowtrace: show flow \(3 calls, 1 ✗\)/.test(t)), fe.join("\n"));
  assert.ok(fe.includes("⇒ GET /api/books/{id} → books.get"));
  assert.ok(fe.includes("⇒ PUT /api/books/{id} → books.update"));
  assert.ok(fe.some((t) => t.startsWith("✗ no backend route")));
  // CodeLens on the backend handler file
  const be = lenses(fx("express-api/controllers/books.js"));
  assert.ok(be.some((t) => t.includes("PUT /api/books/{id} · called by BookPage")), be.join("\n"));
  assert.ok(be.some((t) => t.includes("GET /api/books · no frontend caller")));

  // sidebar
  const t = tree();
  assert.deepEqual(t["Screens (1)"], ["BookPage"]);
  assert.equal(t["Endpoints (6)"].length, 6);
  assert.equal(t["Problems (3)"].length, 3);
});

test("diagram panel: CSP + bundled Mermaid, focus on a screen, click → opens the code", async () => {
  const { api, dispose } = await activate(fx("express-api"));
  current = { dispose };
  await vscode.commandsRegistry.get("flowtrace.showFlow")!("BookPage");
  assert.equal(vscode.panels.length, 1);
  const p = vscode.panels[0];
  const html = p.webview.html;
  assert.match(html, /Content-Security-Policy.*script-src 'nonce-/);
  assert.match(html, /<script nonce="[^"]+" src="vscode-webview:\/\/mock.*media\/mermaid\.min\.js"><\/script>/);
  assert.match(html, /window\.__FLOWTRACE_FOCUS__ = \{"kind":"screens","name":"BookPage"\}/);
  assert.doesNotMatch(html, /src="https:\/\/cdn/, "no remote scripts inside VS Code");
  const data = JSON.parse(html.slice(html.indexOf('type="application/json">') + 24, html.indexOf("</script>")));
  assert.equal(data.locs["screen:BookPage"].file, fx("express-api/client/src/BookPage.jsx"));
  assert.equal(data.locs["p:books"].file, fx("express-api/controllers/books.js"));

  // the page asks to open a file
  p.send({ type: "open", file: fx("express-api/controllers/books.js"), line: 6 });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(vscode.calls.opened.at(-1), { file: fx("express-api/controllers/books.js"), line: 6 });

  // second command reuses the panel and posts a focus message
  await vscode.commandsRegistry.get("flowtrace.showEndpoint")!("PUT /api/books/{id}");
  assert.equal(vscode.panels.length, 1);
  assert.deepEqual(p.posted.at(-1), { type: "focus", kind: "endpoints", name: "PUT /api/books/{id}" });
  void api;
});

test("show flow for the component under the cursor; quick pick when there isn't one", async () => {
  const { dispose } = await activate(fx("express-api"));
  current = { dispose };
  vscode.state.activeEditor = { file: fx("express-api/client/src/BookPage.jsx"), line: 9 };
  await vscode.commandsRegistry.get("flowtrace.showFlow")!();
  assert.match(vscode.panels[0].webview.html, /__FLOWTRACE_FOCUS__ = \{"kind":"screens","name":"BookPage"\}/);

  vscode.state.activeEditor = undefined;
  vscode.state.quickPickAnswer = "GET /api/users/me";
  await vscode.commandsRegistry.get("flowtrace.showEndpoint")!();
  assert.ok(vscode.calls.quickPickItems.includes("GET /api/users/me"));
  assert.deepEqual(vscode.panels[0].posted.at(-1), { type: "focus", kind: "endpoints", name: "GET /api/users/me" });
});

test("frontend and backend in different folders via settings", async () => {
  const { api, dispose } = await activate(fx("shop-web"), { backendPath: "../shop" });
  current = { dispose };
  assert.match(api.summary(), /spring.*4\/5 calls matched · 1 problem/);
  const d = vscode.diagnostics.get(fx("shop-web/src/api/orders.ts"))!;
  assert.match(d[0].message, /refund/);
  const lens = lenses(fx("shop-web/src/api/orders.ts"));
  assert.ok(lens.includes("⇒ POST /shop/api/v1/orders/{id}/cancel → OrderController.cancel"), lens.join("\n"));
  const be = lenses(fx("shop/src/main/java/com/acme/shop/web/OrderController.java"));
  assert.ok(be.some((t) => t.includes("GET /shop/api/v1/orders/{id} · called by OrderPage")), be.join("\n"));
});

test("Django backend; re-index on save", async () => {
  const { dispose } = await activate(fx("django-api"));
  current = { dispose };
  assert.equal(vscode.statusBar.text, "$(warning) flowtrace: 1", "legacy/urls.py never included");
  assert.ok(vscode.diagnostics.get(fx("django-api/legacy/urls.py")));
  const views = lenses(fx("django-api/shop/views.py"));
  assert.ok(views.some((t) => t.includes("POST /api/products/{pk}/restock")), views.join("\n"));

  const before = vscode.outputLines.filter((l) => l.includes("indexed in")).length;
  vscode.fireSave(fx("django-api/shop/views.py"));
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(vscode.outputLines.filter((l) => l.includes("indexed in")).length, before + 1);
  vscode.fireSave(fx("django-api/node_modules/x.js"));
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(vscode.outputLines.filter((l) => l.includes("indexed in")).length, before + 1, "ignores node_modules");
});

test("no folder open: stays quiet", async () => {
  vscode.reset();
  vscode.state.workspace = "";
  delete require.cache[path.join(extRoot, "dist", "extension.js")];
  const ext = require(path.join(extRoot, "dist", "extension.js"));
  const subs: { dispose(): void }[] = [];
  ext.activate({ extensionPath: extRoot, subscriptions: subs });
  assert.equal(vscode.statusBar.shown, false);
  subs.forEach((s) => s.dispose());
});

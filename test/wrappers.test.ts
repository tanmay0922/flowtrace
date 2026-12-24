import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexFrontend } from "../src/indexers/frontend.js";
import { indexProject } from "../src/indexers/project.js";
import { isDrift, linkCalls } from "../src/trace/flow.js";

function project(t: TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), "ft-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [f, s] of Object.entries({ "package.json": `{"dependencies":{"react":"19"}}`, ...files })) { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), s); }
  return dir;
}
const calls = async (t: TestContext, files: Record<string, string>) => (await indexFrontend(project(t, files))).apiCalls.map((c) => `${c.method} ${c.url} @${c.loc.file.split("/").pop()}:${c.loc.line}`).sort((a, b) => (a.split("@")[1] < b.split("@")[1] ? -1 : a.split("@")[1] > b.split("@")[1] ? 1 : 0));

test("wrappers: object of verbs over request(path, options)", async (t) => {
  assert.deepEqual(await calls(t, {
    "src/http.ts": `const BASE = "/api";
async function request(path: string, options: RequestInit = {}) {
  return fetch(\`\${BASE}\${path}\`, { headers: {}, ...options });
}
export const http = {
  get: (path: string) => request(path),
  post: (path: string, body: unknown) => request(path, { method: "POST", body: JSON.stringify(body) }),
  remove(path: string) { return request(path, { method: "DELETE" }); },
};`,
    "src/Page.tsx": `import { http } from "./http";
export function Page({ id }) {
  http.get("/users");
  http.post(\`/users/\${id}/ban\`, {});
  http.remove("/users/" + id);
  return <p/>;
}`,
  }), ["GET /api/users @Page.tsx:3", "POST /api/users/{id}/ban @Page.tsx:4", "DELETE /api/users/{id} @Page.tsx:5"]);
});

test("wrappers: hook → useCallback → httpGet → request(method, url), through a barrel and URL helpers", async (t) => {
  assert.deepEqual(await calls(t, {
    "src/lib/url.ts": `const trim = (v: string) => v.replace(/^\\/+/, '');
export function apiUrl(url: string, opts: { base?: string } = {}) {
  if (/^https?:/.test(url)) return url;
  const { base = process.env.NOPE || '' } = opts;
  return \`\${base}/api/\${trim(url)}\`;
}
export function build(path: string, params: object = {}) { const q = String(new URLSearchParams(params as any)); return q ? \`\${path}?\${q}\` : path; }`,
    "src/lib/fetch.ts": `import { build } from './url';
export async function request(method: string, url: string, body?: string) { return fetch(url, { method, body }).then((r) => r.json()); }
export const httpGet = (path: string, params = {}) => request('GET', build(path, params));
export const httpDelete = (path: string) => request('delete', path);`,
    "src/hooks/useApi.ts": `import { useCallback } from 'react';
import { apiUrl } from '../lib/url';
import { httpGet, httpDelete } from '../lib/fetch';
export function useApi() {
  const getUrl = (url: string) => { return apiUrl(url); };
  return { get: useCallback(async (url: string, params = {}) => httpGet(getUrl(url), params).then((x) => x), []), del: useCallback(async (url: string) => httpDelete(getUrl(url)), []) };
}`,
    "src/hooks/index.ts": `export * from './useApi';`,
    "src/Sites.tsx": `import { useApi } from './hooks';
export function Sites({ id }) {
  const { get, del: remove } = useApi();
  const api = useApi();
  useQuery({ queryFn: () => get(\`/websites/\${id}/stats\`, { a: 1 }) });
  const onClick = async () => { await remove(\`/websites/\${id}\`); };
  api.get('/me');
  return <p onClick={onClick}/>;
}`,
  }), ["GET /api/websites/{id}/stats?{newURLSearchParams} @Sites.tsx:5", "DELETE /api/websites/{id} @Sites.tsx:6", "GET /api/me?{newURLSearchParams} @Sites.tsx:7"]);
});

test("wrappers: classes, instances, inheritance, destructured options and array paths", async (t) => {
  assert.deepEqual(await calls(t, {
    "src/client.ts": `import axios from "axios";
class Base { protected send(method: string, path: string) { return axios.request({ url: "/api" + path, method }); } }
export class Client extends Base {
  list(resource: string) { return this.send("GET", \`/\${resource}\`); }
  drop(resource: string, id: string) { return this.send("DELETE", \`/\${resource}/\${id}\`); }
}
export const client = new Client();
export async function call({ url, method = "GET", path = [] }: Opts) {
  const tail = path.map((p) => \`/\${encodeURIComponent(p)}\`).join("");
  return fetch(\`/api/\${url}\${tail}\`, { method, ...(url && { headers: {} }) });
}`,
    "src/Page.tsx": `import { client, call } from "./client";
export function Page({ id }) {
  client.list("orders");
  client.drop("orders", id);
  call({ url: "teams" });
  call({ url: "teams", method: "PATCH", path: [id, "members"] });
  return <p/>;
}`,
  }), ["GET /api/orders @Page.tsx:3", "DELETE /api/orders/{id} @Page.tsx:4", "GET /api/teams @Page.tsx:5", "PATCH /api/teams/{id}/members @Page.tsx:6"]);
});

test("wrappers: a plain service function keeps its own call; loops and unknown callers don't hang or invent URLs", async (t) => {
  assert.deepEqual(await calls(t, {
    "src/a.ts": `export const getUser = (id: string) => fetch(\`/api/users/\${id}\`);
export const search = (query: string) => fetch(\`/api/search\${query}\`);
export function loop(path: string, n: number): any { return n ? loop(path, n - 1) : fetch(path); }
export const ping = (url: string) => pong(url); const pong = (url: string): any => ping(url);
export const lonely = (path: string) => fetch("/api" + path);`,
    "src/Page.tsx": `import { getUser, search, loop, ping } from "./a";
export function Page({ id }) { getUser(id); search("?q=1"); loop("/api/loop", 2); ping("/x"); return <p/>; }`,
  }), ["GET /api/loop @Page.tsx:2", "GET /api/users/{id} @a.ts:1", "GET /api/search{query} @a.ts:2", "GET /api{path} @a.ts:5"]);
});

test("wrappers: a typo behind a wrapper is caught; public files, unused wrappers and `${type}s` are not", async (t) => {
  const dir = project(t, {
    "package.json": `{"dependencies":{"next":"16","react":"19"}}`,
    "next.config.js": `const all = []; all.push({ source: '/:path*', headers: [] }); all.push({ source: SCRIPT, destination: 'https://cdn.example.com/x.js' }); module.exports = { headers: async () => all };`,
    "app/api/users/route.ts": "import { helper } from '../../../lib/http'; export async function GET() { return helper(); }",
    "app/api/sites/[id]/segments/route.ts": "export async function GET() {}",
    "public/intl/en.json": "{}",
    "lib/http.ts": "export const helper = () => 1;\nexport const join = (p: string) => '/api' + p;",
    "lib/get.ts": "import { join } from './http';\nexport const get = (path: string) => fetch(join(path));\nexport const unused = (path: string) => fetch('/api' + path, { method: 'PUT' });",
    "app/page.tsx": "import { get } from '../lib/get';\nexport default function P({ id, type, lang }) { get('/users'); get('/user'); get(`/sites/${id}/${type}s`); fetch(`/intl/${lang}.json`); return <p/>; }",
  });
  const { backend, frontend } = await indexProject(dir);
  const links = linkCalls(frontend!, backend!);
  assert.deepEqual(links.filter(isDrift).map((l) => l.call.url), ["/api/user"]);
  assert.deepEqual(links.filter((l) => l.unsure).map((l) => l.call.url).sort(), ["/api/sites/{id}/{type}s", "/api{path}", "/intl/{lang}.json"]);
});

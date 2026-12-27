# flowtrace

**See how your frontend actually talks to your backend, and catch it when they stop matching.**

[![CI](https://github.com/tanmay0922/flowtrace/actions/workflows/ci.yml/badge.svg)](https://github.com/tanmay0922/flowtrace/actions/workflows/ci.yml)
![license](https://img.shields.io/badge/license-MIT-blue)
![backends](https://img.shields.io/badge/backends-Spring%20Boot%20%C2%B7%20Express%20%C2%B7%20Django%20%C2%B7%20Next.js-informational)
![frontends](https://img.shields.io/badge/frontends-React%20%C2%B7%20Angular%20%C2%B7%20Next.js-informational)

![flowtrace finding three broken API calls in a Next.js + Django app, then passing after the fix](docs/demo.gif)

Frontend developers ask "where does this screen's data come from?" and "why does this call 404?" all the time.
flowtrace answers from the code itself, using static analysis rather than guesswork:

**component → hook / service → HTTP call → endpoint → middleware → controller → service → repository → table**

with file:line for every hop. It also flags **drift**: frontend calls that hit no backend route, and backend routes
that exist in code but are never wired up.

## In VS Code

The **flowtrace extension** puts all of this next to your code: an app map and sequence diagrams you can click
through to the source, CodeLens above components, API calls and route handlers, and drift warnings in the Problems
panel. Install it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=tanmay0922.flowtrace-vscode)
(search **flowtrace** in Extensions, or `code --install-extension tanmay0922.flowtrace-vscode`).
See [vscode/README.md](vscode/README.md). In Cursor, install the `.vsix` from a
[CI run](https://github.com/tanmay0922/flowtrace/actions/workflows/ci.yml) (Artifacts › `flowtrace-vsix`).

## Quick start

No install needed (Node 20+):

```bash
npx -y flowtrace-mcp check  ./my-app                 # CI gate: drift + broken wiring, exit 1 on problems
npx -y flowtrace-mcp calls  ./my-app                 # every frontend call → the backend handler it hits
npx -y flowtrace-mcp flow   ./my-app OrderPage       # full round trip from a component
npx -y flowtrace-mcp trace  ./my-api '/orders/{id}' -m GET   # one endpoint, down to the tables
```

Pass one path when the frontend and backend live in the same repo, or two (`<frontend> <backend>`) when they don't.
Or install it: `npm i -g flowtrace-mcp`, then run `flowtrace …`.

## Found in the wild

flowtrace's first real run was on my own side projects. It found these bugs (each fixed in a PR with tests):

| Repo | What flowtrace reported | Fix |
|---|---|---|
| Next.js + Django job board | `jobs/urls.py` never `include()`d, so **3 of 6 frontend calls hit nothing**; closest route `"jobs" vs "job-listings"` | [job-board#1](https://github.com/tanmay0922/job-board/pull/1) |
| React + Express library | protected book router never mounted, so **`POST /api/books` ran with no auth** | [library#1](https://github.com/tanmay0922/-Online-Library-Management-System/pull/1) |
| Express + Sequelize file service | 7 `require()`s pointing at files that don't exist, so **the upload routes were never registered** | [file-upload#1](https://github.com/tanmay0922/file-upload-microservice/pull/1) |

On the open-source `spring-petclinic-angular` + `spring-petclinic-rest` pair it matches **31 of 31** frontend calls,
including routes that only exist in an OpenAPI spec.

## Example: one screen, end to end

```
$ flowtrace flow ./petclinic-angular ./petclinic-rest OwnerDetailComponent

OwnerDetailComponent  [component]  owner-detail/owner-detail.component.ts:19
  OwnerService.getOwnerById  [service]  owners/owner.service.ts:52
    ⇢ GET http://localhost:9966/petclinic/api/owners/{ownerId}  (angular-http, owners/owner.service.ts:53, expects Owner)
      ⇒ GET /petclinic/api/owners/{ownerId}  match 1.00
        → [controller] OwnerRestControllerV1.getOwner
          → [service] ClinicServiceImpl.findOwnerById
            → [service] ClinicServiceImpl.findEntityById
            → [repository] SpringDataOwnerRepository.findById
          → [mapper] OwnerMapper.toOwnerDto
        tables: owners
        returns: OwnerDto { firstName, lastName, address, city, telephone, id, pets }
```

Add `--mermaid` to get the same flow as a sequence diagram.

## Diagrams

```bash
npx -y flowtrace-mcp diagram ./my-app             # → flowtrace-my-app.html
npx -y flowtrace-mcp diagram ./my-app -o ARCHITECTURE.md   # Mermaid markdown, renders on GitHub
```

One self-contained page you can open or share:

- **App map:** every screen → the endpoints it calls → the tables they read (dotted) and write (thick). Frontend calls with
  no backend route and routes that exist but aren't wired up show in red; endpoints no screen calls are greyed out.
- **Big projects:** an overview of areas (`billing`, `users`, …), then one map per area, so a 900-endpoint app still opens in about a second.
- **Screens:** a sequence diagram per component, through middleware and services, down to the database.
- **Endpoints:** a sequence diagram per route, with its tables and the screens that call it.
- **Problems:** the same list `flowtrace check` fails on.

Drag to pan, scroll to zoom, and "Copy Mermaid" pastes any diagram into your docs.

![App map: the job board before its fix, with three calls hitting no backend route and an un-included urls.py in red](docs/diagram-map.png)

![Sequence diagram for a screen: component → service → controller → mapper → service → repository → database](docs/diagram-screen.png)

## What it understands

**Frontend**
- Calls behind your own wrappers: `api.get(path)`, `const { get } = useApi()`, client classes, URL helpers and
  `request({ url, method })`, followed through as many layers as you have
- Angular `HttpClient` (`inject(HttpClient)` or constructor injection), axios (incl. `axios.create({ baseURL })`
  instances imported from other files), `fetch` (method from the options object)
- URLs built from string concatenation, template strings, class fields, local variables, imported constants,
  Angular `environment.ts`, and `.env` (`process.env.*`, `import.meta.env.*`)
- Component → service / hook / api-module call graph, `tsconfig` path aliases (`@/…`)
- React components detected by JSX, so Next.js pages in plain `.js` files count

**Backends:** Spring Boot, Express / Node, Django / DRF, Next.js API routes — auto-detected. A repo with both a frontend and a backend
(e.g. React + Express) is indexed as both.

**Express / Node**
- `express()` apps and `Router()`s mounted across files (`require` and ESM `import`), `router.route().get().put()` chains
- Middleware in order: `app.use(cors())`, `router.use(protect)` (guards only what's mounted after it), per-route
  `protect, admin`, express-validator checks, exported `[validate, handler]` arrays
- Data access: Mongoose and Sequelize models (with fields), Prisma, raw SQL in `pool.query()`
- Broken wiring: routers never mounted, `require()`s of files that don't exist

**Django / DRF**
- `ROOT_URLCONF` → `path()` / `re_path()` / `include()` trees; `DefaultRouter` + `ModelViewSet` / mixins / `@action`;
  generic views (`ListCreateAPIView`…), `APIView`, `@api_view` functions
- Models → tables (`app_model`, `Meta.db_table`, FK `_id`, abstract parents, `AUTH_USER_MODEL`), serializer fields,
  reads vs writes per action, `permission_classes` + `DEFAULT_PERMISSION_CLASSES`
- Known third-party URLconfs expanded (`dj_rest_auth`, allauth, djoser, DRF auth)
- Broken wiring: `urls.py` modules that are never `include()`d

**Drift explanations:** when a frontend call hits nothing, flowtrace says why — wrong HTTP method, a matching route
that exists but isn't wired up, or the closest real route (`"jobs" vs "job-listings"`).

**Next.js (as a backend)**
- `app/**/route.ts` handlers and `pages/api`, with `[id]`, `[...slug]`, `[[...slug]]`, `(groups)`, `basePath` and `rewrites`
- `export const POST = withAuth(…)`, `createRoute({ handler })`, `export { handler as GET }`, `export { GET } from …`
- `middleware.ts` / `proxy.ts` with its `matcher`, tsconfig aliases, monorepo packages, service classes and barrel files
- Prisma tables and columns from `schema.prisma` (`@@map` included), whatever the client variable is called
- Not yet: server actions, tRPC, Drizzle. `check` tells you how many calls it could read, so you can see when that matters.

**Spring Boot**
- `@GetMapping` / `@PostMapping` / `@RequestMapping` (incl. `method=`), class prefixes, `${placeholders}`
- API-first projects where controllers implement **OpenAPI-generated** interfaces (`operationId` → method)
- `server.servlet.context-path`, `spring.mvc.servlet.path`
- Interface → implementation with `@Profile` (active profiles) and `@Primary`
- Spring Data repositories, MapStruct mappers, `@Entity` / `@Table` / `@Column`, `@MappedSuperclass` parents
- Raw SQL: tables read/written via `JdbcTemplate` / `JdbcClient` strings and text blocks, and `@Query` (JPQL entity names
  mapped to tables; `FOR UPDATE SKIP LOCKED`, `ON CONFLICT DO UPDATE`, `JOIN FETCH` handled)
- `HandlerInterceptor`s (`addPathPatterns` / `excludePathPatterns`) and servlet filters, shown running before the controller
- Overloaded methods (resolved by argument count) and plain domain classes with real logic (e.g. `TokenBucket.tryConsume`),
  while skipping entity/DTO getters
- Frontend-style URLs: `${environment.apiUrl}/owners/${id}`, `/owners/:id`, full `http://host/...` URLs

## Commands

| Command | What it does |
|---|---|
| `check <project> [backend]` | Fails (exit 1) on frontend calls with no backend route, on broken backend wiring, and when there was nothing it could check. Third-party and run-time-only URLs are counted as "not checked". `--json`, `--warn-only` |
| `diff <project> [backend] [--base ref]` | What did my change break? Compares with a git revision (default `HEAD`) and fails only on **new** problems. `--json`, `--warn-only` |
| `calls <frontend> [backend]` | Every frontend call → endpoint → handler, with a reason for each miss; endpoints no frontend calls. `--unmatched` |
| `flow <frontend> [backend] <start>` | Round trip from a component, hook, function, file or `file:line`. `--mermaid`, `--no-backend` |
| `trace <backend> <url> [-m METHOD]` | One endpoint: middleware, call chain, tables read and written, request/response fields. `--mermaid` |
| `endpoints <backend> [-f text]` | List every route with its handler |
| `diagram <project> [backend] [-o file]` | Interactive HTML page (or `.md`) with the app map and a sequence diagram per screen and endpoint |
| `index <project>` | Write the graph to `<project>/.flowtrace/` (other commands index on the fly; `--cached` reuses it) |

## Use it in CI

```yaml
# .github/workflows/api-drift.yml
name: API drift
on: [pull_request]
jobs:
  flowtrace:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx -y flowtrace-mcp check .
```

To fail only on problems the PR itself introduces, check out the full history (`with: { fetch-depth: 0 }`) and run
`npx -y flowtrace-mcp diff . --base origin/main` instead.

The PR fails when someone renames a route the UI still calls, forgets to mount a router, or calls `DELETE` on a
`GET`/`PUT`-only endpoint.

## Use it from your AI agent (MCP)

```bash
claude mcp add flowtrace -- npx -y flowtrace-mcp
```

For Cursor and other MCP clients:

```json
{ "mcpServers": { "flowtrace": { "command": "npx", "args": ["-y", "flowtrace-mcp"] } } }
```

**`verify_change`** is the one to know. After an agent edits an API or a frontend call, it compares the code on disk with
git and gets back exactly what it broke:

```
✗ 2 connections broken compared with HEAD (d34ec44).

Broken by this change (2):
  ✗ GET http://127.0.0.1:8000/api/jobs/{id}/  pages/jobs/[id].js:14
      GET /api/jobs/{pk} was changed to GET /api/listings/{pk}, but this call still uses the old one
      screens: JobDetails
```

Problems that were there before the change are listed separately, so the agent fixes its own mistakes first. Agents don't
always reach for tools by themselves, so add this to your `CLAUDE.md` or Cursor rules:

```
After changing an API route or a frontend HTTP call, run flowtrace verify_change
and fix anything it reports before you finish.
```

It checks routes and HTTP methods. It does not check request or response field names yet.

Other tools: `trace_flow` (how does this screen get its data?), `list_api_calls`, `trace_endpoint`, `list_endpoints`,
`find_endpoint`, `render_diagram`, `index_backend`, `index_frontend`.

Replies are kept small so they don't eat your context: lists come 50 rows at a time with a `filter`, traces are text unless you ask
for a diagram, and `render_diagram` returns the page's path (pass `area` to get one map's Mermaid source).

## Develop

```bash
git clone https://github.com/tanmay0922/flowtrace && cd flowtrace
npm install                  # also builds dist/
npm test                     # Spring, Express, Django, Next.js, React fixtures, diagrams, change verification, MCP round trip
npm run dev -- flow test/fixtures/shop-web test/fixtures/shop OrdersList
```

How it works: [tree-sitter](https://tree-sitter.github.io/) parses Java, TypeScript/JavaScript and Python. Each
backend indexer builds the same graph (endpoints, call edges, tables); the frontend indexer rebuilds URL strings from
env files and constants. Matching and tracing run on that graph, and an LLM is never asked to guess the wiring.

Design, graph schema and roadmap: [DESIGN.md](DESIGN.md).
Next up: field lineage (which DB column feeds which field on screen), NestJS and FastAPI.

MIT © Tanmay Upadhyay

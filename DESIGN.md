# flowtrace — design

**Goal:** a frontend developer points at a screen, button or API call and sees the full round trip:
component → HTTP call → backend endpoint → services → repositories → tables → response DTO → UI field.

**Rule #1:** structure comes from static analysis, never from the LLM. The LLM only explains a graph
slice it is handed. Every edge carries a `confidence` and a `via` (why it exists), and anything uncertain
is shown as uncertain rather than guessed.

## Pipeline

```
 frontend repo ──► FE indexer (M2) ──┐
                                     ├──► matcher (M3) ──► graph.json ──► trace / lineage / impact
 backend repo  ──► BE indexer (M1) ──┘                         │
                                                               ├──► CLI (text, Mermaid)
                                                               └──► MCP server (agents)
```

## Graph schema (`src/graph/types.ts`)

| Node kind   | Example id                                         | Source |
|-------------|----------------------------------------------------|--------|
| `endpoint`  | `endpoint:GET /petclinic/api/owners/{ownerId}`     | annotations / interface annotations / OpenAPI |
| `class`     | `class:org.acme.service.ClinicServiceImpl`         | Java parse; `data.role` = controller, service, repository, mapper, component |
| `method`    | `method:org.acme.service.ClinicServiceImpl#findOwnerById` | Java parse |
| `entity`    | `class:org.acme.model.Owner` (kind `entity`)       | `@Entity` |
| `table`     | `table:owners` (`data.columns`: field → column)    | `@Table`/`@Column` or default naming strategy |
| `dto`       | `dto:OwnerDto` (`data.fields`)                     | Java class/record, else OpenAPI schema |
| `component` | M2: `component:src/pages/Owners.tsx#OwnerList`     | tsx/ts parse |
| `api_call`  | M2: `api_call:src/api/owners.ts:14`                | fetch / axios / HttpClient call sites |

| Edge kind        | From → to                    | Notes |
|------------------|------------------------------|-------|
| `handled_by`     | endpoint → method            | |
| `calls`          | method → method              | resolved through injected fields / locals / params; only into beans |
| `implemented_by` | interface → class/interface  | `@Profile` (active profiles) then `@Primary` narrow candidates |
| `persists`       | repository → entity          | Spring Data type args (0.95) or naming convention (0.6) |
| `maps_to`        | entity → table               | M4: also dto field → entity field |
| `accepts` / `returns` | endpoint → dto          | |
| `requests`       | M3: api_call → endpoint      | the frontend↔backend link; scored by `matchEndpoint` |

### How backend endpoints are found

1. **Annotation:** `@GetMapping` and friends on the controller method, plus the class `@RequestMapping` prefix,
   `server.servlet.context-path` and `spring.mvc.servlet.path`. `${placeholders}` resolve from `application.*`.
2. **Interface annotation:** the controller implements an interface in the repo that carries the mappings.
3. **OpenAPI:** the controller implements a *generated* `XxxApi` interface (API-first). The spec's
   `operationId` links to the controller method; paths come from the spec. DTO fields come from
   `components.schemas` (handles `OwnerDto` ↔ `Owner` naming suffixes).

## MCP tools

Implemented (M1–M3):

| Tool | Input | Returns |
|------|-------|---------|
| `index_backend` | `backend` | counts + warnings |
| `list_endpoints` | `backend`, `filter?`, `limit?`, `offset?` | `METHOD path → Handler.method : ResponseType` |
| `find_endpoint` | `backend`, `url`, `method?` | scored matches for a frontend-style URL |
| `trace_endpoint` | `backend`, `url`, `method?`, `format?` | text walkthrough + Mermaid sequence diagram |
| `index_frontend` | `frontend` | call count, components, resolved base URLs |
| `list_api_calls` | `frontend`, `backend`, `only_problems?`, `filter?`, `limit?`, `offset?`, `show_unused?` | each FE call → endpoint → handler; unmatched; unused endpoints |
| `trace_flow` | `frontend`, `backend`, `start`, `format?` | full FE → BE → DB round trip |

Planned:

| Tool | Milestone | Input | Returns |
|------|-----------|-------|---------|
| `field_lineage` | M4 | `component`, `field` | UI field ← DTO field ← entity field ← column |
| `impact_of_change` | M5 | `endpoint` or `dto.field` | screens/components affected |

## Roadmap

- **M1 (done):** Spring backend indexer, endpoint matcher, backend trace, CLI, MCP server.
- **M2 (done):** frontend indexer — Angular `HttpClient`, axios (+ `axios.create` instances across files), `fetch`;
  symbolic URL evaluator (concat, templates, fields, locals, imports, `environment.ts`, `.env`); unit call graph
  (component → service/hook/api module), tsconfig path aliases. Stored in `.flowtrace/frontend.json`.
- **M3 (done):** matcher (`linkCalls`) with matched / ambiguous / unmatched + reasons (wrong method, unresolved base URL),
  unused backend endpoints, `flow` from a component, Mermaid round-trip diagram.

- **v0.3:** raw-SQL tables (JdbcTemplate/JdbcClient/@Query), interceptors & filters before the controller,
  overload resolution, following non-bean domain classes, JSX-based component detection. Driven by running on
  real personal repos (token-bucket rate limiter, Postgres job queue, Next.js job board).

Verified on the real `spring-petclinic-angular` + `spring-petclinic-rest` pair: 31/31 frontend calls matched,
6 endpoints correctly reported as unused by the UI.
- **M4:** field lineage — getters/setters, record accessors and MapStruct `@Mapping` to link DTO fields to entity fields.
- **M5:** impact analysis plus a GitHub Action that flags contract drift in PRs.
- **M6 (done, v0.4):** Express and Django/DRF backends producing the same graph as Spring, so `trace`, `flow`, `calls`
  and the MCP tools work unchanged. Mixed repos (frontend + backend in one folder) indexed as both, with server files kept
  out of the frontend index. Unreachable routes (unmounted routers, never-included urls.py) recorded in `graph.unreachable`
  and used to explain frontend misses. Verified on real repos: found an unmounted auth router and an unprotected
  `POST /api/books` (Express + Mongoose), a never-included `jobs/urls.py` behind 3 of 6 failing frontend calls (Next.js +
  DRF), and 7 broken `require()` paths (Express + Sequelize).
- **v0.5 (done):** `check` CI gate (exit 1 on drift / broken wiring, `--json`), one-path commands for repos with both
  sides, index-on-demand (`--cached` to reuse), installable from GitHub (`npx github:tanmay0922/flowtrace`, plus a
  `flowtrace-mcp` bin), GitHub Actions CI. Used to find and fix real bugs in three personal repos.
- **v0.6 (done):** `flowtrace diagram`: self-contained HTML (Mermaid via CDN, pan/zoom, copy source) or Markdown with
  an app map (screens → endpoints → tables, drift/unreachable in red) and per-screen / per-endpoint sequence diagrams.
  Sequences model the request as a pipeline (middleware → handler) with table access drawn from the exact step to a
  Database participant; Spring Data read/write inferred from repository method names. `render_diagram` MCP tool.
  Every diagram for 5 projects (99 diagrams) verified to render in headless Chrome.
- **VS Code extension 0.1 (done):** `vscode/` bundles the core with esbuild (grammars and Mermaid shipped with it, no
  network). Diagram webview (CSP, theme-aware, click → open file:line), CodeLens on components / API calls / handlers,
  drift + wiring diagnostics, Explorer tree, status bar, re-index on save, `frontendPath` / `backendPath` settings.
  Tested against a mocked `vscode` API on the real bundle and the unpacked `.vsix`, and the webview in headless Chrome.
  Published by `.github/workflows/publish-vscode.yml` (Marketplace Trusted Publishing + Open VSX).
- **v0.7 (done):** `verify_change` MCP tool and `flowtrace diff`. The old version is read from git into a temp dir through a
  private index file (`graph/baseline.ts`; the user's index and working tree are never touched, git-ignored `.env` files are
  carried over so base URLs resolve the same). `trace/diff.ts` compares by meaning, pairs moved routes by handler, and sorts
  findings into breaks / unsure / pre-existing. npm package renamed to `flowtrace-mcp`, `server.json` for the MCP Registry.
- **v0.8 (done):** Next.js as a backend (`indexers/next.ts` on top of the Express module graph; paths in `next-routes.ts`).
  Same-origin apps need exact path matches, literal segments beat `{id}`, and calls whose host or path is only known at
  run time are "not checked" instead of broken. `check` fails when it had nothing to check. Tried on taxonomy, umami,
  ai-chatbot, dub and formbricks.
- **v0.9 (done):** HTTP wrappers. A call whose URL or method comes from a parameter is a wrapper; each caller is evaluated
  with its own arguments (`draftsAt` / `wrapperCalls` in `indexers/frontend.ts`), through hooks, classes, barrels and URL
  helpers, with a step budget so branches can't explode. Django `get_queryset()`. Files in `public/`.
- **M7:** NestJS decorators, FastAPI, Flask; Django function-view call graph into services; field lineage.
- **Later:** local web UI (click a component, see the trace); runtime verification from browser HAR /
  OpenTelemetry spans; more backends (Express/Nest, FastAPI).

## Known limits
- Express: routes registered inside functions/loops, or with computed paths, aren't found; `app.use(fn())` factories
  from other packages are shown as external middleware.
- Django: class-based view internals beyond the method body (mixins' own queries) are inferred from `queryset` /
  `serializer_class`; third-party URLconfs outside the built-in table are listed as warnings, not expanded.
- Frontend: calls through generic wrappers (`request(method, url)` helpers defined in-house) are only found if
  they bottom out in HttpClient/axios/fetch *inside the same unit*; React Query `queryFn` inline lambdas are covered,
  custom fetch wrappers in another package are not. GraphQL / WebSocket not modeled.
- Angular templates (`(click)="save()"`) aren't parsed, so a trace starts from the component class, not a button.

- Overloads are resolved by argument count only (not by argument types).
- Chained calls (`a.b().c()`) and lambdas passed as method references are not followed.
- Profile-specific config files (`application-dev.yml`) are ignored; only base `application.*` is read.
- Feign clients / `RestTemplate` / `WebClient` calls to *other* services aren't modeled yet (a good M6).

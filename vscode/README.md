# flowtrace for VS Code

**See how every screen reaches the database, right next to your code.** Click a box to jump to it.

flowtrace reads your frontend and backend and draws the real path a request takes:

**component → hook / service → HTTP call → endpoint → middleware → controller → service → repository → table**

It also warns you when the two sides stop matching: a frontend call with no backend route, a router that's never
mounted, or a `urls.py` that's never included.

![App map: screens → endpoints → tables, problems in red](https://raw.githubusercontent.com/tanmay0922/flowtrace/main/docs/diagram-map.png)

## What you get

- **App map:** every screen, the endpoints it calls, and the tables they read (dotted) and write (thick). Problems are red.
  **Click any box to open its code.**
- **Flow for a component:** a sequence diagram from the component, through middleware and services, down to the
  database. Run **flowtrace: Show Flow for This Component**, right-click in the editor, or use the CodeLens above the component.
- **CodeLens:**
  - above a component: `flowtrace: show flow (3 calls)`
  - above an API call: `⇒ GET /api/books/{id} → books.get` (click to open the handler) or `✗ no backend route`
  - above a route handler: `PUT /api/books/{id} · called by BookPage`
- **Problems panel:** calls with no backend route (with the reason: wrong method, a route that isn't wired up, or the
  closest real route) and broken backend wiring.
- **Sidebar:** Explorer › flowtrace lists screens, endpoints and problems.
- **Status bar:** `flowtrace: 6/6` when everything matches, `flowtrace: 3` when there are problems.
- **Export:** save the diagrams as a shareable HTML page, or as Mermaid markdown for your repo.

It re-indexes when you save. Everything runs locally: static analysis with tree-sitter, no code leaves your machine,
and no AI guesses the wiring.

![Sequence diagram for a screen](https://raw.githubusercontent.com/tanmay0922/flowtrace/main/docs/diagram-screen.png)

## Supported

| Backends | Frontends |
|---|---|
| Spring Boot (annotations, OpenAPI-generated interfaces, JPA, raw SQL, interceptors) | React, Next.js |
| Express (routers across files, middleware order, Mongoose / Sequelize / Prisma / SQL) | Angular (`HttpClient`, `inject()`) |
| Next.js API routes (`app/**/route.ts`, `pages/api`, Prisma) | your own wrappers around them (`api.get()`, `useApi()`) |
| Django / DRF (urls, routers, ViewSets, generic views, models) | axios (incl. `axios.create`), `fetch` |

## Setup

Open a folder that has a frontend, a backend, or both. flowtrace finds them on its own.

If the frontend and backend live in **different repos**, open the frontend and set:

```json
"flowtrace.backendPath": "../my-backend"
```

| Setting | Default | |
|---|---|---|
| `flowtrace.frontendPath` | auto | Frontend folder, relative to the workspace |
| `flowtrace.backendPath` | auto | Backend folder (relative or absolute) |
| `flowtrace.codeLens` | `true` | Show the links above components, calls and handlers |
| `flowtrace.refreshOnSave` | `true` | Re-index on save |
| `flowtrace.driftSeverity` | `warning` | `error`, `warning` or `information` in the Problems panel |

## Also available

The same engine runs as a CLI (with a `check` command that fails CI on drift) and as an MCP server for AI agents:
[github.com/tanmay0922/flowtrace](https://github.com/tanmay0922/flowtrace).

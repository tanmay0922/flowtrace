# Changelog

## 0.3.1

- Express: stacked handlers (`app.post(path, check())` then `app.post(path, save)`), handler factories and `require('./package.json')` are no longer shown as problems

## 0.3.0

- Big projects open fast: the app map is split into areas you click into, instead of one map that never finished drawing
- Several calls on one line (`fetch(a); fetch(b)`) are kept apart; before, the last one replaced the others
- Calls that can't be checked are no longer drawn in red as missing routes
- Django: `[*app_urls]`, `include(module.urls)`, url helpers, and apps named `build` are read
- Spring Boot: paths built from constants (`BASE + "/info"`)
- Next.js: routes in folders called `public`, handlers re-exported from another file
- Monorepos: every app's own `@/` alias and shared workspace packages are followed
- Frontend: service base classes, axios clients made in a constructor, TypeScript enums of URLs, Angular `httpResource`

## 0.2.0

- Next.js API routes as a backend (`app/**/route.ts`, `pages/api`), followed down to Prisma tables
- Calls hidden behind your own wrappers, like `api.get(path)` or `const { get } = useApi()`, are now found
- Fewer false alarms: third-party APIs, files in `public/`, and URLs only known at run time are left alone
- `@/` imports work with the default Next.js `tsconfig.json`
- Django views that use `get_queryset()` show their tables
- Fixed: memory grew with every re-index

## 0.1.0

First release.

- App map, screen flows and endpoint traces in a panel; click any box or participant to open its code
- CodeLens on components, API calls and route handlers
- Problems panel: frontend calls with no backend route, broken backend wiring
- Explorer sidebar, status bar summary, re-index on save
- Export diagrams as HTML or Mermaid markdown
- Spring Boot, Express and Django / DRF backends; React, Next.js and Angular frontends

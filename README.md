# flowtrace

See how your frontend actually talks to your backend.

Point flowtrace at your frontend and your Spring Boot backend and ask "how does this screen get its data?"
It answers from static analysis, not guesswork: component → service/hook → HTTP call → endpoint →
controller → service → repository → table, with file:line for every hop and a Mermaid sequence diagram.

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

Backend only:

```
$ flowtrace trace ./petclinic-rest '/api/owners/${ownerId}' -m GET

GET /petclinic/api/owners/{ownerId}   [openapi, confidence 0.85]
  security: hasRole(@roles.OWNER_ADMIN)
  params:   ownerId (path)
  returns:  OwnerDto  { firstName, lastName, address, city, telephone, id, pets }  (generated from OpenAPI)

  → [controller] OwnerRestControllerV1.getOwner  …/OwnerRestControllerV1.java:88
    → [service] ClinicServiceImpl.findOwnerById  …/ClinicServiceImpl.java:200
      → [service] ClinicServiceImpl.findEntityById  …/ClinicServiceImpl.java:257
      → [repository] SpringDataOwnerRepository.findById  …/SpringDataOwnerRepository.java:55
    → [mapper] OwnerMapper.toOwnerDto  …/OwnerMapper.java:21

  data touched:
    Owner → table owners
      id, firstName:first_name, lastName:last_name, address, city, telephone, pets:OneToMany → Pet
```

## What it understands (v0.3)

**Frontend**
- Angular `HttpClient` (`inject(HttpClient)` or constructor injection), axios (incl. `axios.create({ baseURL })`
  instances imported from other files), `fetch` (method from the options object)
- URLs built from string concatenation, template strings, class fields, local variables, imported constants,
  Angular `environment.ts`, and `.env` (`process.env.*`, `import.meta.env.*`)
- Component → service / hook / api-module call graph, `tsconfig` path aliases (`@/…`)
- React components detected by JSX, so Next.js pages in plain `.js` files count

**Backend**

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

## Use it

```bash
npm install && npm run build

node dist/cli.js index ../my-backend                      # Spring Boot (auto-detected)
node dist/cli.js index ../my-frontend                     # Angular / React / TS (auto-detected)

node dist/cli.js flow  ../my-frontend ../my-backend OrderPage           # full round trip
node dist/cli.js flow  ../my-frontend ../my-backend OrderPage --mermaid # as a diagram
node dist/cli.js calls ../my-frontend ../my-backend --unmatched         # contract drift report

node dist/cli.js endpoints ../my-backend -f owners
node dist/cli.js trace     ../my-backend '/owners/${id}' -m GET
```

`flow` accepts a component, class, hook or function name, a file path, or `file:line`.

### As an MCP server (Claude Code, Cursor, …)

```bash
claude mcp add flowtrace -- node /abs/path/to/flowtrace/dist/mcp/server.js
```

Then ask your agent: *"Using flowtrace with frontend ~/code/web and backend ~/code/api, explain how the owner
details page loads and saves data."*

Tools: `trace_flow`, `list_api_calls`, `index_frontend`, `index_backend`, `list_endpoints`, `find_endpoint`, `trace_endpoint`.

## Develop

```bash
npm test                     # fixtures + MCP round-trip test
npm run dev -- trace test/fixtures/shop '/orders/${id}' -m GET
```

Design, graph schema and roadmap: [DESIGN.md](DESIGN.md).
Next up: field lineage (which DB column feeds which field on screen).

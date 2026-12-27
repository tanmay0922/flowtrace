/**
 * flowtrace graph model.
 *
 * Everything the tool knows lives in one graph of nodes + edges.
 * Indexers (static analysis, no LLM) write it; trace/query code and the
 * MCP server read it. The LLM only ever sees slices of this graph.
 */

export type NodeKind =
  // frontend (milestone 2)
  | "component"     // React/Angular component
  | "api_call"      // fetch/axios/HttpClient call site
  // backend
  | "endpoint"      // HTTP route exposed by the backend
  | "class"         // any Java class / interface
  | "method"        // any Java method
  | "dto"           // request/response body type
  | "entity"        // JPA @Entity
  | "table";        // DB table behind an entity

export type EdgeKind =
  | "handled_by"    // endpoint -> controller method
  | "calls"         // method -> method (resolved through injected fields)
  | "accepts"       // endpoint -> request DTO
  | "returns"       // endpoint -> response DTO
  | "persists"      // repository class -> entity
  | "maps_to"       // entity -> table, dto field -> entity field (later)
  | "implemented_by"// interface -> implementing class
  | "requests";     // api_call -> endpoint (milestone 3, the matcher)

export interface Location {
  file: string;     // path relative to the indexed root
  line: number;     // 1-based
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  loc?: Location;
  data?: Record<string, unknown>;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  /** 0..1 — how sure the indexer is about this edge. */
  confidence: number;
  /** Why the edge exists, in a few words (shown to users and the LLM). */
  via?: string;
}

/** An HTTP route as the backend actually serves it. */
export interface Endpoint {
  id: string;                 // "GET /petclinic/api/owners/{ownerId}"
  method: HttpMethod;
  /** Full path including context-path + class prefix. */
  path: string;
  /** Path as declared on the method/spec, without prefixes. */
  rawPath: string;
  /** Path inside the app (no context/servlet path) — what interceptor patterns match against. */
  appPath?: string;
  /** Interceptors / filters that run before the controller for this route. */
  before?: { kind: "interceptor" | "filter" | "middleware" | "permission"; className: string; method: string; methodId?: string; pattern: string }[];
  handler?: { className: string; method: string; loc: Location; /** fingerprint of the code, to recognise a handler whose file moved */ hash?: string };
  params: Param[];
  requestBody?: string;       // DTO type name
  responseType?: string;      // unwrapped (ResponseEntity<List<X>> -> List<X>)
  /** Where the route definition came from. */
  source: "annotation" | "interface-annotation" | "openapi" | "express" | "django" | "next" | "library";
  confidence: number;
  security?: string;          // e.g. @PreAuthorize expression
}

/** "ANY" = @RequestMapping without a method restriction. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" | "ANY";

export interface Param {
  name: string;
  in: "path" | "query" | "header" | "body" | "unknown";
  type?: string;
  required?: boolean;
}

export interface FlowGraph {
  version: 1;
  /** "spring" | "express" | "django" | "next" */
  framework?: string;
  root: string;
  /** Source files that belong to the backend (so a mixed repo's frontend indexer can skip them). */
  files?: string[];
  indexedAt: string;
  endpoints: Endpoint[];
  /** Routes defined in code but not reachable (router never mounted, urls.py never included). Paths lack the missing prefix. */
  unreachable?: { method: HttpMethod; path: string; where: string; reason: string }[];
  /** Next.js rewrites / redirects that stay inside the app: "/old/{...p?}" is answered by "/api/{...p?}". */
  forwards?: { from: string; to: string }[];
  /** A library that creates routes at run time from models (finale-rest…), so "no such route" can't be proven. */
  generator?: string;
  /** URLs answered by the framework (login filters, actuator), as regular expressions on the path. */
  outside?: { pattern: string; reason: string }[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  warnings: string[];
}

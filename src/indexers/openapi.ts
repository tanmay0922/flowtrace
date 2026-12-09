/**
 * OpenAPI fallback. Many enterprise Spring apps are "API-first": controllers
 * implement interfaces generated from a spec at build time, so the route
 * annotations never appear in src/. The spec is then the source of truth for
 * paths, and operationId is the link to the controller method.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import type { HttpMethod, Param } from "../graph/types.js";

export interface SpecOperation {
  operationId?: string;
  method: HttpMethod;
  path: string;              // as written in the spec, e.g. /owners/{ownerId}
  tags: string[];
  params: Param[];
  requestBody?: string;      // schema name
  responseType?: string;     // schema name of the 2xx response
  specFile: string;
  line?: number;
}

export interface Spec {
  file: string;
  serverPath: string;        // path part of servers[0].url, e.g. /petclinic/api
  operations: SpecOperation[];
  /** components.schemas: name -> property name -> type. Used when DTOs are generated. */
  schemas: Record<string, Record<string, string>>;
}

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

export async function readSpecs(root: string, files: string[]): Promise<Spec[]> {
  const candidates = files.filter(
    (f) => /\.(ya?ml|json)$/.test(f) && !f.includes("node_modules") && !/(^|\/)\.github\//.test(f) && !/package(-lock)?\.json$/.test(f),
  );
  const specs: Spec[] = [];
  for (const rel of candidates) {
    const text = await readFile(path.join(root, rel), "utf8");
    if (!/^\s*["']?(openapi|swagger)["']?\s*:/m.test(text)) continue;
    let doc: any;
    try { doc = rel.endsWith(".json") ? JSON.parse(text) : YAML.parse(text); } catch { continue; }
    if (!doc?.paths) continue;

    let serverPath = "";
    const url: string | undefined = doc.servers?.[0]?.url ?? doc.basePath;
    if (url) { try { serverPath = new URL(url, "http://x").pathname.replace(/\/+$/, ""); } catch { /* ignore */ } }

    const lines = text.split(/\r?\n/);
    const operations: SpecOperation[] = [];
    for (const [p, item] of Object.entries<any>(doc.paths)) {
      const shared: any[] = item.parameters ?? [];
      for (const m of METHODS) {
        const op = item[m];
        if (!op) continue;
        const params: Param[] = [...shared, ...(op.parameters ?? [])].map((x) => resolveRef(doc, x)).map((x: any) => ({
          name: x.name,
          in: (["path", "query", "header"].includes(x.in) ? x.in : "unknown") as Param["in"],
          type: x.schema?.type ?? refName(x.schema?.$ref),
          required: !!x.required,
        }));
        const bodySchema = firstSchema(resolveRef(doc, op.requestBody)?.content);
        if (bodySchema) params.push({ name: "body", in: "body", type: schemaName(bodySchema), required: true });
        const ok = Object.entries<any>(op.responses ?? {}).find(([code]) => code.startsWith("2"));
        const respSchema = ok ? firstSchema(resolveRef(doc, ok[1])?.content) : undefined;
        operations.push({
          operationId: op.operationId,
          method: m.toUpperCase() as HttpMethod,
          path: p,
          tags: op.tags ?? [],
          params,
          requestBody: bodySchema ? schemaName(bodySchema) : undefined,
          responseType: respSchema ? schemaName(respSchema) : undefined,
          specFile: rel,
          line: op.operationId ? findLine(lines, `operationId: ${op.operationId}`) : undefined,
        });
      }
    }
    const schemas: Spec["schemas"] = {};
    for (const [name, sch] of Object.entries<any>(doc.components?.schemas ?? doc.definitions ?? {})) {
      schemas[name] = collectProps(doc, sch);
    }
    specs.push({ file: rel, serverPath, operations, schemas });
  }
  return specs;
}

/** Flatten properties, following allOf + $ref composition. */
function collectProps(doc: any, sch: any, seen = new Set<any>()): Record<string, string> {
  sch = resolveRef(doc, sch);
  if (!sch || seen.has(sch)) return {};
  seen.add(sch);
  const props: Record<string, string> = {};
  for (const part of sch.allOf ?? []) Object.assign(props, collectProps(doc, part, seen));
  for (const [k, v] of Object.entries<any>(sch.properties ?? {})) props[k] = schemaName(v);
  return props;
}

function resolveRef(doc: any, x: any): any {
  if (!x?.$ref || typeof x.$ref !== "string" || !x.$ref.startsWith("#/")) return x;
  return x.$ref.slice(2).split("/").reduce((o: any, k: string) => o?.[k], doc) ?? x;
}
function firstSchema(content: any): any {
  if (!content) return undefined;
  const first = Object.values<any>(content)[0];
  return first?.schema;
}
function refName(ref?: string): string | undefined {
  return ref ? ref.split("/").pop() : undefined;
}
function schemaName(s: any): string {
  if (s.$ref) return refName(s.$ref)!;
  if (s.type === "array" && s.items) return `List<${schemaName(s.items)}>`;
  return s.type ?? "object";
}
function findLine(lines: string[], needle: string): number | undefined {
  const i = lines.findIndex((l) => l.includes(needle));
  return i >= 0 ? i + 1 : undefined;
}

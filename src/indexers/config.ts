/**
 * Reads Spring Boot config (application.properties / application.yml) for the
 * bits that change URLs or wiring: context path, servlet path, active profiles.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";

export interface SpringConfig {
  contextPath: string;      // "" or "/petclinic"
  servletPath: string;      // spring.mvc.servlet.path
  activeProfiles: string[];
  /** Raw flattened properties, for resolving ${placeholders}. */
  props: Record<string, string>;
  sources: string[];
}

export async function readSpringConfig(root: string, files: string[]): Promise<SpringConfig> {
  // Only the base config files; profile-specific ones (application-dev.yml) are ignored in v1.
  const candidates = files.filter((f) => /(^|\/)application\.(properties|ya?ml)$/.test(f) && !f.includes("/test/"));
  const props: Record<string, string> = {};
  const sources: string[] = [];

  for (const rel of candidates) {
    const text = await readFile(path.join(root, rel), "utf8");
    sources.push(rel);
    if (rel.endsWith(".properties")) {
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([^#!][^=:\s]*)\s*[=:]\s*(.*)$/);
        if (m) props[m[1]] = m[2].trim();
      }
    } else {
      for (const doc of YAML.parseAllDocuments(text)) flatten(doc.toJS() ?? {}, "", props);
    }
  }

  const clean = (p?: string) => {
    if (!p) return "";
    let v = resolvePlaceholders(p, props).trim();
    if (!v.startsWith("/")) v = "/" + v;
    return v.replace(/\/+$/, "");
  };

  return {
    contextPath: clean(props["server.servlet.context-path"] ?? props["server.context-path"]),
    servletPath: clean(props["spring.mvc.servlet.path"]),
    activeProfiles: (props["spring.profiles.active"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    props,
    sources,
  };
}

function flatten(obj: unknown, prefix: string, out: Record<string, string>) {
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (Array.isArray(obj)) {
    out[prefix] = obj.join(",");
  } else if (obj !== null && obj !== undefined) {
    out[prefix] = String(obj);
  }
}

/** "${openapi.base-path:/api}" -> value of the prop, else the default after ':' */
export function resolvePlaceholders(s: string, props: Record<string, string>): string {
  return s.replace(/\$\{([^}:]+)(?::([^}]*))?\}/g, (_, key: string, def?: string) => props[key] ?? def ?? "");
}

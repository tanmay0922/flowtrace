import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { listFiles } from "./files.js";
import { nextRouteFile } from "./next-routes.js";

export type BackendKind = "spring" | "express" | "django" | "next";
export const BACKENDS = "Spring Boot, Express, Django or Next.js API routes";

export interface Detected {
  backend?: BackendKind;
  /** package.json declares a UI framework, or there's JS/TS outside the backend worth scanning. */
  maybeFrontend: boolean;
}

const FE_DEPS = ["react", "@angular/core", "vue", "next", "svelte", "nuxt", "solid-js", "preact"];

/** Work out what a folder contains. A folder can be both (e.g. React + Express in one repo). */
export async function detectProject(root: string): Promise<Detected> {
  const has = (f: string) => existsSync(path.join(root, f));
  const files = await listFiles(root);
  let backend: BackendKind | undefined;

  if (has("pom.xml") || has("build.gradle") || has("build.gradle.kts") || files.some((f) => f.includes("src/main/java/"))) backend = "spring";
  else if (files.some((f) => /(^|\/)manage\.py$/.test(f)) || files.some((f) => /(^|\/)settings\.py$/.test(f) && /ROOT_URLCONF/.test(read(root, f)))) backend = "django";
  else if (files.some((f) => /\.(c|m)?[jt]s$/.test(f) && !f.includes("node_modules") && /\bexpress\s*\(\s*\)/.test(read(root, f)) && /require\(\s*['"]express['"]\s*\)|from\s+['"]express['"]/.test(read(root, f)))) backend = "express";

  const pkgs = files.filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes("node_modules"));
  let maybeFrontend = false, usesNext = files.some((f) => /(^|\/)next\.config\.[cm]?[jt]s$/.test(f));
  for (const p of pkgs) {
    try {
      const j = JSON.parse(read(root, p));
      if (FE_DEPS.some((d) => j.dependencies?.[d] || j.devDependencies?.[d])) maybeFrontend = true;
      if (j.dependencies?.next || j.devDependencies?.next) usesNext = true;
    } catch { /* ignore */ }
  }
  if (!backend && usesNext && files.some((f) => nextRouteFile(f))) backend = "next";
  // JS/TS files that aren't the Spring/Django backend: worth a frontend scan
  if (!maybeFrontend && backend !== "spring" && backend !== "django" && pkgs.length) maybeFrontend = true;
  if (!backend && !pkgs.length) throw new Error(`Can't tell what ${root} is: no Spring/Django/Express/Next.js backend and no package.json.`);
  return { backend, maybeFrontend };
}

function read(root: string, f: string): string {
  try { return readFileSync(path.join(root, f), "utf8"); } catch { return ""; }
}

/** Back-compat helper used by older call sites. */
export async function detectSide(root: string): Promise<"backend" | "frontend"> {
  const d = await detectProject(root);
  return d.backend ? "backend" : "frontend";
}

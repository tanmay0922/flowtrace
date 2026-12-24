/**
 * One entry point for "index this folder": picks the backend indexer, and also indexes a
 * frontend living in the same repo (excluding the backend's own files).
 */
import { BACKENDS, detectProject, type BackendKind } from "./detect.js";
import { indexSpringBackend } from "./spring.js";
import { indexExpressBackend } from "./express.js";
import { indexDjangoBackend } from "./django.js";
import { indexNextBackend } from "./next.js";
import { indexFrontend, type FrontendIndex } from "./frontend.js";
import { saveGraph, saveFrontend } from "../graph/store.js";
import type { FlowGraph } from "../graph/types.js";

export async function indexBackend(root: string, kind?: BackendKind): Promise<FlowGraph> {
  const k = kind ?? (await detectProject(root)).backend;
  if (k === "express") return indexExpressBackend(root);
  if (k === "next") return indexNextBackend(root);
  if (k === "django") return indexDjangoBackend(root);
  if (k === "spring") return { ...(await indexSpringBackend(root)), framework: "spring" };
  throw new Error(`No supported backend (${BACKENDS}) found in ${root}`);
}

export interface ProjectIndex { backend?: FlowGraph; frontend?: FrontendIndex; files: string[] }

export async function indexProject(root: string): Promise<ProjectIndex> {
  const d = await detectProject(root);
  const out: ProjectIndex = { files: [] };
  if (d.backend) {
    out.backend = await indexBackend(root, d.backend);
    out.files.push(await saveGraph(out.backend));
  }
  if (d.maybeFrontend) {
    const fe = await indexFrontend(root, { exclude: out.backend?.files ?? [] });
    // In a backend repo, only keep the frontend index if it found something frontend-like.
    if (!d.backend || fe.apiCalls.length || fe.units.some((u) => u.kind === "component")) {
      out.frontend = fe;
      out.files.push(await saveFrontend(fe));
    }
  }
  return out;
}

/**
 * A frontend whose backend lives somewhere else. Server files in the same folder are left out, except
 * Next.js route handlers: next to a separate backend those are a proxy layer, and their own calls count.
 */
export async function indexFrontendOnly(root: string): Promise<FrontendIndex> {
  let exclude: string[] = [];
  try { const d = await detectProject(root); if (d.backend && d.backend !== "next") exclude = (await indexBackend(root, d.backend)).files ?? []; } catch { /* frontend only */ }
  return indexFrontend(root, { exclude });
}

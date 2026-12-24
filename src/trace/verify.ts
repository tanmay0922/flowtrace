/** Index a project as it is now and as it was at a git revision, and diff the two. */
import { existsSync } from "node:fs";
import path from "node:path";
import { checkoutBaseline, type Baseline } from "../graph/baseline.js";
import { saveFrontend, saveGraph } from "../graph/store.js";
import { detectProject } from "../indexers/detect.js";
import { indexFrontend } from "../indexers/frontend.js";
import { indexBackend } from "../indexers/project.js";
import { diffContract, type ContractDiff, type Side } from "./diff.js";

export interface VerifyOptions {
  frontend?: string;
  backend?: string;
  /** Revision to compare with (default HEAD: uncommitted changes). */
  base?: string;
  /** Revision for the backend, when it is a separate repo with its own history. */
  backendBase?: string;
}

export interface VerifyResult { diff: ContractDiff; against: string; changed: boolean; head: Side }

export async function verifyChange(o: VerifyOptions): Promise<VerifyResult> {
  const frontend = o.frontend && path.resolve(o.frontend);
  const backend = o.backend && path.resolve(o.backend);
  if (!frontend && !backend) throw new Error("Pass a frontend path, a backend path, or both.");
  for (const p of [frontend, backend]) if (p && !existsSync(p)) throw new Error(`${p} does not exist.`);
  const same = frontend === backend;
  const taken: Baseline[] = [];
  const take = async (root: string, ref?: string) => { const b = await checkoutBaseline(root, ref); taken.push(b); return b; };
  try {
    const fe = frontend ? await take(frontend, o.base) : undefined;
    const be = same ? fe : backend ? await take(backend, o.backendBase ?? o.base) : undefined;
    const head = await indexSides(frontend, backend);
    const base = await indexSides(fe?.dir, be?.dir);
    if (head.backend) await saveGraph(head.backend);
    if (head.frontend) await saveFrontend(head.frontend);
    const ids = [...new Set(taken.map((b) => b.commit))].join(" / ");
    return { diff: diffContract(base, head), against: `${o.base ?? "HEAD"} (${ids})`, changed: taken.some((b) => b.changed), head };
  } finally {
    await Promise.all(taken.map((b) => b.dispose()));
  }
}

async function indexSides(frontend?: string, backend?: string): Promise<Side> {
  const be = backend ? await indexBackend(backend) : undefined;
  if (!frontend) return { backend: be };
  // keep server files out of the frontend index when one folder holds both
  let exclude = frontend === backend ? be?.files ?? [] : [];
  if (frontend !== backend) {
    try { const d = await detectProject(frontend); if (d.backend) exclude = (await indexBackend(frontend, d.backend)).files ?? []; } catch { /* frontend only */ }
  }
  return { backend: be, frontend: await indexFrontend(frontend, { exclude }) };
}

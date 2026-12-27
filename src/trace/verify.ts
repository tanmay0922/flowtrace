/** Index a project as it is now and as it was at a git revision, and diff the two. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { checkoutBaseline, type Baseline } from "../graph/baseline.js";
import { saveFrontend, saveGraph } from "../graph/store.js";
import { BACKENDS, detectProject } from "../indexers/detect.js";
import { indexFrontend } from "../indexers/frontend.js";
import { indexBackend, indexFrontendOnly } from "../indexers/project.js";
import { listFiles } from "../indexers/files.js";
import { hasSyntaxError } from "../parse/treesitter.js";
import { diffContract, type ContractDiff, type Finding, type Side } from "./diff.js";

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
    const [had, has] = backend ? [await hasBackend(be!.dir), await hasBackend(backend)] : [true, true];
    if (!had && !has) throw new Error(`No supported backend (${BACKENDS}) found in ${backend}. If it lives in another folder, pass that path as the backend.`);
    // Reading a project is the slow part. In two folders, the one without changes is only read once.
    const still = (b?: Baseline) => !same && !!b && !b.changed.length;
    // Java and Python backends don't read .ts files, so a frontend edit in the same repo leaves them as they were
    const reads = had && has && be ? { spring: /\.(java|ya?ml|json|properties|xml|gradle|kts?)$/, django: /\.py$/ }[(await detectProject(backend!)).backend as string] : undefined;
    const backendStill = !!reads && !be!.changed.some((f) => reads.test(f));
    const now: Side = {};
    if ((still(be) && had && has) || backendStill) now.backend = await indexBackend(backend!);
    if (still(fe)) now.frontend = await indexFrontendOnly(frontend!);
    const base = await remembered([frontend, backend], [fe, be], async () => ({
      backend: now.backend ?? (had && be ? await indexBackend(be.dir) : undefined), frontend: now.frontend,
    }), async (s) => ({ ...s, frontend: s.frontend ?? (fe ? await indexFront(fe.dir, same, s.backend) : undefined) }));
    // the change adds the backend: whatever didn't resolve before isn't this change's fault
    if (!had) base.backend = { version: 1, root: be!.dir, indexedAt: "", endpoints: [], nodes: [], edges: [], warnings: [] };
    let head: Side;
    const unsure: Finding[] = [];
    if (backend && base.backend && !has) {
      // the change removed the app itself (server.js, manage.py…): every call is now unanswered
      const gone = { ...base.backend, root: backend, endpoints: [], unreachable: [], warnings: [`the backend's entry point not found in source: no ${BACKENDS} left in this folder`] };
      head = { backend: gone, frontend: now.frontend ?? (frontend ? await indexFront(frontend, false) : undefined) };
    } else {
      const b = now.backend ?? (backend ? await indexBackend(backend) : undefined);
      head = { backend: b, frontend: now.frontend ?? (frontend ? await indexFront(frontend, same, b) : undefined) };
    }
    for (const [root, b] of same ? [[frontend, fe]] as const : [[frontend, fe], [backend, be]] as const) if (root && b) unsure.push(...await unreadable(root, b));
    if (head.backend) await saveGraph(head.backend);
    if (head.frontend) await saveFrontend(head.frontend);
    const ids = [...new Set(taken.map((b) => b.commit))].join(" / ");
    const diff = diffContract(base, head);
    diff.unsure.unshift(...unsure);
    return { diff, against: `${o.base ?? "HEAD"} (${ids})`, changed: taken.some((b) => b.changed.length > 0), head };
  } finally {
    await Promise.all(taken.map((b) => b.dispose()));
  }
}

/** The old version doesn't change, so an agent that verifies after every edit only pays for reading it once. */
const memory = new Map<string, Side>();
async function remembered(roots: (string | undefined)[], bases: (Baseline | undefined)[], first: () => Promise<Side>, rest: (s: Side) => Promise<Side>): Promise<Side> {
  const h = createHash("sha1").update(roots.join("\0"));
  // the ignored .env files copied next to it are the one thing the commit doesn't pin down
  for (const b of new Set(bases)) if (b) {
    h.update(`\0${b.sha}`);
    for (const f of await listFiles(b.dir)) if (/(^|\/)\.env(\.|$)/.test(f)) h.update(f).update(await readFile(path.join(b.dir, f)).catch(() => "")); // may be a dead link
  }
  const key = h.digest("hex");
  const hit = memory.get(key);
  if (hit) return { ...hit };
  const side = await rest(await first());
  if (memory.size >= 4) memory.delete(memory.keys().next().value!);
  memory.set(key, side);
  return { ...side };
}

const indexFront = (root: string, same: boolean, be?: Side["backend"]) => (same ? indexFrontend(root, { exclude: be?.files ?? [] }) : indexFrontendOnly(root));

async function hasBackend(root: string): Promise<boolean> {
  try { return !!(await detectProject(root)).backend; } catch { return false; }
}

/** Changed files that no longer parse (and did before): whatever they connect may be missing from the graph. */
async function unreadable(root: string, b: Baseline): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const f of b.changed) {
    if (/(^|\/)node_modules\//.test(f)) continue;
    const now = await hasSyntaxError(path.join(root, f));
    if (!now || (await hasSyntaxError(path.join(b.dir, f)))) continue;
    out.push({ kind: "parse", title: f, detail: `${f}:${now} has a syntax error`, at: `${f}:${now}` });
  }
  return out;
}

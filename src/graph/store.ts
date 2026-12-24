import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FlowGraph } from "./types.js";
import type { FrontendIndex } from "../indexers/frontend.js";

/** v1 keeps the graph as JSON in <root>/.flowtrace/graph.json. Swap for SQLite when repos get big. */
export const graphPath = (root: string) => path.join(path.resolve(root), ".flowtrace", "graph.json");

/** The index is a local cache: keep it out of the user's commits without touching their .gitignore. */
async function prepareDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, ".gitignore"), "*\n");
}

export async function saveGraph(g: FlowGraph): Promise<string> {
  const p = graphPath(g.root);
  await prepareDir(path.dirname(p));
  await writeFile(p, JSON.stringify(g, null, 2));
  return p;
}

export async function loadGraph(root: string): Promise<FlowGraph> {
  const p = graphPath(root);
  try {
    return JSON.parse(await readFile(p, "utf8")) as FlowGraph;
  } catch {
    throw new Error(`No index at ${p}. Run: flowtrace index ${root}`);
  }
}


export const frontendPath = (root: string) => path.join(path.resolve(root), ".flowtrace", "frontend.json");

export async function saveFrontend(ix: FrontendIndex): Promise<string> {
  const p = frontendPath(ix.root);
  await prepareDir(path.dirname(p));
  await writeFile(p, JSON.stringify(ix, null, 2));
  return p;
}

export async function loadFrontend(root: string): Promise<FrontendIndex> {
  const p = frontendPath(root);
  try {
    return JSON.parse(await readFile(p, "utf8")) as FrontendIndex;
  } catch {
    throw new Error(`No frontend index at ${p}. Run: flowtrace index ${root}`);
  }
}

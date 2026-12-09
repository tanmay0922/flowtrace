import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FlowGraph } from "./types.js";
import type { FrontendIndex } from "../indexers/frontend.js";

/** v1 keeps the graph as JSON in <root>/.flowtrace/graph.json. Swap for SQLite when repos get big. */
export const graphPath = (root: string) => path.join(path.resolve(root), ".flowtrace", "graph.json");

export async function saveGraph(g: FlowGraph): Promise<string> {
  const p = graphPath(g.root);
  await mkdir(path.dirname(p), { recursive: true });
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
  await mkdir(path.dirname(p), { recursive: true });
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

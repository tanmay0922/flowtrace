import { readdir } from "node:fs/promises";
import path from "node:path";

const SKIP = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".flowtrace", ".idea", ".gradle", ".mvn", "coverage"]);

/** "build" is output, unless it's a Django app, a Java package or a Next.js route that happens to be called that. */
function isSource(dir: string, entries: string[]): boolean {
  return entries.includes("__init__.py") || /(^|\/)src\/main\//.test(dir) || (/(^|\/)(app|pages)\/(.*\/)?api\//.test(dir) && !/(^|\/)(android|ios)\//.test(dir));
}

/** All files under root (relative paths, forward slashes), skipping build/vendor dirs. */
export async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function rec(dir: string) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") && e.name !== ".") { if (SKIP.has(e.name) || (e.isDirectory() && e.name !== ".well-known")) continue; }
      const abs = path.join(dir, e.name);
      if (SKIP.has(e.name)) {
        if (e.name.startsWith(".") || e.name === "node_modules" || !e.isDirectory()) continue;
        if (!isSource(path.relative(root, abs).split(path.sep).join("/") + "/", await readdir(abs))) continue;
      }
      if (e.isDirectory()) await rec(abs);
      else out.push(path.relative(root, abs).split(path.sep).join("/"));
    }
  }
  await rec(root);
  return out.sort();
}

export const isTestPath = (f: string) => /(^|\/)src\/test\//.test(f) || /(^|\/)test(s)?\//.test(f);

/** Next.js file-system routing: which file serves which URL. No parsing here, only paths. */

export interface NextRoute {
  file: string;
  /** Folder of the Next.js app ("" when it's the repo root). */
  app: string;
  router: "app" | "pages";
  /** "/api/users/{id}", "/api/docs/{...slug}" */
  path: string;
  /** Set when the file looks like a route but Next.js ignores it. */
  ignored?: string;
}

/**
 * `roots` are folders known to hold an app (they have a package.json / next.config). They settle paths
 * where "app" occurs twice, like apps/app/src/app/api/route.ts.
 */
export function nextRouteFile(file: string, roots?: Set<string>): NextRoute | undefined {
  const parts = file.split("/");
  const last = parts[parts.length - 1];
  const at = (dir: string) => parts.map((p, i) => (p === dir && i < parts.length - 1 ? i : -1)).filter((i) => i >= 0);
  const appOf = (i: number) => parts.slice(0, parts[i - 1] === "src" ? i - 1 : i).join("/");
  const pick = (is: number[]) => is.find((i) => roots?.has(appOf(i))) ?? is[0];

  if (/^route\.[jt]sx?$/.test(last)) {
    const i = pick(at("app"));
    if (i === undefined) return;
    const dirs = parts.slice(i + 1, -1);
    const priv = dirs.find((d) => d.startsWith("_"));
    return { file, app: appOf(i), router: "app", path: toPath(dirs), ...(priv && { ignored: `it's inside the private folder ${priv}` }) };
  }
  if (/\.[jt]sx?$/.test(last) && !/\.(test|spec|d)\.[jt]sx?$/.test(last)) {
    const i = pick(at("pages").filter((k) => parts[k + 1] === "api"));
    if (i === undefined) return;
    const segs = [...parts.slice(i + 1, -1), last.replace(/\.[jt]sx?$/, "")];
    if (segs[segs.length - 1] === "index") segs.pop();
    return { file, app: appOf(i), router: "pages", path: toPath(segs, true) };
  }
  return;
}

function toPath(dirs: string[], pages = false): string {
  const out: string[] = [];
  for (const d of dirs) {
    if (!pages && (/^\([^.)][^)]*\)$/.test(d) || d.startsWith("@"))) continue; // (group), @slot
    const m = /^\[\[\.\.\.([^\]]+)\]\]$/.exec(d);
    if (m) { out.push(`{...${word(m[1])}?}`); continue; }
    const c = /^\[\.\.\.([^\]]+)\]$/.exec(d);
    if (c) { out.push(`{...${word(c[1])}}`); continue; }
    const v = /^\[([^\]]+)\]$/.exec(d);
    out.push(v ? `{${word(v[1])}}` : d.replace(/%5F/gi, "_"));
  }
  return "/" + out.join("/");
}
const word = (s: string) => s.replace(/\W/g, "_");

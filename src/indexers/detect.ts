import { existsSync } from "node:fs";
import path from "node:path";

/** Decide whether a folder is a Spring backend or a JS/TS frontend. */
export function detectSide(root: string): "backend" | "frontend" {
  const has = (f: string) => existsSync(path.join(root, f));
  if (has("pom.xml") || has("build.gradle") || has("build.gradle.kts") || has("src/main/java")) return "backend";
  if (has("package.json")) return "frontend";
  throw new Error(`Can't tell what ${root} is: no pom.xml / build.gradle / src/main/java and no package.json.`);
}

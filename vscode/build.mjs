// Bundles the extension (and the flowtrace core it imports from ../src) into dist/extension.js,
// and copies the runtime assets: tree-sitter grammars (wasm) and Mermaid for the webview.
import { build, context } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(path.resolve("../package.json")); // resolve deps from the flowtrace root
const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

mkdirSync("wasm", { recursive: true });
mkdirSync("media", { recursive: true });
cpSync(require.resolve("web-tree-sitter/tree-sitter.wasm"), "wasm/tree-sitter.wasm");
for (const lang of ["java", "typescript", "tsx", "javascript", "python"]) {
  cpSync(require.resolve(`tree-sitter-wasms/out/tree-sitter-${lang}.wasm`), `wasm/tree-sitter-${lang}.wasm`);
}
cpSync(require.resolve("mermaid/dist/mermaid.min.js"), "media/mermaid.min.js");

const options = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  sourcemap: !production,
  minify: production,
  logLevel: "info",
  nodePaths: [path.resolve("../node_modules")],
  // the core's import.meta.url is only used when setWasmDir() wasn't called
  define: { "import.meta.url": "undefined" },
};
if (watch) await (await context(options)).watch();
else await build(options);

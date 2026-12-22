import Parser from "web-tree-sitter";
import { createRequire } from "node:module";
import path from "node:path";

export type SyntaxNode = Parser.SyntaxNode;
export type Lang = "java" | "typescript" | "tsx" | "javascript" | "python";

const WASM: Record<Lang, string> = {
  java: "tree-sitter-java.wasm",
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
};

let initialized: Promise<void> | null = null;
const parsers = new Map<Lang, Parser>();

/**
 * Where the .wasm files live. By default they're resolved from node_modules; a bundled host
 * (the VS Code extension) ships them in its own folder and calls setWasmDir() first.
 */
let wasmDir: string | undefined;
export function setWasmDir(dir: string) { wasmDir = dir; }

function wasmPath(file: string, pkgPath: string): string {
  if (wasmDir) return path.join(wasmDir, file);
  // import.meta is only touched on this path, so bundles that call setWasmDir() never need it
  const req = createRequire(import.meta.url);
  return req.resolve(pkgPath);
}

/** Lazily create one parser per language (WASM, so no native build step). */
export async function getParser(lang: Lang): Promise<Parser> {
  if (!initialized) {
    initialized = Parser.init(wasmDir ? { locateFile: (f: string) => path.join(wasmDir!, f) } : undefined);
  }
  await initialized;
  let p = parsers.get(lang);
  if (!p) {
    const language = await Parser.Language.load(wasmPath(WASM[lang], `tree-sitter-wasms/out/${WASM[lang]}`));
    p = new Parser();
    p.setLanguage(language);
    parsers.set(lang, p);
  }
  return p;
}

/** Depth-first walk yielding every named descendant (including the node itself). */
export function* walk(node: SyntaxNode): Generator<SyntaxNode> {
  yield node;
  for (const child of node.namedChildren) yield* walk(child);
}

export function childOfType(node: SyntaxNode, type: string): SyntaxNode | undefined {
  return node.namedChildren.find((c) => c.type === type);
}

export function childrenOfType(node: SyntaxNode, type: string): SyntaxNode[] {
  return node.namedChildren.filter((c) => c.type === type);
}

/** Strip quotes from a Java/TS string literal. */
export function unquote(text: string): string {
  return text.replace(/^["'`]|["'`]$/g, "");
}

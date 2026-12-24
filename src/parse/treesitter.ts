import Parser from "web-tree-sitter";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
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

/**
 * Syntax trees live in WASM memory, which the garbage collector can't see. Everything parsed inside
 * withTrees() is freed when it finishes; the scope is per async call, so parallel runs don't
 * free each other's trees. The result must not hold on to syntax nodes.
 */
const scope = new AsyncLocalStorage<Parser.Tree[]>();
export async function withTrees<T>(fn: () => Promise<T>): Promise<T> {
  const trees: Parser.Tree[] = [];
  try { return await scope.run(trees, fn); } finally { for (const t of trees) t.delete(); }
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

/** Parse source text; the tree is freed by the surrounding withTrees(). */
export async function parseSource(lang: Lang, src: string): Promise<SyntaxNode> {
  const tree = (await getParser(lang)).parse(src);
  scope.getStore()?.push(tree);
  return tree.rootNode;
}

/** Depth-first walk yielding every named descendant (including the node itself). */
export function* walk(node: SyntaxNode): Generator<SyntaxNode> {
  // an explicit stack: nested generators cost O(depth) per node, which dominated on large repos
  const stack = [node];
  while (stack.length) {
    const n = stack.pop()!;
    yield n;
    const kids = n.namedChildren;
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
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

/** Line of the first syntax error in a file, or undefined if it parses (or isn't a language we read, or is gone). */
export async function hasSyntaxError(file: string): Promise<number | undefined> {
  const ext = path.extname(file).toLowerCase();
  const lang: Lang | undefined = ({ ".java": "java", ".py": "python", ".ts": "typescript", ".tsx": "tsx", ".mts": "typescript", ".cts": "typescript", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript" } as Record<string, Lang>)[ext];
  if (!lang) return;
  let src: string;
  try { src = await readFile(file, "utf8"); } catch { return; }
  const tree = (await getParser(lang)).parse(src);
  try {
    if (!tree.rootNode.hasError) return;
    const find = (n: SyntaxNode): SyntaxNode | undefined => {
      if (n.isError || n.isMissing) return n;
      for (const c of n.children) if (c.hasError || c.isMissing) { const hit = find(c); if (hit) return hit; }
      return;
    };
    return (find(tree.rootNode)?.startPosition.row ?? 0) + 1;
  } finally { tree.delete(); }
}

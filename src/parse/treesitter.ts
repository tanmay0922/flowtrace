import Parser from "web-tree-sitter";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export type SyntaxNode = Parser.SyntaxNode;
export type Lang = "java" | "typescript" | "tsx" | "javascript" | "python";

const WASM: Record<Lang, string> = {
  java: "tree-sitter-wasms/out/tree-sitter-java.wasm",
  typescript: "tree-sitter-wasms/out/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-wasms/out/tree-sitter-tsx.wasm",
  javascript: "tree-sitter-wasms/out/tree-sitter-javascript.wasm",
  python: "tree-sitter-wasms/out/tree-sitter-python.wasm",
};

let initialized: Promise<void> | null = null;
const parsers = new Map<Lang, Parser>();

/** Lazily create one parser per language (WASM, so no native build step). */
export async function getParser(lang: Lang): Promise<Parser> {
  if (!initialized) initialized = Parser.init();
  await initialized;
  let p = parsers.get(lang);
  if (!p) {
    const language = await Parser.Language.load(require.resolve(WASM[lang]));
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

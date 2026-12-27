/**
 * Language-level Java model: classes, annotations, fields, methods and the
 * method calls inside them. Framework-agnostic — spring.ts interprets it.
 */
import { readFile } from "node:fs/promises";
import { getParser, walk, childOfType, unquote, type SyntaxNode } from "../parse/treesitter.js";

export interface Annotation {
  name: string;                               // "GetMapping"
  /** "value" holds the unnamed argument. Arrays are flattened to string[]. */
  args: Record<string, string | string[]>;
}

export interface JavaParam { name: string; type: string; annotations: Annotation[] }
export interface JavaField { name: string; type: string; annotations: Annotation[] }

export interface Invocation {
  /** "this" for unqualified calls, else the receiver identifier / field name. */
  receiver: string;
  name: string;
  line: number;
  /** Number of arguments, used to pick between overloads. */
  argc: number;
}

export interface JavaMethod {
  name: string;
  line: number;
  annotations: Annotation[];
  params: JavaParam[];
  returnType: string;
  invocations: Invocation[];
  /** Local variable name -> declared type, used to resolve receivers. */
  locals: Record<string, string>;
  /** String literals / text blocks in the body (SQL detection). */
  strings: string[];
  /** Raw body text, for small pattern checks (interceptor registration). */
  bodyText: string;
}

export interface JavaClass {
  name: string;
  fqn: string;
  kind: "class" | "interface" | "record" | "enum";
  file: string;
  line: number;
  annotations: Annotation[];
  extends: string[];       // superclass, or super-interfaces for interfaces
  implements: string[];
  /** static final String constants, unresolved parts marked (see constantRef) */
  constants: Record<string, string>;
  typeArgsOfSupers: Record<string, string[]>; // "JpaRepository" -> ["Owner","Integer"]
  fields: JavaField[];
  methods: JavaMethod[];
}

const DECLS = new Set(["class_declaration", "interface_declaration", "record_declaration", "enum_declaration"]);

export async function parseJavaFile(absPath: string, relPath: string): Promise<JavaClass[]> {
  const src = await readFile(absPath, "utf8");
  const parser = await getParser("java");
  const tree = parser.parse(src);
  const root = tree.rootNode;

  const pkgNode = childOfType(root, "package_declaration");
  const pkg = pkgNode ? pkgNode.text.replace(/^package\s+/, "").replace(/;\s*$/, "").trim() : "";

  const out: JavaClass[] = [];
  for (const node of walk(root)) {
    if (!DECLS.has(node.type)) continue;
    out.push(readClass(node, pkg, relPath));
  }
  tree.delete();
  return out;
}

function readClass(node: SyntaxNode, pkg: string, file: string): JavaClass {
  const name = node.childForFieldName("name")?.text ?? "<anon>";
  const kind = node.type.replace("_declaration", "") as JavaClass["kind"];
  const modifiers = childOfType(node, "modifiers");

  const ext: string[] = [];
  const impl: string[] = [];
  const typeArgsOfSupers: Record<string, string[]> = Object.create(null);
  const noteType = (t: SyntaxNode, into: string[]) => {
    const base = baseType(t.text);
    into.push(base);
    const args = typeArgs(t.text);
    if (args.length) typeArgsOfSupers[base] = args;
  };

  const superclass = node.childForFieldName("superclass");
  if (superclass) for (const t of superclass.namedChildren) noteType(t, ext);
  const interfaces = node.childForFieldName("interfaces") ?? childOfType(node, "super_interfaces");
  if (interfaces) for (const tl of interfaces.namedChildren) for (const t of tl.namedChildren) noteType(t, impl);
  const extIfaces = childOfType(node, "extends_interfaces");
  if (extIfaces) for (const tl of extIfaces.namedChildren) for (const t of tl.namedChildren) noteType(t, ext);

  const body = node.childForFieldName("body");
  const fields: JavaField[] = [];
  const methods: JavaMethod[] = [];
  const constants: Record<string, string> = Object.create(null);

  // Record components behave like fields.
  const recordParams = node.type === "record_declaration" ? node.childForFieldName("parameters") : null;
  if (recordParams) {
    for (const p of recordParams.namedChildren) {
      const t = p.childForFieldName("type")?.text;
      const n = p.childForFieldName("name")?.text;
      if (t && n) fields.push({ name: n, type: t, annotations: annotationsOf(childOfType(p, "modifiers")) });
    }
  }

  if (body) {
    for (const member of body.namedChildren) {
      if (member.type === "field_declaration") {
        const type = member.childForFieldName("type")?.text ?? "?";
        const anns = annotationsOf(childOfType(member, "modifiers"));
        for (const d of member.namedChildren.filter((c) => c.type === "variable_declarator")) {
          fields.push({ name: d.childForFieldName("name")?.text ?? "?", type, annotations: anns });
          const init = type === "String" ? d.childForFieldName("value") : undefined;
          if (init && /^(string_literal|binary_expression|identifier|field_access)$/.test(init.type)) constants[d.childForFieldName("name")!.text] = [annotationValue(init)].flat().join("");
        }
      } else if (member.type === "constant_declaration") { // in an interface
        for (const d of member.namedChildren.filter((c) => c.type === "variable_declarator")) {
          const init = d.childForFieldName("value");
          if (init && /^(string_literal|binary_expression|identifier|field_access)$/.test(init.type)) constants[d.childForFieldName("name")!.text] = [annotationValue(init)].flat().join("");
        }
      } else if (member.type === "method_declaration") {
        methods.push(readMethod(member));
      }
    }
  }

  return {
    name,
    fqn: pkg ? `${pkg}.${name}` : name,
    kind,
    file,
    line: node.startPosition.row + 1,
    annotations: annotationsOf(modifiers),
    extends: ext,
    implements: impl,
    constants,
    typeArgsOfSupers,
    fields,
    methods,
  };
}

function readMethod(node: SyntaxNode): JavaMethod {
  const params: JavaParam[] = [];
  const fp = node.childForFieldName("parameters");
  if (fp) {
    for (const p of fp.namedChildren) {
      if (p.type !== "formal_parameter" && p.type !== "spread_parameter") continue;
      params.push({
        name: p.childForFieldName("name")?.text ?? p.namedChildren.at(-1)?.text ?? "?",
        type: p.childForFieldName("type")?.text ?? "?",
        annotations: annotationsOf(childOfType(p, "modifiers")),
      });
    }
  }

  const invocations: Invocation[] = [];
  const locals: Record<string, string> = Object.create(null); // a variable may be called "constructor"
  const strings: string[] = [];
  const body = node.childForFieldName("body");
  if (body) {
    for (const n of walk(body)) {
      if (n.type === "string_literal") strings.push(n.text.startsWith('"""') ? n.text.slice(3, -3) : n.text.slice(1, -1));
      if (n.type === "local_variable_declaration") {
        const t = n.childForFieldName("type")?.text;
        for (const d of n.namedChildren.filter((c) => c.type === "variable_declarator")) {
          const vn = d.childForFieldName("name")?.text;
          if (t && vn && t !== "var") locals[vn] = t;
        }
      }
      if (n.type !== "method_invocation") continue;
      const obj = n.childForFieldName("object");
      const name = n.childForFieldName("name")?.text ?? "?";
      let receiver = "this";
      if (obj) {
        if (obj.type === "field_access" && obj.childForFieldName("object")?.type === "this") {
          receiver = obj.childForFieldName("field")?.text ?? "?";
        } else if (obj.type === "identifier") {
          receiver = obj.text;
        } else {
          receiver = "<expr>"; // chained call etc. — not resolved in v1
        }
      }
      const argc = n.childForFieldName("arguments")?.namedChildren.length ?? 0;
      invocations.push({ receiver, name, line: n.startPosition.row + 1, argc });
    }
  }

  return {
    name: node.childForFieldName("name")?.text ?? "?",
    line: node.startPosition.row + 1,
    annotations: annotationsOf(childOfType(node, "modifiers")),
    params,
    returnType: node.childForFieldName("type")?.text ?? "void",
    invocations,
    locals,
    strings,
    bodyText: body?.text ?? "",
  };
}

export function annotationsOf(modifiers: SyntaxNode | undefined | null): Annotation[] {
  if (!modifiers) return [];
  const out: Annotation[] = [];
  for (const a of modifiers.namedChildren) {
    if (a.type !== "annotation" && a.type !== "marker_annotation") continue;
    const rawName = a.childForFieldName("name")?.text ?? "?";
    const name = rawName.split(".").pop()!;
    const args: Annotation["args"] = {};
    const list = a.childForFieldName("arguments");
    if (list) {
      for (const arg of list.namedChildren) {
        if (arg.type === "element_value_pair") {
          const key = arg.childForFieldName("key")?.text ?? "value";
          const val = arg.childForFieldName("value");
          if (val) args[key] = annotationValue(val);
        } else {
          args.value = annotationValue(arg);
        }
      }
    }
    out.push({ name, args });
  }
  return out;
}

function annotationValue(node: SyntaxNode): string | string[] {
  if (node.type === "element_value_array_initializer") {
    return node.namedChildren.map((c) => {
      const v = annotationValue(c);
      return Array.isArray(v) ? v.join(",") : v;
    });
  }
  if (node.type === "string_literal") return unquote(node.text);
  // "a" + "b" style constant concatenation
  if (node.type === "binary_expression") {
    return node.namedChildren.map((c) => annotationValue(c)).flat().join("");
  }
  if (node.type === "parenthesized_expression") return annotationValue(node.namedChildren[0]);
  if (/^(identifier|field_access|scoped_identifier)$/.test(node.type) && /^([\w.]+\.)?[A-Z][A-Z0-9_]*$/.test(node.text)) return `\u0001${node.text}\u0001`;
  return node.text;
}

/** Put the values of `TbUrlConstants.PREFIX + "/x"` into annotations, once every class has been read. */
export function resolveConstants(classes: JavaClass[]): void {
  const byName = new Map<string, JavaClass[]>();
  for (const c of classes) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  const find = (c: JavaClass, ref: string, depth: number): string | undefined => {
    const parts = ref.split("."), name = parts.pop()!, owner = parts.pop();
    const from = owner ? byName.get(owner) ?? [] : [c, ...[...c.extends, ...c.implements].flatMap((s) => byName.get(s) ?? [])];
    let hit = from.find((x) => name in x.constants);
    if (!hit && !owner) { const all = classes.filter((x) => name in x.constants); if (new Set(all.map((x) => x.constants[name])).size === 1) hit = all[0]; } // import static
    return hit && fill(hit, hit.constants[name], depth + 1);
  };
  const fill = (c: JavaClass, s: string, depth = 0): string => s.replace(/\u0001([^\u0001]+)\u0001/g, (_, ref: string) => (depth < 6 ? find(c, ref, depth) : undefined) ?? ref);
  const fix = (c: JavaClass, anns: Annotation[]) => {
    for (const a of anns) for (const k of Object.keys(a.args)) { const v = a.args[k]; a.args[k] = Array.isArray(v) ? v.map((x) => fill(c, x)) : fill(c, v); }
  };
  for (const c of classes) {
    fix(c, c.annotations);
    for (const f of c.fields) fix(c, f.annotations);
    for (const m of c.methods) { fix(c, m.annotations); for (const p of m.params) fix(c, p.annotations); }
  }
}

/** "ResponseEntity<List<OwnerDto>>" -> "ResponseEntity"; "java.util.List<X>" -> "List" */
export function baseType(t: string): string {
  return t.replace(/<.*$/s, "").replace(/\[\]$/, "").split(".").pop()!.trim();
}

/** Top-level generic arguments: "Map<String, List<X>>" -> ["String", "List<X>"] */
export function typeArgs(t: string): string[] {
  const start = t.indexOf("<");
  if (start < 0) return [];
  const inner = t.slice(start + 1, t.lastIndexOf(">"));
  const out: string[] = [];
  let depth = 0, cur = "";
  for (const ch of inner) {
    if (ch === "<") depth++;
    if (ch === ">") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

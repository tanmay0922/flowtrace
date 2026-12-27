/**
 * Django / Django REST Framework backend indexer.
 *
 * - Starts at ROOT_URLCONF and follows path()/re_path()/include() trees across apps.
 * - DRF routers: router.register(prefix, ViewSet) -> list/create/retrieve/update/partial_update/destroy
 *   (by ViewSet base classes and mixins) plus @action routes.
 * - Function views (@api_view), APIView / generic views (ListCreateAPIView…), Django View classes.
 * - Models -> tables (app_label_model, Meta.db_table), fields -> columns, ForeignKey -> x_id.
 * - Data access per view: queryset / Model.objects.<op> / serializer model; reads vs writes by action.
 * - Known third-party URLconfs (dj_rest_auth, allauth, simplejwt) expanded from a built-in table.
 * - Warns about urls.py modules that define routes but are never included.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseSource, walk, type SyntaxNode, withTrees } from "../parse/treesitter.js";
import { listFiles } from "./files.js";
import { sqlTables, looksLikeSql } from "./sql.js";
import type { Endpoint, FlowGraph, GraphEdge, GraphNode, HttpMethod } from "../graph/types.js";

/* ---------------- DRF knowledge ---------------- */

const ACTION_ROUTES: Record<string, { method: HttpMethod; detail: boolean }> = {
  list: { method: "GET", detail: false }, create: { method: "POST", detail: false },
  retrieve: { method: "GET", detail: true }, update: { method: "PUT", detail: true },
  partial_update: { method: "PATCH", detail: true }, destroy: { method: "DELETE", detail: true },
};
const VIEWSET_ACTIONS: Record<string, string[]> = {
  ModelViewSet: ["list", "create", "retrieve", "update", "partial_update", "destroy"],
  ReadOnlyModelViewSet: ["list", "retrieve"],
  ListModelMixin: ["list"], CreateModelMixin: ["create"], RetrieveModelMixin: ["retrieve"],
  UpdateModelMixin: ["update", "partial_update"], DestroyModelMixin: ["destroy"],
};
const GENERIC_METHODS: Record<string, HttpMethod[]> = {
  ListAPIView: ["GET"], CreateAPIView: ["POST"], ListCreateAPIView: ["GET", "POST"], RetrieveAPIView: ["GET"],
  UpdateAPIView: ["PUT", "PATCH"], DestroyAPIView: ["DELETE"], RetrieveUpdateAPIView: ["GET", "PUT", "PATCH"],
  RetrieveDestroyAPIView: ["GET", "DELETE"], RetrieveUpdateDestroyAPIView: ["GET", "PUT", "PATCH", "DELETE"],
  ListView: ["GET"], DetailView: ["GET"], TemplateView: ["GET"], CreateView: ["GET", "POST"], UpdateView: ["GET", "POST"],
  DeleteView: ["GET", "POST"], FormView: ["GET", "POST"], RedirectView: ["GET"],
};
const WRITE_ACTIONS = new Set(["create", "update", "partial_update", "destroy"]);
const HTTP = ["get", "post", "put", "patch", "delete", "head", "options"];

/** Built-in route tables for popular third-party URLconfs (relative paths, method list). */
const LIBRARY_URLS: Record<string, [string, HttpMethod[], string][]> = {
  "dj_rest_auth.urls": [
    ["password/reset/", ["POST"], "PasswordResetView"], ["password/reset/confirm/", ["POST"], "PasswordResetConfirmView"],
    ["login/", ["POST"], "LoginView"], ["logout/", ["GET", "POST"], "LogoutView"], ["user/", ["GET", "PUT", "PATCH"], "UserDetailsView"],
    ["password/change/", ["POST"], "PasswordChangeView"], ["token/verify/", ["POST"], "TokenVerifyView"], ["token/refresh/", ["POST"], "TokenRefreshView"],
  ],
  "dj_rest_auth.registration.urls": [
    ["", ["POST"], "RegisterView"], ["verify-email/", ["POST"], "VerifyEmailView"], ["resend-email/", ["POST"], "ResendEmailVerificationView"],
  ],
  "rest_framework.urls": [["login/", ["GET", "POST"], "LoginView"], ["logout/", ["POST"], "LogoutView"]],
  "allauth.urls": [["login/", ["GET", "POST"], "LoginView"], ["logout/", ["GET", "POST"], "LogoutView"], ["signup/", ["GET", "POST"], "SignupView"],
    ["password/reset/", ["GET", "POST"], "PasswordResetView"], ["email/", ["GET", "POST"], "EmailView"]],
  "djoser.urls": [["users/", ["GET", "POST"], "UserViewSet"], ["users/me/", ["GET", "PUT", "PATCH", "DELETE"], "UserViewSet.me"]],
  "djoser.urls.jwt": [["jwt/create/", ["POST"], "TokenObtainPairView"], ["jwt/refresh/", ["POST"], "TokenRefreshView"], ["jwt/verify/", ["POST"], "TokenVerifyView"]],
};
const LIBRARY_TABLES: Record<string, string> = { "dj_rest_auth.urls": "auth_user", "dj_rest_auth.registration.urls": "auth_user", "allauth.urls": "auth_user", "djoser.urls": "auth_user" };

/* ---------------- model ---------------- */

interface PyMod {
  file: string;
  dotted: string;
  app: string;                                  // app label guess = top dir of the module
  root: SyntaxNode;
  /** local name -> { module (dotted, absolute), name? } */
  imports: Map<string, { module: string; name?: string }>;
  classes: Map<string, SyntaxNode>;
  functions: Map<string, SyntaxNode>;
  assigns: Map<string, SyntaxNode[]>;          // name -> right-hand sides in order (= and +=)
}

interface DjModel { name: string; table: string; columns: Record<string, string>; file: string; line: number; app: string }

export const indexDjangoBackend = (rootDir: string): Promise<FlowGraph> => withTrees(() => indexDjangoBackendFiles(rootDir));

async function indexDjangoBackendFiles(rootDir: string): Promise<FlowGraph> {
  const root = path.resolve(rootDir);
  const files = (await listFiles(root)).filter((f) => f.endsWith(".py") && !/(^|\/)(migrations|venv|\.venv|env|site-packages|tests?)\//.test(f));
  return new DjangoIndexer(root, files).run();
}

class DjangoIndexer {
  private mods = new Map<string, PyMod>();     // by dotted name
  private base = "";                            // dir containing manage.py
  private nodes = new Map<string, GraphNode>();
  private edges: GraphEdge[] = [];
  private endpoints: Endpoint[] = [];
  private warnings: string[] = [];
  private models = new Map<string, DjModel>(); // by class name
  private includedUrlconfs = new Set<string>();
  private defaultPerms: string[] = [];
  private userTable?: string;
  private unreachable: NonNullable<FlowGraph["unreachable"]> = [];

  constructor(private root: string, private files: string[]) {}

  async run(): Promise<FlowGraph> {
    const manage = this.files.find((f) => /(^|\/)manage\.py$/.test(f));
    this.base = manage ? path.posix.dirname(manage) : "";
    if (this.base === ".") this.base = "";
    for (const f of this.files) {
      try { const m = await this.parse(f); this.mods.set(m.dotted, m); }
      catch (e) { this.warnings.push(`parse failed: ${f} (${(e as Error).message})`); }
    }
    this.collectModels();

    const settings = [...this.mods.values()].find((m) => m.assigns.has("ROOT_URLCONF"));
    const rootConf = settings ? str(settings.assigns.get("ROOT_URLCONF")!.at(-1)!) : undefined;
    if (settings) this.defaultPerms = this.defaultPermissions(settings);
    // AUTH_USER_MODEL = 'jobs.User' -> library auth routes touch jobs_user, not auth_user
    const userModel = settings ? str(settings.assigns.get("AUTH_USER_MODEL")?.at(-1)) : undefined;
    if (userModel) this.userTable = this.models.get(userModel.split(".").pop()!)?.table;
    if (!rootConf) this.warnings.push("ROOT_URLCONF not found in any settings.py");
    else this.walkUrlconf(rootConf, "", [], new Set());

    // urls.py files that define urlpatterns but are never reached from ROOT_URLCONF
    for (const m of this.mods.values()) {
      if (!/(^|\.)urls$/.test(m.dotted) || this.includedUrlconfs.has(m.dotted) || !m.assigns.has("urlpatterns")) continue;
      const would = this.dryRoutes(m);
      for (const r of would) { const [method, p2] = r.split(" "); this.unreachable.push({ method: method as HttpMethod, path: p2, where: m.file, reason: "urls.py never include()d" }); }
      this.warnings.push(`${m.file} is never include()d from ROOT_URLCONF — ${would.length} route(s) unreachable${would.length ? `: ${would.slice(0, 6).join(", ")}${would.length > 6 ? ", …" : ""}` : ""}`);
    }

    for (const t of this.models.values()) {
      this.addNode({ id: `table:${t.table}`, kind: "table", name: t.table, loc: { file: t.file, line: t.line }, data: { columns: t.columns, model: t.name, via: "django" } });
    }
    const byId = new Map<string, Endpoint>();
    for (const e of this.endpoints) if (!byId.has(e.id)) byId.set(e.id, e);
    return {
      version: 1, framework: "django", root: this.root, indexedAt: new Date().toISOString(),
      files: [...this.mods.values()].map((m) => m.file),
      endpoints: [...byId.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)),
      unreachable: this.unreachable,
      nodes: [...this.nodes.values()], edges: this.edges, warnings: [...new Set(this.warnings)],
    };
  }

  /* ---------------- parsing ---------------- */

  private async parse(file: string): Promise<PyMod> {
    const src = await readFile(path.join(this.root, file), "utf8");
    const root = await parseSource("python", src);
    const rel = this.base && file.startsWith(this.base + "/") ? file.slice(this.base.length + 1) : file;
    const dotted = rel.replace(/\.py$/, "").replace(/\/__init__$/, "").split("/").join(".");
    const m: PyMod = { file, dotted, app: dotted.split(".")[0], root, imports: new Map(), classes: new Map(), functions: new Map(), assigns: new Map() };

    // `if settings.DEBUG:` / try: at the top level define names too; assume they apply
    const statements = (n: SyntaxNode): SyntaxNode[] => n.namedChildren.flatMap((st) => (/^(if_statement|elif_clause|else_clause|try_statement|except_clause|finally_clause|with_statement|block)$/.test(st.type) ? statements(st) : [st]));
    for (const st of statements(root)) {
      const def = st.type === "decorated_definition" ? st.childForFieldName("definition")! : st;
      if (def.type === "class_definition") m.classes.set(def.childForFieldName("name")!.text, st);
      if (def.type === "function_definition") m.functions.set(def.childForFieldName("name")!.text, st);
      if (st.type === "import_from_statement") {
        const modNode = st.childForFieldName("module_name")!;
        const absolute = this.absModule(m.dotted, modNode.text, file.endsWith("__init__.py"));
        for (const n of st.childrenForFieldName("name")) {
          if (n.type === "aliased_import") m.imports.set(n.childForFieldName("alias")!.text, { module: absolute, name: n.childForFieldName("name")!.text });
          else m.imports.set(n.text, { module: absolute, name: n.text });
        }
      }
      if (st.type === "import_statement") for (const n of st.namedChildren) {
        if (n.type === "aliased_import") m.imports.set(n.childForFieldName("alias")!.text, { module: n.childForFieldName("name")!.text });
        else m.imports.set(n.text.split(".")[0], { module: n.text.split(".")[0] });
      }
      if (st.type === "expression_statement") {
        const a = st.namedChildren[0];
        if (a?.type === "assignment" || a?.type === "augmented_assignment") {
          const left = a.childForFieldName("left")!.text;
          const right = a.childForFieldName("right");
          // += adds; so does `urlpatterns = [debug] + urlpatterns`, and an assignment inside an `if` may not happen at all
          const adds = a.type !== "assignment" || st.parent?.type === "block" || (left === "urlpatterns" && /\burlpatterns\b/.test(right?.text ?? ""));
          if (right) m.assigns.set(left, [...(adds ? m.assigns.get(left) ?? [] : []), right]);
        }
      }
    }
    return m;
  }

  /** "from .views import X" inside jobs/urls.py -> "jobs.views" */
  private absModule(current: string, spec: string, isPackage: boolean): string {
    if (!spec.startsWith(".")) return spec;
    const dots = spec.match(/^\.+/)![0].length;
    const parts = current.split(".");
    const pkg = isPackage ? parts : parts.slice(0, -1);
    const baseParts = pkg.slice(0, pkg.length - (dots - 1));
    const rest = spec.slice(dots);
    return [...baseParts, ...(rest ? rest.split(".") : [])].join(".");
  }

  /* ---------------- models ---------------- */

  private collectModels() {
    const isModelClass = (m: PyMod, name: string, depth = 0): boolean => {
      const c = m.classes.get(name);
      const def = c && (c.type === "decorated_definition" ? c.childForFieldName("definition")! : c);
      if (!def || depth > 5) return false;
      const supers = def.childForFieldName("superclasses")?.namedChildren.map((s) => s.text) ?? [];
      return supers.some((s) => /(^|\.)(Model|AbstractUser|AbstractBaseUser|PermissionsMixin|TimeStampedModel)$/.test(s) || (s !== name && isModelClass(m, s, depth + 1)));
    };
    for (const m of this.mods.values()) {
      if (!/(^|\.)models$/.test(m.dotted) && !m.dotted.includes(".models.")) continue;
      for (const [name, node] of m.classes) {
        if (!isModelClass(m, name)) continue;
        const def = node.type === "decorated_definition" ? node.childForFieldName("definition")! : node;
        const body = def.childForFieldName("body")!;
        const meta = body.namedChildren.find((c) => c.type === "class_definition" && c.childForFieldName("name")?.text === "Meta");
        const metaAssign = (k: string) => meta?.childForFieldName("body")?.namedChildren
          .map((e) => e.namedChildren[0]).find((a) => a?.type === "assignment" && a.childForFieldName("left")?.text === k)?.childForFieldName("right");
        if (metaAssign("abstract")?.text === "True") continue;
        const app = m.dotted.split(".").at(-2) ?? m.app;
        const table = str(metaAssign("db_table")) ?? `${app}_${name.toLowerCase()}`;
        const columns: Record<string, string> = { ...this.inheritedColumns(m, def) };
        for (const e of body.namedChildren) {
          const a = e.namedChildren[0];
          if (e.type !== "expression_statement" || a?.type !== "assignment") continue;
          const right = a.childForFieldName("right");
          const field = right?.type === "call" ? right.childForFieldName("function")!.text.split(".").pop()! : "";
          if (!/Field$|^ForeignKey$|^OneToOneField$|^ManyToManyField$/.test(field)) continue;
          const col = a.childForFieldName("left")!.text;
          const target = right!.childForFieldName("arguments")?.namedChildren[0]?.text.replace(/['"]/g, "");
          if (field === "ManyToManyField") columns[col] = `M2M → ${target}`;
          else if (field === "ForeignKey" || field === "OneToOneField") columns[col] = `${col}_id → ${target}`;
          else columns[col] = field.replace(/Field$/, "");
        }
        this.models.set(name, { name, table, columns, file: m.file, line: def.startPosition.row + 1, app });
      }
    }
  }

  /** Fields from base classes defined in the same module (abstract TimeStamped etc.). */
  private inheritedColumns(m: PyMod, def: SyntaxNode, depth = 0): Record<string, string> {
    const out: Record<string, string> = {};
    if (depth > 4) return out;
    for (const sup of def.childForFieldName("superclasses")?.namedChildren ?? []) {
      const base = m.classes.get(sup.text);
      const bdef = base && (base.type === "decorated_definition" ? base.childForFieldName("definition")! : base);
      if (!bdef) continue;
      Object.assign(out, this.inheritedColumns(m, bdef, depth + 1));
      for (const e of bdef.childForFieldName("body")?.namedChildren ?? []) {
        const a = e.namedChildren[0];
        if (e.type !== "expression_statement" || a?.type !== "assignment") continue;
        const right = a.childForFieldName("right");
        const field = right?.type === "call" ? right.childForFieldName("function")!.text.split(".").pop()! : "";
        if (/Field$/.test(field)) out[a.childForFieldName("left")!.text] = field.replace(/Field$/, "");
      }
    }
    return out;
  }

  /* ---------------- URLconf walking ---------------- */

  private walkUrlconf(dotted: string, prefix: string, perms: string[], seen: Set<string>) {
    if (seen.has(dotted)) return;
    seen = new Set(seen).add(dotted);
    const m = this.mods.get(dotted);
    if (!m) {
      if (LIBRARY_URLS[dotted]) return this.addLibrary(dotted, prefix);
      if (!/^django\.|admin\.site/.test(dotted)) this.warnings.push(`include('${dotted}') under /${prefix}: not in this repo and not a known library — routes not expanded`);
      return;
    }
    this.includedUrlconfs.add(dotted);
    for (const rhs of m.assigns.get("urlpatterns") ?? []) this.walkPatterns(m, rhs, prefix, perms, seen);
  }

  private walkPatterns(m: PyMod, node: SyntaxNode, prefix: string, perms: string[], seen: Set<string>): void {
    // urlpatterns = [...] / += router.urls / += [...] / static(...)
    if (node.type === "list" || node.type === "tuple") {
      for (const el of node.namedChildren) {
        if (el.type === "list_splat") this.walkPatterns(m, el.namedChildren[0], prefix, perms, seen); // [*user_urls, …]
        else this.walkPattern(m, el, prefix, perms, seen);
      }
      return;
    }
    // user_urls, users.api.user_urls: a list defined here or in another module
    if (node.type === "identifier" || (node.type === "attribute" && node.childForFieldName("attribute")!.text !== "urls")) {
      const hit = this.listNamed(m, node.text);
      const key = hit && `${hit.mod.dotted}:${hit.name}`;
      if (!hit || seen.has(key!)) return;
      if (hit.name === "urlpatterns") this.includedUrlconfs.add(hit.mod.dotted);
      for (const r of hit.mod.assigns.get(hit.name)!) this.walkPatterns(hit.mod, r, prefix, perms, new Set(seen).add(key!));
      return;
    }
    if (node.type === "call") {
      // format_suffix_patterns(urlpatterns), or a helper in this repo that returns a list
      const f = node.childForFieldName("function")!.text;
      const arg = node.childForFieldName("arguments")!.namedChildren[0];
      if (/(^|\.)(format_suffix_patterns|i18n_patterns)$/.test(f)) { for (const a of node.childForFieldName("arguments")!.namedChildren) if (a.type !== "keyword_argument") this.walkPatterns(m, a, prefix, perms, seen); return; }
      if (/(^|\.)(list|tuple|sorted)$/.test(f) && arg) return this.walkPatterns(m, arg, prefix, perms, seen);
      const made = this.returnedBy(m, f, seen);
      if (made) this.walkPatterns(made.mod, made.node, prefix, perms, made.seen);
      return;
    }
    if (node.type === "binary_operator") { for (const c of node.namedChildren) this.walkPatterns(m, c, prefix, perms, seen); return; }
    if (node.type === "attribute" && node.childForFieldName("attribute")?.text === "urls") {
      const routerVar = node.childForFieldName("object")!.text;
      this.walkRouter(m, routerVar, prefix);
    }
  }

  /** A module-level list, following imports: `user_urls`, `users.api.user_urls`. */
  private listNamed(m: PyMod, ref: string, depth = 0): { mod: PyMod; name: string } | undefined {
    if (depth > 5) return;
    const parts = ref.split("."), name = parts.pop()!;
    if (!parts.length) {
      if (m.assigns.has(name)) return { mod: m, name };
      const imp = m.imports.get(name);
      const t = imp?.name && this.mods.get(imp.module);
      return t ? this.listNamed(t, imp!.name!, depth + 1) : undefined;
    }
    const t = this.moduleNamed(m, parts);
    return t && this.listNamed(t, name, depth + 1);
  }

  /** `import users.api` binds only "users", yet the code goes on to say users.api.x */
  private moduleNamed(m: PyMod, parts: string[]): PyMod | undefined {
    const imp = m.imports.get(parts[0]);
    if (!imp) return;
    const head = imp.name ? `${imp.module}.${imp.name}` : imp.module;
    return this.mods.get([head, ...parts.slice(1)].join("."));
  }

  /** What a small helper such as meta_path(Model) returns. */
  private returnedBy(m: PyMod, f: string, seen: Set<string>): { mod: PyMod; node: SyntaxNode; seen: Set<string> } | undefined {
    const fn = this.resolveFunction(m, f);
    const key = fn && `${fn.mod.dotted}()${fn.name}`;
    if (!fn || seen.has(key!)) return;
    const def = fn.node.type === "decorated_definition" ? fn.node.childForFieldName("definition")! : fn.node;
    for (const st of def.childForFieldName("body")?.namedChildren ?? []) if (st.type === "return_statement" && st.namedChildren[0]) return { mod: fn.mod, node: st.namedChildren[0], seen: new Set(seen).add(key!) };
    return;
  }

  private walkPattern(m: PyMod, call: SyntaxNode, prefix: string, perms: string[], seen: Set<string>): void {
    if (call.type !== "call") return;
    const fname = call.childForFieldName("function")!.text;
    const args = call.childForFieldName("arguments")!.namedChildren.filter((a) => a.type !== "keyword_argument" && a.type !== "comment");
    if (!/^(path|re_path|url)$/.test(fname)) {
      const made = this.returnedBy(m, fname, seen);
      if (made) made.node.type === "call" ? this.walkPattern(made.mod, made.node, prefix, perms, made.seen) : this.walkPatterns(made.mod, made.node, prefix, perms, made.seen);
      return;
    }
    if (args.length < 2) return;
    const route = fname === "path" ? str(args[0]) ?? "" : regexToPath(str(args[0]) ?? "");
    const full = joinUrl(prefix, route);
    const view = args[1];

    // include(...)
    if (view.type === "call" && view.childForFieldName("function")!.text === "include") {
      const inc = view.childForFieldName("arguments")!.namedChildren[0];
      if (!inc) return;
      if (inc.type === "string") return this.walkUrlconf(str(inc)!, full, perms, seen);
      if (inc.type === "attribute" && inc.childForFieldName("attribute")?.text === "urls") {
        const obj = inc.childForFieldName("object")!.text;
        if (obj === "admin.site") return;
        return this.walkRouter(m, obj, full);
      }
      if (inc.type === "list") return this.walkPatterns(m, inc, full, perms, seen);
      if (inc.type === "tuple") return this.walkPatterns(m, inc.namedChildren[0], full, perms, seen);
      if (inc.type === "identifier" || inc.type === "attribute") {
        if (this.listNamed(m, inc.text)) return this.walkPatterns(m, inc, full, perms, seen);
        // include(users.urls) / include(user_urls) where it is a module
        const mod = this.moduleNamed(m, inc.text.split("."));
        if (mod) return this.walkUrlconf(mod.dotted, full, perms, seen);
        this.warnings.push(`include(${inc.text}) under /${full}: not found in this repo, so its routes are not listed`);
        return;
      }
      if (inc.type === "call") return this.walkPatterns(m, inc, full, perms, seen);
      return;
    }
    if (view.type === "attribute" && view.text === "admin.site.urls") return;
    this.addViewRoutes(m, view, full);
  }

  private walkRouter(m: PyMod, routerVar: string, prefix: string, depth = 0): void {
    if (!m.assigns.has(routerVar) && depth < 5) {
      // from .routers import router
      const at = this.listNamed(m, routerVar);
      if (at && at.mod !== m) return this.walkRouter(at.mod, at.name, prefix, depth + 1);
    }
    for (const n of walk(m.root)) {
      if (n.type !== "call" || n.childForFieldName("function")?.text !== `${routerVar}.register`) continue;
      const args = n.childForFieldName("arguments")!.namedChildren;
      const pos = args.filter((a) => a.type !== "keyword_argument");
      const kw = (k: string) => args.find((a) => a.type === "keyword_argument" && a.childForFieldName("name")?.text === k)?.childForFieldName("value");
      const routePrefix = str(pos[0]) ?? "";
      const vsNode = pos[1] ?? kw("viewset");
      if (!vsNode) continue;
      const vs = this.resolveClass(m, vsNode.text);
      if (!vs) { this.warnings.push(`router.register('${routePrefix}', ${vsNode.text}): ViewSet not found`); continue; }
      // DefaultRouter/SimpleRouter put a slash after the prefix: job-listings/ and job-listings/{pk}/
      this.addViewSetRoutes(vs.mod, vs.name, vs.node, joinUrl(prefix, routePrefix.replace(/\/?$/, "/")));
    }
  }

  /* ---------------- views ---------------- */

  private addViewRoutes(m: PyMod, view: SyntaxNode, fullPath: string) {
    // SomeView.as_view() / SomeViewSet.as_view({'get': 'list'})
    if (view.type === "call" && view.childForFieldName("function")!.text.endsWith(".as_view")) {
      const clsName = view.childForFieldName("function")!.text.replace(/\.as_view$/, "");
      const c = this.resolveClass(m, clsName);
      const mapping = view.childForFieldName("arguments")!.namedChildren[0];
      if (!c) { this.addEndpoint(["ANY"], fullPath, { className: clsName.split(".").pop()!, method: "as_view" }, undefined, 0.5); return; }
      if (mapping?.type === "dictionary") {
        for (const p of mapping.namedChildren) {
          const method = str(p.childForFieldName("key"))!.toUpperCase() as HttpMethod;
          const action = str(p.childForFieldName("value"))!;
          this.addAction(c.mod, c.name, c.node, action, method, fullPath);
        }
        return;
      }
      const methods = this.classMethods(c.mod, c.node);
      for (const meth of methods) {
        const handlerName = this.findMethod(c.node, meth.toLowerCase()) ? meth.toLowerCase() : meth.toLowerCase();
        this.addEndpoint([meth], fullPath, this.unit(c.mod, c.name, handlerName, c.node, [meth]), this.viewPerms(c.node), 0.85);
      }
      return;
    }
    // function view: views.fn / fn
    const fn = this.resolveFunction(m, view.text);
    if (fn) {
      const methods = apiViewMethods(fn.node);
      for (const meth of methods) this.addEndpoint([meth], fullPath, this.unit(fn.mod, "", fn.name, fn.node, [meth]), [], 0.85);
      return;
    }
    this.addEndpoint(["ANY"], fullPath, { className: "?", method: view.text }, undefined, 0.4);
    this.warnings.push(`view ${view.text} for /${fullPath} not found in source`);
  }

  private addViewSetRoutes(m: PyMod, name: string, node: SyntaxNode, prefix: string) {
    const actions = this.viewSetActions(m, node);
    const lookup = str(this.classAttr(node, "lookup_field")) ?? "pk";
    for (const a of actions) {
      const r = ACTION_ROUTES[a];
      this.addAction(m, name, node, a, r.method, r.detail ? joinUrl(prefix, `{${lookup}}/`) : prefix);
    }
    // @action(detail=..., methods=[...], url_path=...)
    for (const st of classBody(node)) {
      if (st.type !== "decorated_definition") continue;
      const dec = st.namedChildren.find((d) => d.type === "decorator" && /^@action\b/.test(d.text));
      if (!dec) continue;
      const fn = st.childForFieldName("definition")!;
      const fname = fn.childForFieldName("name")!.text;
      const call = dec.namedChildren[0];
      const kw = (k: string) => call?.type === "call" ? call.childForFieldName("arguments")!.namedChildren.find((x) => x.type === "keyword_argument" && x.childForFieldName("name")?.text === k)?.childForFieldName("value") : undefined;
      const detail = kw("detail")?.text === "True";
      const methods = kw("methods") ? kw("methods")!.namedChildren.map((x) => str(x)!.toUpperCase() as HttpMethod) : ["GET" as HttpMethod];
      const urlPath = str(kw("url_path")) ?? fname.replace(/_/g, "-");
      const p = detail ? joinUrl(prefix, `{${lookup}}/${urlPath}/`) : joinUrl(prefix, `${urlPath}/`);
      for (const meth of methods) this.addEndpoint([meth], p, this.unit(m, name, fname, node, [meth], fname), this.viewPerms(node), 0.9);
    }
  }

  private addAction(m: PyMod, cls: string, node: SyntaxNode, action: string, method: HttpMethod, p: string) {
    this.addEndpoint([method], p, this.unit(m, cls, action, node, [method], action), this.viewPerms(node), 0.9);
  }

  private viewSetActions(m: PyMod, node: SyntaxNode, depth = 0): string[] {
    const acts = new Set<string>();
    const def = node.type === "decorated_definition" ? node.childForFieldName("definition")! : node;
    for (const s of def.childForFieldName("superclasses")?.namedChildren ?? []) {
      const base = s.text.split(".").pop()!;
      for (const a of VIEWSET_ACTIONS[base] ?? []) acts.add(a);
      const local = depth < 4 ? this.resolveClass(m, s.text) : undefined;
      if (local) for (const a of this.viewSetActions(local.mod, local.node, depth + 1)) acts.add(a);
    }
    for (const a of Object.keys(ACTION_ROUTES)) if (this.findMethod(node, a)) acts.add(a);
    return [...acts].filter((a) => ACTION_ROUTES[a]);
  }

  /** HTTP methods a class-based view answers: generic base table + get()/post()… it defines. */
  private classMethods(m: PyMod, node: SyntaxNode, depth = 0): HttpMethod[] {
    const out = new Set<HttpMethod>();
    const def = node.type === "decorated_definition" ? node.childForFieldName("definition")! : node;
    for (const s of def.childForFieldName("superclasses")?.namedChildren ?? []) {
      for (const meth of GENERIC_METHODS[s.text.split(".").pop()!] ?? []) out.add(meth);
      const local = depth < 4 ? this.resolveClass(m, s.text) : undefined;
      if (local) for (const meth of this.classMethods(local.mod, local.node, depth + 1)) out.add(meth);
    }
    for (const h of HTTP) if (this.findMethod(node, h)) out.add(h.toUpperCase() as HttpMethod);
    return out.size ? [...out] : ["ANY"];
  }

  private viewPerms(node: SyntaxNode): string[] {
    const p = this.classAttr(node, "permission_classes");
    if (p) return p.namedChildren.map((x) => x.text);
    return this.defaultPerms;
  }

  private defaultPermissions(settings: PyMod): string[] {
    const rf = settings.assigns.get("REST_FRAMEWORK")?.at(-1);
    if (rf?.type !== "dictionary") return [];
    for (const p of rf.namedChildren) {
      if (str(p.childForFieldName("key")) === "DEFAULT_PERMISSION_CLASSES") {
        return (p.childForFieldName("value")?.namedChildren ?? []).map((x) => (str(x) ?? x.text).split(".").pop()!);
      }
    }
    return [];
  }

  /* ---------------- units + data ---------------- */

  /**
   * Graph unit for a view method / action. If the method isn't written in the class
   * (inherited ModelViewSet.list), a synthetic unit records the data access implied by queryset/serializer.
   */
  private unit(m: PyMod, cls: string, method: string, clsNode: SyntaxNode | undefined, httpMethods: HttpMethod[], action?: string) {
    const owner = cls || modTail(m.dotted);
    const id = `method:${m.dotted}${cls ? "." + cls : ""}#${method}`;
    const fnNode = cls && clsNode ? this.findMethod(clsNode, method) : this.mods.get(m.dotted)?.functions.get(method);
    const data: { table: string; op: "read" | "write"; via: string }[] = [];
    const note = (table: string, op: "read" | "write", via: string) => {
      const e = data.find((d) => d.table === table);
      if (e) { if (op === "write") e.op = "write"; } else data.push({ table, op, via });
    };
    const isWrite = (action && WRITE_ACTIONS.has(action)) || httpMethods.some((h) => ["POST", "PUT", "PATCH", "DELETE"].includes(h));
    // queryset / serializer_class model
    let serializer: string | undefined;
    if (clsNode) {
      const qs = this.classAttr(clsNode, "queryset");
      const qModel = qs?.text.match(/^(\w+)\.objects/)?.[1];
      if (qModel && this.models.has(qModel)) note(this.models.get(qModel)!.table, isWrite && !fnNode ? "write" : "read", "django");
      else if (fnNode ? /\bself\.(get_queryset|get_object|filter_queryset)\(/.test(fnNode.text) : action !== "create") {
        // def get_queryset(self): return Application.objects.filter(applicant=self.request.user)
        const [main, ...others] = this.getQuerysetModels(clsNode);
        if (main) note(main.table, isWrite && !fnNode && method !== "post" ? "write" : "read", "django");
        for (const o of others) note(o.table, "read", "django");
      }
      serializer = this.classAttr(clsNode, "serializer_class")?.text;
    }
    // explicit ORM calls inside the method body
    if (fnNode) {
      for (const n of walk(fnNode)) {
        if (n.type === "string" && looksLikeSql(str(n) ?? "")) for (const u of sqlTables(str(n)!)) note(u.table, u.op, "sql");
        if (n.type !== "call") continue;
        const f = n.childForFieldName("function")!.text;
        const om = f.match(/^(\w+)\.objects\.(?:.*\.)?(\w+)$/);
        if (om && this.models.has(om[1])) {
          note(this.models.get(om[1])!.table, /^(create|update|delete|bulk_create|bulk_update|get_or_create|update_or_create)$/.test(om[2]) ? "write" : "read", "django");
        }
        if (/\.(save|delete)$/.test(f) && !om) {
          const qModel = clsNode ? this.classAttr(clsNode, "queryset")?.text.match(/^(\w+)\.objects/)?.[1] : undefined;
          const own = qModel ? this.models.get(qModel) : clsNode && !/serializer\.save$/.test(f) && /\bself\.get_object\(/.test(fnNode.text) ? this.getQuerysetModels(clsNode)[0] : undefined;
          if (own) note(own.table, "write", "django");
          else if (/serializer\.save$/.test(f) && serializer) this.serializerModel(m, serializer) && note(this.serializerModel(m, serializer)!.table, "write", "django");
        }
        if (/serializer\.save$/.test(f) && serializer && this.serializerModel(m, serializer)) note(this.serializerModel(m, serializer)!.table, "write", "django");
      }
    } else if (serializer && isWrite && this.serializerModel(m, serializer)) {
      note(this.serializerModel(m, serializer)!.table, "write", "django");
    }
    const loc = { file: m.file, line: (fnNode ?? clsNode)?.startPosition.row !== undefined ? (fnNode ?? clsNode)!.startPosition.row + 1 : 1 };
    this.addNode({ id, kind: "method", name: `${owner}.${method}`, loc,
      data: { className: owner, role: cls ? (action ? "viewset" : "view") : "view", sql: data.length ? data : undefined, inherited: !fnNode && !!cls ? true : undefined,
        serializer } });
    if (serializer) {
      const sm = this.serializerModel(m, serializer);
      this.addNode({ id: `dto:${serializer}`, kind: "dto", name: serializer, data: { fields: sm ? this.serializerFields(m, serializer, sm) : {}, model: sm?.name } });
    }
    return { className: owner, method, id, loc, serializer };
  }

  /** Models used in get_queryset(); the one it returns comes first. */
  private getQuerysetModels(clsNode: SyntaxNode): DjModel[] {
    const fn = this.findMethod(clsNode, "get_queryset");
    if (!fn) return [];
    const names = (n: SyntaxNode) => [...walk(n)].filter((x) => x.type === "attribute" && x.childForFieldName("attribute")?.text === "objects").map((x) => x.childForFieldName("object")!.text.split(".").pop()!);
    const returned = [...walk(fn)].filter((n) => n.type === "return_statement").flatMap((r) => names(r).slice(0, 1));
    return [...new Set([...returned, ...names(fn)])].map((n) => this.models.get(n)).filter((x): x is DjModel => !!x);
  }

  private serializerModel(m: PyMod, serializer: string): DjModel | undefined {
    const c = this.resolveClass(m, serializer);
    if (!c) return;
    const meta = classBody(c.node).find((s) => s.type === "class_definition" && s.childForFieldName("name")?.text === "Meta");
    const model = meta?.childForFieldName("body")?.namedChildren.map((e) => e.namedChildren[0])
      .find((a) => a?.type === "assignment" && a.childForFieldName("left")?.text === "model")?.childForFieldName("right")?.text;
    return model ? this.models.get(model.split(".").pop()!) : undefined;
  }

  private serializerFields(m: PyMod, serializer: string, model: DjModel): Record<string, string> {
    const c = this.resolveClass(m, serializer)!;
    const meta = classBody(c.node).find((s) => s.type === "class_definition" && s.childForFieldName("name")?.text === "Meta");
    const fields = meta?.childForFieldName("body")?.namedChildren.map((e) => e.namedChildren[0])
      .find((a) => a?.type === "assignment" && a.childForFieldName("left")?.text === "fields")?.childForFieldName("right");
    if (!fields || str(fields) === "__all__") return { id: "AutoField", ...model.columns };
    const out: Record<string, string> = {};
    for (const f of fields.namedChildren) { const k = str(f); if (k) out[k] = model.columns[k] ?? "?"; }
    return out;
  }

  private addEndpoint(methods: HttpMethod[], p: string, h: { className: string; method: string; id?: string; loc?: { file: string; line: number }; serializer?: string }, perms: string[] | undefined, confidence: number) {
    const tmpl = toTemplate(p);
    for (const method of methods) {
      const e: Endpoint = {
        id: `${method} ${tmpl}`, method, path: tmpl, rawPath: p, appPath: tmpl,
        handler: h.loc ? { className: h.className, method: h.method, loc: h.loc } : undefined,
        params: [...tmpl.matchAll(/\{(\w+)\}/g)].map((x) => ({ name: x[1], in: "path" as const, required: true })),
        source: "django", confidence,
        before: perms?.length ? perms.map((pc) => ({ kind: "permission" as const, className: "DRF", method: pc.split(".").pop()!, pattern: tmpl })) : undefined,
        responseType: h.serializer,
      };
      this.endpoints.push(e);
      this.addNode({ id: `endpoint:${e.id}`, kind: "endpoint", name: e.id, loc: h.loc, data: { source: "django" } });
      if (h.id) this.edges.push({ from: `endpoint:${e.id}`, to: h.id, kind: "handled_by", confidence, via: "django url" });
      if (h.serializer) this.edges.push({ from: `endpoint:${e.id}`, to: `dto:${h.serializer}`, kind: method === "GET" ? "returns" : "accepts", confidence: 0.8 });
    }
  }

  private addLibrary(dotted: string, prefix: string) {
    const table = LIBRARY_TABLES[dotted] === "auth_user" ? (this.userTable ?? "auth_user") : LIBRARY_TABLES[dotted];
    for (const [rel, methods, view] of LIBRARY_URLS[dotted]) {
      const p = toTemplate(joinUrl(prefix, rel));
      const lib = dotted.split(".")[0];
      for (const method of methods) {
        // one view, but GET only reads while PUT / POST write: a node for each side
        const op = method === "GET" ? "read" : "write";
        const id = `method:${lib}#${view}${op === "read" ? ":read" : ""}`;
        this.addNode({ id, kind: "method", name: `${lib}.${view}`, data: { className: lib, role: "library", sql: table ? [{ table, op, via: "library" }] : undefined } });
        const e: Endpoint = { id: `${method} ${p}`, method, path: p, rawPath: rel, appPath: p, params: [], source: "library", confidence: 0.8,
          handler: { className: lib, method: view, loc: { file: `(${dotted})`, line: 0 } } };
        this.endpoints.push(e);
        this.addNode({ id: `endpoint:${e.id}`, kind: "endpoint", name: e.id, data: { source: "library", library: dotted } });
        this.edges.push({ from: `endpoint:${e.id}`, to: id, kind: "handled_by", confidence: 0.8, via: dotted });
      }
    }
  }

  /** Routes a never-included urls.py *would* serve (relative), for the warning. */
  private dryRoutes(m: PyMod): string[] {
    const saved = { endpoints: this.endpoints, nodes: new Map(this.nodes), edges: this.edges, warnings: this.warnings, inc: new Set(this.includedUrlconfs) };
    this.endpoints = []; this.edges = []; this.warnings = [];
    for (const rhs of m.assigns.get("urlpatterns") ?? []) this.walkPatterns(m, rhs, "", [], new Set([m.dotted]));
    const out = this.endpoints.map((e) => `${e.method} ${e.path}`);
    this.endpoints = saved.endpoints; this.nodes = saved.nodes; this.edges = saved.edges; this.warnings = saved.warnings; this.includedUrlconfs = saved.inc;
    return out;
  }

  /* ---------------- resolution helpers ---------------- */

  private resolveClass(m: PyMod, ref: string, depth = 0): { mod: PyMod; name: string; node: SyntaxNode } | undefined {
    const parts = ref.split(".");
    if (parts.length === 1) {
      const local = m.classes.get(ref);
      if (local) return { mod: m, name: ref, node: local };
      const imp = m.imports.get(ref);
      const t = imp && this.mods.get(imp.module);
      const name = imp?.name ?? ref;
      if (t?.classes.has(name)) return { mod: t, name, node: t.classes.get(name)! };
      return t && t !== m && depth < 5 ? this.resolveClass(t, name, depth + 1) : undefined; // re-exported by a package's __init__.py
    }
    // views.JobViewSet  (from . import views)
    const t = this.moduleNamed(m, parts.slice(0, -1));
    return t && depth < 5 ? this.resolveClass(t, parts.at(-1)!, depth + 1) : undefined;
  }

  private resolveFunction(m: PyMod, ref: string, depth = 0): { mod: PyMod; name: string; node: SyntaxNode } | undefined {
    const parts = ref.split(".");
    if (parts.length === 1) {
      if (m.functions.has(ref)) return { mod: m, name: ref, node: m.functions.get(ref)! };
      const imp = m.imports.get(ref);
      const t = imp && this.mods.get(imp.module);
      if (t && imp?.name && t.functions.has(imp.name)) return { mod: t, name: imp.name, node: t.functions.get(imp.name)! };
      return t && imp?.name && t !== m && depth < 5 ? this.resolveFunction(t, imp.name, depth + 1) : undefined;
    }
    const t = this.moduleNamed(m, parts.slice(0, -1));
    return t && depth < 5 ? this.resolveFunction(t, parts.at(-1)!, depth + 1) : undefined;
  }

  private findMethod(clsNode: SyntaxNode, name: string): SyntaxNode | undefined {
    for (const st of classBody(clsNode)) {
      const def = st.type === "decorated_definition" ? st.childForFieldName("definition")! : st;
      if (def.type === "function_definition" && def.childForFieldName("name")?.text === name) return st;
    }
    return;
  }

  private classAttr(clsNode: SyntaxNode, name: string): SyntaxNode | undefined {
    for (const st of classBody(clsNode)) {
      const a = st.namedChildren[0];
      if (st.type === "expression_statement" && a?.type === "assignment" && a.childForFieldName("left")?.text === name) return a.childForFieldName("right") ?? undefined;
    }
    return;
  }

  private addNode(n: GraphNode) { if (!this.nodes.has(n.id)) this.nodes.set(n.id, n); }
}

/* ------------------------------------------------------------------ */

function classBody(node: SyntaxNode): SyntaxNode[] {
  const def = node.type === "decorated_definition" ? node.childForFieldName("definition")! : node;
  return def.childForFieldName("body")?.namedChildren ?? [];
}

/** Python string literal -> its content (handles r'' prefixes, implicit concatenation). */
function str(n: SyntaxNode | null | undefined): string | undefined {
  if (!n) return;
  if (n.type === "concatenated_string") return n.namedChildren.map((c) => str(c) ?? "").join("");
  if (n.type !== "string") return;
  const content = n.namedChildren.filter((c) => c.type === "string_content").map((c) => c.text).join("");
  return content;
}

function apiViewMethods(fnNode: SyntaxNode): HttpMethod[] {
  for (const d of fnNode.namedChildren.filter((c) => c.type === "decorator")) {
    const m = d.text.match(/@(?:api_view|require_http_methods)\(\s*\[([^\]]*)\]/);
    if (m) return [...m[1].matchAll(/['"](\w+)['"]/g)].map((x) => x[1].toUpperCase() as HttpMethod);
    if (/@require_GET\b/.test(d.text)) return ["GET"];
    if (/@require_POST\b/.test(d.text)) return ["POST"];
  }
  if (fnNode.namedChildren.some((c) => c.type === "decorator" && /@api_view\b/.test(c.text))) return ["GET"];
  return ["ANY"];
}

/** re_path regex -> path-ish: ^jobs/(?P<pk>\d+)/$ -> jobs/<pk>/ */
function regexToPath(r: string): string {
  return r.replace(/^\^/, "").replace(/\$$/, "").replace(/\(\?P<(\w+)>[^)]*\)/g, "<$1>").replace(/\\/g, "");
}

/** "<int:pk>" / "<pk>" -> "{pk}" */
function toTemplate(p: string): string {
  const t = p.replace(/<(?:\w+:)?(\w+)>/g, "{$1}");
  return t.length > 1 ? t.replace(/\/+$/, "") : t;
}

function joinUrl(a: string, b: string): string {
  const joined = "/" + [a, b].map((x) => x.replace(/^\/+/, "")).filter(Boolean).join("").replace(/\/{2,}/g, "/");
  return joined;
}

function modTail(dotted: string): string { return dotted.split(".").at(-1)!; }

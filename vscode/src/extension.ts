/**
 * flowtrace for VS Code.
 *
 *  - Diagram panel: app map + sequence diagram per screen / endpoint; click a box to open its code
 *  - CodeLens: "show flow" on components, "⇒ GET /x → handler" on API calls, "called by …" on handlers
 *  - Problems panel: frontend calls with no backend route, broken backend wiring
 *  - Sidebar tree (Explorer › flowtrace), status bar summary, re-index on save
 */
import * as vscode from "vscode";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { setWasmDir } from "../../src/parse/treesitter.js";
import { indexProject, indexBackend } from "../../src/indexers/project.js";
import { indexFrontend, type FrontendIndex } from "../../src/indexers/frontend.js";
import { isDrift, linkCalls, findUnits, type CallLink } from "../../src/trace/flow.js";
import { buildDiagramModel, type DiagramModel } from "../../src/render/mermaid.js";
import { renderDiagramHtml, renderDiagramMarkdown } from "../../src/render/html.js";
import type { FlowGraph, Endpoint } from "../../src/graph/types.js";

const WIRING = /never mounted|never include|doesn't exist|not found in source|handler not resolved|duplicate route/;
const WATCHED = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|ya?ml|properties|json)$/;

interface Index {
  root: string;
  fe?: FrontendIndex;
  be?: FlowGraph;
  links: CallLink[];
  model: DiagramModel;
  ms: number;
}

export function activate(ctx: vscode.ExtensionContext) {
  setWasmDir(path.join(ctx.extensionPath, "wasm"));
  const ft = new Flowtrace(ctx);
  ctx.subscriptions.push(ft);
  ft.start();
  return ft; // exposed for tests
}

export function deactivate() { /* disposables handle cleanup */ }

export class Flowtrace implements vscode.Disposable {
  index?: Index;
  private disposables: vscode.Disposable[] = [];
  readonly diagnostics = vscode.languages.createDiagnosticCollection("flowtrace");
  readonly output = vscode.window.createOutputChannel("flowtrace");
  readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private panel?: vscode.WebviewPanel;
  private codeLensEmitter = new vscode.EventEmitter<void>();
  readonly tree = new FlowTree(this);
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;

  constructor(private ctx: vscode.ExtensionContext) {
    const cmd = (id: string, fn: (...a: any[]) => unknown) => this.disposables.push(vscode.commands.registerCommand(id, fn));
    cmd("flowtrace.showMap", () => this.showPanel());
    cmd("flowtrace.showFlow", (name?: string) => this.showFlow(name));
    cmd("flowtrace.showEndpoint", (id?: string) => this.showEndpoint(id));
    cmd("flowtrace.refresh", () => this.refresh(true));
    cmd("flowtrace.check", () => this.check());
    cmd("flowtrace.exportHtml", () => this.export("html"));
    cmd("flowtrace.exportMarkdown", () => this.export("md"));
    cmd("flowtrace.open", (file: string, line: number) => this.openAt(file, line));

    this.disposables.push(
      this.diagnostics, this.output, this.status, this.codeLensEmitter,
      vscode.window.registerTreeDataProvider("flowtrace.view", this.tree),
      vscode.languages.registerCodeLensProvider(
        [{ scheme: "file", pattern: "**/*.{ts,tsx,js,jsx,mjs,cjs,py,java}" }],
        { provideCodeLenses: (doc) => this.codeLenses(doc), onDidChangeCodeLenses: this.codeLensEmitter.event },
      ),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (this.cfg<boolean>("refreshOnSave", true) && WATCHED.test(doc.fileName) && this.inScope(doc.fileName)) this.schedule();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("flowtrace")) this.refresh(); }),
    );
    this.status.command = "flowtrace.showMap";
    this.status.text = "$(sync~spin) flowtrace";
    this.status.tooltip = "flowtrace: indexing…";
  }

  start() {
    if (!vscode.workspace.workspaceFolders?.length) return;
    this.status.show();
    void this.refresh();
  }

  dispose() { for (const d of this.disposables) d.dispose(); this.panel?.dispose(); }

  private cfg<T>(key: string, def: T): T { return vscode.workspace.getConfiguration("flowtrace").get<T>(key, def); }

  private roots(): { root: string; fe?: string; be?: string } | undefined {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws) return;
    const rel = (p: string) => (p ? path.resolve(ws, p) : undefined);
    return { root: ws, fe: rel(this.cfg("frontendPath", "")), be: rel(this.cfg("backendPath", "")) };
  }

  private inScope(file: string): boolean {
    const r = this.roots();
    return !!r && [r.root, r.fe, r.be].some((x) => x && file.startsWith(x)) && !/[\\/](node_modules|\.flowtrace|dist|build|target)[\\/]/.test(file);
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), 700);
  }

  /** Index the workspace (or the configured frontend/backend folders) and update every view. */
  async refresh(announce = false): Promise<void> {
    if (this.running) { await this.running; }
    const r = this.roots();
    if (!r) return;
    this.running = (async () => {
      const t0 = Date.now();
      this.status.text = "$(sync~spin) flowtrace";
      try {
        let fe: FrontendIndex | undefined;
        let be: FlowGraph | undefined;
        if (r.fe || r.be) {
          be = r.be ? await indexBackend(r.be) : (await indexProject(r.root)).backend;
          fe = r.fe ? await indexFrontend(r.fe, { exclude: r.fe === (r.be ?? r.root) ? be?.files ?? [] : [] }) : (await indexProject(r.root)).frontend;
        } else {
          const res = await indexProject(r.root);
          fe = res.frontend; be = res.backend;
        }
        const links = fe && be ? linkCalls(fe, be) : [];
        const model = buildDiagramModel(path.basename(r.root), fe, be, { withLocations: true });
        this.index = { root: r.root, fe, be, links, model, ms: Date.now() - t0 };
        this.publishDiagnostics();
        this.updateStatus();
        this.codeLensEmitter.fire();
        this.tree.refresh();
        if (this.panel) this.renderPanel();
        this.output.appendLine(`[${new Date().toLocaleTimeString()}] indexed in ${this.index.ms} ms: ${be ? `${be.framework} ${be.endpoints.length} endpoints` : "no backend"}, ${fe ? `${fe.apiCalls.length} frontend calls` : "no frontend"}, ${model.problems.length} problem(s)`);
        for (const w of be?.warnings ?? []) this.output.appendLine(`  ⚠ ${w}`);
        if (announce) void vscode.window.showInformationMessage(`flowtrace: ${this.summary()}`);
      } catch (e) {
        this.status.text = "$(error) flowtrace";
        this.status.tooltip = String((e as Error).message ?? e);
        this.output.appendLine(`indexing failed: ${(e as Error).stack ?? e}`);
        if (announce) void vscode.window.showErrorMessage(`flowtrace: ${(e as Error).message}`);
      }
    })();
    await this.running;
    this.running = undefined;
  }

  summary(): string {
    const ix = this.index;
    if (!ix) return "not indexed";
    const parts: string[] = [];
    if (ix.be) parts.push(`${ix.be.endpoints.filter((e) => e.source !== "library").length} endpoints (${ix.be.framework})`);
    if (ix.fe && ix.be) parts.push(`${ix.links.filter((l) => l.status === "matched").length}/${ix.links.length} calls matched`, ...(ix.links.some((l) => l.unsure) ? [`${ix.links.filter((l) => l.unsure).length} not checked`] : []));
    else if (ix.fe) parts.push(`${ix.fe.apiCalls.length} frontend calls (no backend found — set flowtrace.backendPath)`);
    parts.push(ix.model.problems.length ? `${ix.model.problems.length} problem(s)` : ix.be ? "no problems" : "nothing checked");
    return parts.join(" · ");
  }

  private updateStatus() {
    const p = this.index?.model.problems.length ?? 0;
    const ix = this.index!;
    // third-party and run-time-only URLs weren't checked, so they don't count as fine
    const checked = ix.links.filter((l) => l.status === "matched").length;
    this.status.text = p ? `$(warning) flowtrace: ${p}` : checked ? `$(pass) flowtrace: ${checked}/${ix.links.length}` : "$(type-hierarchy) flowtrace";
    this.status.tooltip = `flowtrace — ${this.summary()}\nClick to open the diagrams`;
  }

  /* ---------------- Problems panel ---------------- */

  private publishDiagnostics() {
    this.diagnostics.clear();
    const ix = this.index!;
    const sev = ({ error: vscode.DiagnosticSeverity.Error, information: vscode.DiagnosticSeverity.Information, warning: vscode.DiagnosticSeverity.Warning } as const)[this.cfg<"error" | "warning" | "information">("driftSeverity", "warning")];
    const byFile = new Map<string, vscode.Diagnostic[]>();
    const add = (file: string, d: vscode.Diagnostic) => { if (!byFile.has(file)) byFile.set(file, []); byFile.get(file)!.push(d); };

    for (const l of ix.links.filter(isDrift)) {
      const file = path.resolve(ix.fe!.root, l.call.loc.file);
      const line = Math.max(0, l.call.loc.line - 1);
      const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER),
        l.status === "ambiguous" ? `${l.call.method} ${l.call.url} matches several backend routes: ${l.alternatives?.join(" | ")}` : `No backend route for ${l.call.method} ${l.call.url}: ${l.note}`, sev);
      d.source = "flowtrace"; d.code = l.status === "ambiguous" ? "ambiguous-route" : "no-backend-route";
      add(file, d);
    }
    for (const w of ix.be?.warnings ?? []) {
      if (!WIRING.test(w)) continue;
      const loc = locateWarning(ix.be!, w);
      if (!loc) continue;
      const d = new vscode.Diagnostic(new vscode.Range(loc.line, 0, loc.line, Number.MAX_SAFE_INTEGER), w, vscode.DiagnosticSeverity.Warning);
      d.source = "flowtrace"; d.code = "broken-wiring";
      add(loc.file, d);
    }
    for (const [file, ds] of byFile) this.diagnostics.set(vscode.Uri.file(file), ds);
  }

  /* ---------------- CodeLens ---------------- */

  codeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const ix = this.index;
    if (!ix || !this.cfg<boolean>("codeLens", true)) return [];
    const file = doc.uri.fsPath;
    const at = (line: number) => new vscode.Range(Math.max(0, line - 1), 0, Math.max(0, line - 1), 0);
    const out: vscode.CodeLens[] = [];

    if (ix.fe) {
      const rel = path.relative(ix.fe.root, file).split(path.sep).join("/");
      // components: one lens per screen, on its class / function line
      for (const s of ix.model.screens) if (s.file === rel) {
        out.push(new vscode.CodeLens(at(s.line), { title: `$(type-hierarchy) flowtrace: show flow (${s.calls} call${s.calls > 1 ? "s" : ""}${s.problems ? `, ${s.problems} ✗` : ""})`, command: "flowtrace.showFlow", arguments: [s.name] }));
      }
      // API calls
      for (const l of ix.links) if (l.call.loc.file === rel) {
        if (l.endpoint) {
          const h = l.endpoint.handler;
          out.push(new vscode.CodeLens(at(l.call.loc.line), {
            title: `⇒ ${l.endpoint.id}${h ? ` → ${h.className}.${h.method}` : ""}`,
            command: h?.loc.line ? "flowtrace.open" : "flowtrace.showEndpoint",
            arguments: h?.loc.line ? [path.resolve(ix.be!.root, h.loc.file), h.loc.line] : [l.endpoint.id],
            tooltip: "Open the backend handler",
          }));
          out.push(new vscode.CodeLens(at(l.call.loc.line), { title: "trace", command: "flowtrace.showEndpoint", arguments: [l.endpoint.id] }));
        } else {
          out.push(new vscode.CodeLens(at(l.call.loc.line), { title: `✗ no backend route: ${l.note ?? l.status}`, command: "workbench.actions.view.problems" }));
        }
      }
    }
    if (ix.be) {
      const rel = path.relative(ix.be.root, file).split(path.sep).join("/");
      const callers = new Map<string, string[]>();
      for (const e of ix.model.endpoints) callers.set(e.id, e.calledBy);
      const byLine = new Map<number, Endpoint[]>();
      for (const e of ix.be.endpoints) if (e.handler?.loc.file === rel && e.handler.loc.line > 0) {
        if (!byLine.has(e.handler.loc.line)) byLine.set(e.handler.loc.line, []);
        byLine.get(e.handler.loc.line)!.push(e);
      }
      for (const [line, eps] of byLine) {
        for (const e of eps.slice(0, 4)) {
          const by = callers.get(e.id) ?? [];
          const who = ix.fe ? (by.length ? `called by ${by.slice(0, 3).join(", ")}${by.length > 3 ? ` +${by.length - 3}` : ""}` : "no frontend caller") : "";
          out.push(new vscode.CodeLens(at(line), { title: `$(type-hierarchy) ${e.id}${who ? ` · ${who}` : ""}`, command: "flowtrace.showEndpoint", arguments: [e.id] }));
        }
      }
    }
    return out;
  }

  /* ---------------- panel ---------------- */

  async showPanel(focus?: { kind: "screens" | "endpoints"; name: string }) {
    if (!this.index) await this.refresh();
    if (!this.index) { void vscode.window.showWarningMessage("flowtrace: open a folder with a Spring Boot, Express, Django or Next.js backend and/or a frontend."); return; }
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel("flowtrace.diagram", "flowtrace", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, {
        enableScripts: true, retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(this.ctx.extensionPath, "media"))],
      });
      this.panel.iconPath = vscode.Uri.file(path.join(this.ctx.extensionPath, "media", "icon.png"));
      this.panel.onDidDispose(() => { this.panel = undefined; });
      this.panel.webview.onDidReceiveMessage((m) => { if (m?.type === "open") void this.openAt(m.file, m.line); });
      this.renderPanel(focus);
    } else {
      this.panel.reveal(vscode.ViewColumn.Beside);
      if (focus) void this.panel.webview.postMessage({ type: "focus", ...focus });
    }
  }

  private renderPanel(focus?: { kind: "screens" | "endpoints"; name: string }) {
    const w = this.panel!.webview;
    const mermaidUri = w.asWebviewUri(vscode.Uri.file(path.join(this.ctx.extensionPath, "media", "mermaid.min.js"))).toString();
    w.html = renderDiagramHtml(this.index!.model, { vscode: { mermaidUri, cspSource: w.cspSource, nonce: randomBytes(16).toString("base64") }, focus });
    this.panel!.title = `flowtrace · ${this.index!.model.name}`;
  }

  async showFlow(name?: string) {
    if (!this.index) await this.refresh();
    const ix = this.index;
    if (!ix?.fe) { void vscode.window.showWarningMessage("flowtrace: no frontend found in this workspace."); return; }
    let target = name;
    if (!target) {
      // the component under the cursor, else ask
      const ed = vscode.window.activeTextEditor;
      if (ed) {
        const rel = path.relative(ix.fe.root, ed.document.uri.fsPath).split(path.sep).join("/");
        const line = ed.selection.active.line + 1;
        const unit = findUnits(ix.fe, `${rel}:${line}`)[0];
        const screen = unit && ix.model.screens.find((s) => s.name === (unit.owner ?? unit.name));
        target = screen?.name;
      }
      if (!target) {
        const pick = await vscode.window.showQuickPick(ix.model.screens.map((s) => ({ label: s.name, description: `${s.file}:${s.line}`, detail: `${s.calls} HTTP call(s)${s.problems ? ` · ${s.problems} with no backend route` : ""}` })), { placeHolder: "Show the flow for which screen?" });
        target = pick?.label;
      }
    }
    if (target) await this.showPanel({ kind: "screens", name: target });
  }

  async showEndpoint(id?: string) {
    if (!this.index) await this.refresh();
    const ix = this.index;
    if (!ix?.be) { void vscode.window.showWarningMessage("flowtrace: no backend found in this workspace."); return; }
    let target = id;
    if (!target) {
      const pick = await vscode.window.showQuickPick(ix.model.endpoints.map((e) => ({ label: e.id, description: e.handler, detail: e.calledBy.length ? `called by ${e.calledBy.join(", ")}` : undefined })), { placeHolder: "Trace which endpoint?", matchOnDescription: true });
      target = pick?.label;
    }
    if (target) await this.showPanel({ kind: "endpoints", name: target });
  }

  async check() {
    await this.refresh();
    const p = this.index?.model.problems.length ?? 0;
    if (p) {
      void vscode.commands.executeCommand("workbench.actions.view.problems");
      void vscode.window.showWarningMessage(`flowtrace: ${p} problem(s). See the Problems panel.`, "Open diagrams").then((a) => { if (a) void this.showPanel(); });
    } else void vscode.window.showInformationMessage(`flowtrace: ${this.summary()}`);
  }

  private async export(kind: "html" | "md") {
    if (!this.index) await this.refresh();
    const ix = this.index;
    if (!ix) return;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(ix.root, kind === "html" ? `flowtrace-${ix.model.name}.html` : "ARCHITECTURE.md")),
      filters: kind === "html" ? { HTML: ["html"] } : { Markdown: ["md"] },
    });
    if (!uri) return;
    // shareable output: no absolute paths from this machine
    const model = buildDiagramModel(ix.model.name, ix.fe, ix.be);
    await writeFile(uri.fsPath, kind === "html" ? renderDiagramHtml(model) : renderDiagramMarkdown(model));
    void vscode.window.showInformationMessage(`flowtrace: wrote ${path.basename(uri.fsPath)}`, "Open").then((a) => { if (a) void vscode.env.openExternal(uri); });
  }

  async openAt(file: string, line: number) {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const pos = new vscode.Position(Math.max(0, (line || 1) - 1), 0);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(pos, pos), preserveFocus: false });
  }
}

/** Point a wiring warning at a file (and line, for require() problems). */
function locateWarning(be: FlowGraph, w: string): { file: string; line: number } | undefined {
  const files = new Set([...(be.files ?? []), ...be.nodes.map((n) => n.loc?.file).filter(Boolean) as string[]]);
  for (const u of be.unreachable ?? []) files.add(u.where);
  const token = w.match(/(?:^|router in |\s)([\w./-]+\.(?:js|ts|mjs|cjs|py|java))\b/);
  if (!token || !files.has(token[1]) && !/\//.test(token[1])) return undefined;
  const file = path.resolve(be.root, token[1]);
  let line = 0;
  const spec = w.match(/require\('([^']+)'\)/)?.[1];
  if (spec) {
    try {
      const text = readFileSync(file, "utf8");
      const i = text.split(/\r?\n/).findIndex((l) => l.includes(`'${spec}'`) || l.includes(`"${spec}"`));
      if (i >= 0) line = i;
    } catch { /* keep line 0 */ }
  }
  return { file, line };
}

/* ---------------- sidebar tree ---------------- */

type Node = { kind: "group"; id: "screens" | "endpoints" | "problems" } | { kind: "screen"; name: string } | { kind: "endpoint"; id: string } | { kind: "problem"; i: number } | { kind: "info"; text: string };

class FlowTree implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(private ft: Flowtrace) {}
  refresh() { this.emitter.fire(undefined); }

  getChildren(n?: Node): Node[] {
    const ix = this.ft.index;
    if (!ix) return [{ kind: "info", text: "Indexing…" }];
    if (!n) {
      const groups: Node[] = [];
      if (ix.model.screens.length) groups.push({ kind: "group", id: "screens" });
      if (ix.model.endpoints.length) groups.push({ kind: "group", id: "endpoints" });
      groups.push({ kind: "group", id: "problems" });
      return groups;
    }
    if (n.kind !== "group") return [];
    if (n.id === "screens") return ix.model.screens.map((s) => ({ kind: "screen", name: s.name }));
    if (n.id === "endpoints") return ix.model.endpoints.map((e) => ({ kind: "endpoint", id: e.id }));
    return ix.model.problems.length ? ix.model.problems.map((_, i) => ({ kind: "problem", i })) : [{ kind: "info", text: "No problems" }];
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const m = this.ft.index!.model;
    if (n.kind === "info") return new vscode.TreeItem(n.text);
    if (n.kind === "group") {
      const count = n.id === "screens" ? m.screens.length : n.id === "endpoints" ? m.endpoints.length : m.problems.length;
      const t = new vscode.TreeItem(`${n.id[0].toUpperCase()}${n.id.slice(1)} (${count})`, n.id === "problems" && count ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      t.iconPath = new vscode.ThemeIcon(n.id === "screens" ? "window" : n.id === "endpoints" ? "symbol-interface" : count ? "warning" : "pass");
      return t;
    }
    if (n.kind === "screen") {
      const s = m.screens.find((x) => x.name === n.name)!;
      const t = new vscode.TreeItem(s.name);
      t.description = `${s.calls} call${s.calls > 1 ? "s" : ""}${s.problems ? ` · ${s.problems} ✗` : ""}`;
      t.tooltip = `${s.file}:${s.line}`;
      t.iconPath = new vscode.ThemeIcon(s.problems ? "warning" : "window");
      t.command = { command: "flowtrace.showFlow", title: "Show flow", arguments: [s.name] };
      return t;
    }
    if (n.kind === "endpoint") {
      const e = m.endpoints.find((x) => x.id === n.id)!;
      const t = new vscode.TreeItem(e.id);
      t.description = e.handler;
      t.tooltip = [e.handler, e.tables.length ? `tables: ${e.tables.join(", ")}` : "", e.calledBy.length ? `called by: ${e.calledBy.join(", ")}` : e.unused ? "no frontend caller" : ""].filter(Boolean).join("\n");
      t.iconPath = new vscode.ThemeIcon(e.unused ? "circle-outline" : "symbol-interface");
      t.command = { command: "flowtrace.showEndpoint", title: "Trace", arguments: [e.id] };
      return t;
    }
    const p = m.problems[n.i];
    const t = new vscode.TreeItem(p.title);
    t.description = p.kind === "drift" ? "no backend route" : "wiring";
    t.tooltip = p.detail;
    t.iconPath = new vscode.ThemeIcon("error");
    const where = p.where?.match(/^(.*):(\d+)$/);
    const ix = this.ft.index!;
    if (where && ix.fe) t.command = { command: "flowtrace.open", title: "Open", arguments: [path.resolve(ix.fe.root, where[1]), Number(where[2])] };
    return t;
  }
}

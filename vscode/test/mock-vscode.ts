/**
 * A small, faithful stand-in for the parts of the `vscode` API the extension uses.
 * It records what the extension does (diagnostics, CodeLens, webviews, opened files) so tests can assert on it.
 */
import { EventEmitter as NodeEmitter } from "node:events";

export const calls = {
  info: [] as string[], warn: [] as string[], error: [] as string[],
  opened: [] as { file: string; line: number }[],
  executed: [] as string[],
  quickPickItems: [] as string[],
};

export class EventEmitter<T> {
  private e = new NodeEmitter();
  event = (fn: (v: T) => unknown) => { this.e.on("x", fn); return { dispose: () => this.e.off("x", fn) }; };
  fire(v?: T) { this.e.emit("x", v); }
  dispose() { this.e.removeAllListeners(); }
}

export class Position { constructor(public line: number, public character: number) {} }
export class Range {
  start: Position; end: Position;
  constructor(a: number | Position, b: number | Position, c?: number, d?: number) {
    if (typeof a === "number") { this.start = new Position(a, b as number); this.end = new Position(c!, d!); }
    else { this.start = a; this.end = b as Position; }
  }
}
export enum DiagnosticSeverity { Error = 0, Warning = 1, Information = 2, Hint = 3 }
export class Diagnostic { source?: string; code?: string; constructor(public range: Range, public message: string, public severity: DiagnosticSeverity) {} }
export class CodeLens { constructor(public range: Range, public command?: { title: string; command: string; arguments?: unknown[]; tooltip?: string }) {} }
export enum TreeItemCollapsibleState { None = 0, Collapsed = 1, Expanded = 2 }
export class TreeItem { description?: string; tooltip?: string; iconPath?: unknown; command?: { command: string; arguments?: unknown[] }; constructor(public label: string, public collapsibleState = TreeItemCollapsibleState.None) {} }
export class ThemeIcon { constructor(public id: string) {} }
export enum StatusBarAlignment { Left = 1, Right = 2 }
export enum ViewColumn { Active = -1, Beside = -2, One = 1, Two = 2 }
export const Uri = {
  file: (p: string) => ({ fsPath: p, scheme: "file", toString: () => `file://${p}` }),
};

/* ---------- state the tests drive ---------- */
export const state = {
  workspace: "" as string,
  config: {} as Record<string, unknown>,
  activeEditor: undefined as undefined | { file: string; line: number },
  quickPickAnswer: undefined as undefined | string,
};
export const diagnostics = new Map<string, Diagnostic[]>();
export const codeLensProviders: { provideCodeLenses: (doc: any) => CodeLens[] }[] = [];
export const trees: any[] = [];
export const panels: MockPanel[] = [];
export const commandsRegistry = new Map<string, (...a: any[]) => unknown>();
export const statusBar = { text: "", tooltip: "", command: "", shown: false };
export const outputLines: string[] = [];
const saveEmitter = new EventEmitter<any>();
export const fireSave = (file: string) => saveEmitter.fire({ fileName: file, uri: Uri.file(file) });

export class MockPanel {
  html = "";
  title = "";
  iconPath: unknown;
  disposed = false;
  revealed = 0;
  posted: any[] = [];
  private msg = new EventEmitter<any>();
  private disp = new EventEmitter<void>();
  webview = {
    cspSource: "vscode-webview://mock",
    asWebviewUri: (u: { fsPath: string }) => ({ toString: () => `vscode-webview://mock${u.fsPath}` }),
    onDidReceiveMessage: (fn: (m: any) => unknown) => this.msg.event(fn),
    postMessage: async (m: any) => { this.posted.push(m); return true; },
    get html() { return panelHtml.get(this) ?? ""; },
    set html(v: string) { panelHtml.set(this, v); },
  };
  constructor(public viewType: string, public options: any) {}
  /** the page sending a message to the extension */
  send(m: any) { this.msg.fire(m); }
  reveal() { this.revealed++; }
  onDidDispose(fn: () => void) { return this.disp.event(fn); }
  dispose() { this.disposed = true; this.disp.fire(); }
}
const panelHtml = new WeakMap<object, string>();

export const languages = {
  createDiagnosticCollection: () => ({
    clear: () => diagnostics.clear(),
    set: (uri: { fsPath: string }, ds: Diagnostic[]) => diagnostics.set(uri.fsPath, ds),
    dispose: () => {},
  }),
  registerCodeLensProvider: (_sel: unknown, p: any) => { codeLensProviders.push(p); return { dispose: () => {} }; },
};

export const window = {
  createOutputChannel: () => ({ appendLine: (l: string) => outputLines.push(l), dispose: () => {} }),
  createStatusBarItem: () => ({
    set text(v: string) { statusBar.text = v; }, get text() { return statusBar.text; },
    set tooltip(v: string) { statusBar.tooltip = v; }, get tooltip() { return statusBar.tooltip; },
    set command(v: string) { statusBar.command = v; }, get command() { return statusBar.command; },
    show: () => { statusBar.shown = true; }, dispose: () => {},
  }),
  registerTreeDataProvider: (_id: string, p: any) => { trees.push(p); return { dispose: () => {} }; },
  createWebviewPanel: (viewType: string, _title: string, _col: unknown, options: any) => { const p = new MockPanel(viewType, options); panels.push(p); return p; },
  showTextDocument: async (doc: { file: string }, opts: { selection: Range }) => { calls.opened.push({ file: doc.file, line: opts.selection.start.line + 1 }); },
  showInformationMessage: async (m: string) => { calls.info.push(m); return undefined; },
  showWarningMessage: async (m: string) => { calls.warn.push(m); return undefined; },
  showErrorMessage: async (m: string) => { calls.error.push(m); return undefined; },
  showQuickPick: async (items: { label: string }[]) => { calls.quickPickItems = items.map((i) => i.label); return items.find((i) => i.label === state.quickPickAnswer); },
  showSaveDialog: async () => undefined,
  get activeTextEditor() {
    const a = state.activeEditor;
    return a ? { document: { uri: Uri.file(a.file) }, selection: { active: new Position(a.line - 1, 0) } } : undefined;
  },
};

export const workspace = {
  get workspaceFolders() { return state.workspace ? [{ uri: Uri.file(state.workspace), name: "ws", index: 0 }] : undefined; },
  getConfiguration: () => ({ get: (k: string, def: unknown) => (k in state.config ? state.config[k] : def) }),
  onDidSaveTextDocument: (fn: (d: any) => unknown) => saveEmitter.event(fn),
  onDidChangeConfiguration: () => ({ dispose: () => {} }),
  openTextDocument: async (uri: { fsPath: string }) => ({ file: uri.fsPath }),
};

export const commands = {
  registerCommand: (id: string, fn: (...a: any[]) => unknown) => { commandsRegistry.set(id, fn); return { dispose: () => commandsRegistry.delete(id) }; },
  executeCommand: async (id: string, ...a: any[]) => { calls.executed.push(id); return commandsRegistry.get(id)?.(...a); },
};

export const env = { openExternal: async () => true };

export function reset() {
  diagnostics.clear(); codeLensProviders.length = 0; trees.length = 0; panels.length = 0; commandsRegistry.clear();
  outputLines.length = 0; Object.assign(statusBar, { text: "", tooltip: "", command: "", shown: false });
  for (const k of Object.keys(calls) as (keyof typeof calls)[]) (calls[k] as unknown[]).length = 0;
  state.config = {}; state.activeEditor = undefined; state.quickPickAnswer = undefined;
}

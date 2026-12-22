// Activates the extension from an unpacked .vsix folder (what VS Code runs after install).
import path from "node:path";
import Module, { createRequire } from "node:module";
import * as vscode from "./mock-vscode.js";
const origLoad = (Module as any)._load;
(Module as any)._load = function (req: string, ...rest: unknown[]) { return req === "vscode" ? vscode : origLoad.call(this, req, ...rest); };
const require = createRequire(import.meta.url);
const [extDir, ws] = process.argv.slice(2);
vscode.state.workspace = path.resolve(ws);
const ext = require(path.join(extDir, "dist", "extension.js"));
const api = ext.activate({ extensionPath: extDir, subscriptions: [] });
await api.refresh();
console.log("status:", vscode.statusBar.text, "|", api.summary());
await api.showPanel();
console.log("panel html bytes:", vscode.panels[0].webview.html.length, "| mermaid uri ok:", vscode.panels[0].webview.html.includes(path.join(extDir, "media", "mermaid.min.js")));
process.exit(0);

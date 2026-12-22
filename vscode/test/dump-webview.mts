// Writes the HTML the extension puts in its webview, for the browser test.
import path from "node:path";
import Module, { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import * as vscode from "./mock-vscode.js";
const origLoad = (Module as any)._load;
(Module as any)._load = function (req: string, ...rest: unknown[]) { return req === "vscode" ? vscode : origLoad.call(this, req, ...rest); };
const require = createRequire(import.meta.url);
const [ws, out, kind, name, backendPath] = process.argv.slice(2);
vscode.state.workspace = path.resolve(ws);
if (backendPath) vscode.state.config = { backendPath };
const ext = require(path.resolve("dist/extension.js"));
const api = ext.activate({ extensionPath: path.resolve("."), subscriptions: [] });
await api.refresh();
await api.showPanel(kind ? { kind, name } : undefined);
writeFileSync(out, vscode.panels[0].webview.html.replaceAll("vscode-webview://mock", "file://"));
process.exit(0);

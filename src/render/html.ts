/**
 * `flowtrace diagram` output: one self-contained HTML page (Mermaid from a CDN) or a Markdown file
 * with ```mermaid blocks (GitHub renders those natively).
 */
import type { DiagramModel } from "./mermaid.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderDiagramHtml(m: DiagramModel): string {
  const data = JSON.stringify(m).replace(/</g, "\\u003c");
  const problems = m.problems.length;
  const chips = [
    m.backend && `<span class="chip">${esc(m.backend.framework)} · ${m.backend.endpoints} endpoints${m.backend.libraryEndpoints ? ` + ${m.backend.libraryEndpoints} from libraries` : ""} · ${m.backend.tables} tables</span>`,
    m.frontend && `<span class="chip">${esc(m.frontend.framework)} · ${m.frontend.components} screens · ${m.frontend.matched}/${m.frontend.calls} calls matched</span>`,
    `<span class="chip ${problems ? "bad" : "good"}">${problems ? `${problems} problem${problems > 1 ? "s" : ""}` : "✓ no problems"}</span>`,
  ].filter(Boolean).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>flowtrace · ${esc(m.name)}</title>
<style>
  :root { --bg:#ffffff; --panel:#f6f8fa; --line:#d0d7de; --fg:#1f2328; --dim:#59636e; --accent:#0969da; --bad:#cf222e; --badbg:#ffebe9; --good:#1a7f37; --goodbg:#dafbe1; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --panel:#151b23; --line:#30363d; --fg:#e6edf3; --dim:#9198a1; --accent:#4493f8; --bad:#f85149; --badbg:#3d1214; --good:#3fb950; --goodbg:#12301c; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; background:var(--bg); color:var(--fg); }
  header { padding:16px 24px 0; border-bottom:1px solid var(--line); }
  h1 { font-size:20px; margin:0 0 8px; } h1 .brand { color:var(--dim); font-weight:400; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; }
  .chip { background:var(--panel); border:1px solid var(--line); border-radius:999px; padding:2px 10px; font-size:12px; color:var(--dim); }
  .chip.bad { color:var(--bad); background:var(--badbg); border-color:var(--bad); } .chip.good { color:var(--good); background:var(--goodbg); border-color:var(--good); }
  nav { display:flex; gap:4px; }
  nav button { background:none; border:none; border-bottom:2px solid transparent; padding:8px 12px; font:inherit; color:var(--dim); cursor:pointer; }
  nav button.on { color:var(--fg); border-bottom-color:var(--accent); font-weight:600; }
  nav .count { background:var(--panel); border-radius:999px; padding:0 7px; margin-left:4px; font-size:12px; }
  nav .count.bad { background:var(--badbg); color:var(--bad); }
  main { padding:16px 24px 32px; }
  .tab { display:none; } .tab.on { display:block; }
  .canvas { position:relative; border:1px solid var(--line); border-radius:8px; background:var(--panel); height:calc(100vh - 250px); min-height:420px; overflow:hidden; cursor:grab; }
  .canvas.dragging { cursor:grabbing; }
  .canvas .inner { transform-origin:0 0; position:absolute; top:0; left:0; padding:16px; }
  .tools { position:absolute; top:8px; right:8px; display:flex; gap:4px; z-index:2; }
  .tools button, .btn { background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:3px 9px; font:inherit; font-size:12px; color:var(--fg); cursor:pointer; }
  .split { display:grid; grid-template-columns:300px 1fr; gap:16px; }
  .list { border:1px solid var(--line); border-radius:8px; overflow:hidden; height:calc(100vh - 220px); min-height:420px; display:flex; flex-direction:column; }
  .list input { border:none; border-bottom:1px solid var(--line); padding:10px 12px; font:inherit; background:var(--bg); color:var(--fg); outline:none; }
  .list ul { list-style:none; margin:0; padding:0; overflow:auto; flex:1; }
  .list li { padding:8px 12px; border-bottom:1px solid var(--line); cursor:pointer; }
  .list li:hover { background:var(--panel); } .list li.on { background:var(--panel); box-shadow:inset 3px 0 0 var(--accent); }
  .list li .t { font-weight:600; word-break:break-all; } .list li .s { color:var(--dim); font-size:12px; word-break:break-all; }
  .badge { font-size:11px; border-radius:999px; padding:0 6px; margin-left:6px; background:var(--badbg); color:var(--bad); font-weight:600; }
  .badge.dim { background:var(--panel); color:var(--dim); border:1px solid var(--line); }
  .detail h2 { font-size:16px; margin:0 0 4px; word-break:break-all; } .meta { color:var(--dim); font-size:12px; margin-bottom:8px; }
  .detail .canvas { height:calc(100vh - 280px); }
  .problems { display:grid; gap:10px; max-width:1100px; }
  .problem { border:1px solid var(--line); border-left:4px solid var(--bad); border-radius:6px; padding:10px 14px; background:var(--panel); }
  .problem .k { font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:var(--bad); font-weight:600; }
  .problem .t { font-weight:600; word-break:break-all; } .problem .d { color:var(--dim); } .problem code { font-size:12px; }
  .empty { color:var(--dim); padding:24px; } .legend { color:var(--dim); font-size:12px; margin:0 0 8px; }
  .legend i { display:inline-block; width:10px; height:10px; border-radius:2px; margin:0 4px 0 12px; vertical-align:-1px; border:1px solid; }
  footer { color:var(--dim); font-size:12px; padding:0 24px 24px; }
  .err { color:var(--bad); white-space:pre-wrap; font-family:ui-monospace, monospace; font-size:12px; padding:12px; }
</style>
</head>
<body>
<header>
  <h1><span class="brand">flowtrace ·</span> ${esc(m.name)}</h1>
  <div class="chips">${chips}</div>
  <nav>
    <button data-tab="map" class="on">App map</button>
    <button data-tab="screens">Screens <span class="count">${m.screens.length}</span></button>
    <button data-tab="endpoints">Endpoints <span class="count">${m.endpoints.length}</span></button>
    <button data-tab="problems">Problems <span class="count ${problems ? "bad" : ""}">${problems}</span></button>
  </nav>
</header>
<main>
  <section class="tab on" id="tab-map">
    <p class="legend">Drag to move, scroll or use the buttons to zoom.
      <i style="background:#ddf4ff;border-color:#0969da"></i>screen
      <i style="background:#dafbe1;border-color:#1a7f37"></i>endpoint
      <i style="background:#f6f8fa;border-color:#8c959f"></i>no frontend caller
      <i style="background:#fff8c5;border-color:#9a6700"></i>table (thick arrow = writes)
      <i style="background:#ffebe9;border-color:#cf222e"></i>problem</p>
    <div class="canvas" id="map"><div class="tools"><button data-z="in">+</button><button data-z="out">−</button><button data-z="fit">Fit</button><button data-copy="map">Copy Mermaid</button></div><div class="inner"></div></div>
  </section>
  <section class="tab" id="tab-screens"><div class="split">
    <div class="list"><input placeholder="Filter screens…" data-filter="screens"><ul id="screens-list"></ul></div>
    <div class="detail" id="screens-detail"><div class="empty">Pick a screen to see its round trip.</div></div>
  </div></section>
  <section class="tab" id="tab-endpoints"><div class="split">
    <div class="list"><input placeholder="Filter endpoints…" data-filter="endpoints"><ul id="endpoints-list"></ul></div>
    <div class="detail" id="endpoints-detail"><div class="empty">Pick an endpoint to see what it runs and touches.</div></div>
  </div></section>
  <section class="tab" id="tab-problems"><div class="problems" id="problems"></div></section>
</main>
<footer>Generated by <a href="https://github.com/tanmay0922/flowtrace">flowtrace</a> from static analysis of the source on ${esc(m.generatedAt.slice(0, 16).replace("T", " "))} UTC.</footer>

<script id="data" type="application/json">${data}</script>
<script type="module">
import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
const M = JSON.parse(document.getElementById("data").textContent);
const dark = matchMedia("(prefers-color-scheme: dark)").matches;
mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "default", securityLevel: "strict", maxTextSize: 2000000, maxEdges: 20000,
  flowchart: { htmlLabels: true, curve: "basis", nodeSpacing: 18, rankSpacing: 70, useMaxWidth: false }, sequence: { useMaxWidth: false, wrap: true, width: 180 } });
const $ = (s, r = document) => r.querySelector(s);
const h = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let n = 0;
const sources = {};

async function draw(canvas, src, key) {
  sources[key] = src;
  const inner = $(".inner", canvas);
  try {
    const { svg } = await mermaid.render("m" + (n++), src);
    inner.innerHTML = svg;
    canvas.dataset.ready = "1";
    fit(canvas);
  } catch (e) {
    inner.innerHTML = '<div class="err">Could not draw this diagram: ' + h(e.message || e) + "</div>";
    canvas.dataset.error = String(e.message || e);
  }
}

// pan + zoom
const state = new WeakMap();
function apply(c) { const s = state.get(c); $(".inner", c).style.transform = "translate(" + s.x + "px," + s.y + "px) scale(" + s.k + ")"; }
function fit(c) {
  const svg = $(".inner svg", c); if (!svg) return;
  svg.style.maxWidth = "none";
  const b = svg.getBoundingClientRect(), W = c.clientWidth, H = c.clientHeight;
  const cur = state.get(c)?.k ?? 1;
  const w = b.width / cur + 32, hh = b.height / cur + 32;
  // Fit the whole diagram when it's readable that way; big maps fit to width at ≥55% and you drag to see the rest.
  const k = Math.min(1, W / w, Math.max(H / hh, 0.55));
  state.set(c, { k, x: Math.max(0, (W - w * k) / 2), y: 8 });
  apply(c);
}
function zoom(c, f, cx, cy) {
  const s = state.get(c) || { k: 1, x: 0, y: 0 };
  const k = Math.min(4, Math.max(0.1, s.k * f));
  cx ??= c.clientWidth / 2; cy ??= c.clientHeight / 2;
  s.x = cx - (cx - s.x) * (k / s.k); s.y = cy - (cy - s.y) * (k / s.k); s.k = k;
  state.set(c, s); apply(c);
}
function wire(c) {
  if (c.dataset.wired) return; c.dataset.wired = "1";
  state.set(c, { k: 1, x: 0, y: 0 });
  c.addEventListener("wheel", (e) => { e.preventDefault(); const r = c.getBoundingClientRect(); zoom(c, e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top); }, { passive: false });
  let d = null;
  c.addEventListener("pointerdown", (e) => { if (e.target.closest(".tools")) return; d = { x: e.clientX, y: e.clientY }; c.classList.add("dragging"); c.setPointerCapture(e.pointerId); });
  c.addEventListener("pointermove", (e) => { if (!d) return; const s = state.get(c); s.x += e.clientX - d.x; s.y += e.clientY - d.y; d = { x: e.clientX, y: e.clientY }; apply(c); });
  c.addEventListener("pointerup", () => { d = null; c.classList.remove("dragging"); });
  c.addEventListener("click", async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.z === "in") zoom(c, 1.25); if (b.dataset.z === "out") zoom(c, 0.8); if (b.dataset.z === "fit") fit(c);
    if (b.dataset.copy) { await navigator.clipboard.writeText(sources[b.dataset.copy] || ""); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy Mermaid"), 1200); }
  });
}
function canvasHtml(key) { return '<div class="canvas"><div class="tools"><button data-z="in">+</button><button data-z="out">−</button><button data-z="fit">Fit</button><button data-copy="' + key + '">Copy Mermaid</button></div><div class="inner"></div></div>'; }

// tabs
const drawn = {};
for (const b of document.querySelectorAll("nav button")) b.onclick = () => show(b.dataset.tab);
function show(tab) {
  for (const b of document.querySelectorAll("nav button")) b.classList.toggle("on", b.dataset.tab === tab);
  for (const s of document.querySelectorAll(".tab")) s.classList.toggle("on", s.id === "tab-" + tab);
  if (tab === "screens" && !drawn.screens && M.screens.length) { drawn.screens = 1; pick("screens", 0); }
  if (tab === "endpoints" && !drawn.endpoints && M.endpoints.length) {
    drawn.endpoints = 1;
    const first = M.endpoints.findIndex((e) => e.calledBy.length);
    pick("endpoints", first >= 0 ? first : 0);
  }
  location.hash = tab;
}

// lists
function listItems(kind) {
  if (kind === "screens") return M.screens.map((s, i) => ({ i, t: s.name, s: s.file + ":" + s.line + " · " + s.calls + " call" + (s.calls > 1 ? "s" : ""), bad: s.problems }));
  return M.endpoints.map((e, i) => ({ i, t: e.id, s: e.handler, bad: 0, dim: e.unused ? "no caller" : e.source === "library" ? "library" : "" }));
}
function renderList(kind, q = "") {
  const ul = $("#" + kind + "-list");
  const items = listItems(kind).filter((x) => (x.t + " " + x.s).toLowerCase().includes(q.toLowerCase()));
  ul.innerHTML = items.map((x) => '<li data-i="' + x.i + '"><div class="t">' + h(x.t) + (x.bad ? '<span class="badge">' + x.bad + " ✗</span>" : "") + (x.dim ? '<span class="badge dim">' + h(x.dim) + "</span>" : "") + '</div><div class="s">' + h(x.s) + "</div></li>").join("") || '<li class="s">No matches</li>';
  for (const li of ul.querySelectorAll("li[data-i]")) li.onclick = () => pick(kind, +li.dataset.i);
}
async function pick(kind, i) {
  for (const li of document.querySelectorAll("#" + kind + "-list li")) li.classList.toggle("on", +li.dataset.i === i);
  const d = $("#" + kind + "-detail");
  if (kind === "screens") {
    const s = M.screens[i];
    d.innerHTML = "<h2>" + h(s.name) + '</h2><div class="meta">' + h(s.file) + ":" + s.line + " · " + s.calls + " HTTP call" + (s.calls > 1 ? "s" : "") + (s.problems ? ' · <b style="color:var(--bad)">' + s.problems + " with no backend route</b>" : "") + "</div>" + canvasHtml("screen");
    const c = $(".canvas", d); wire(c); await draw(c, s.mermaid, "screen");
  } else {
    const e = M.endpoints[i];
    const meta = [e.file ? h(e.file) + ":" + e.line : "", e.tables.length ? "tables: " + h(e.tables.join(", ")) : "", e.calledBy.length ? "called by: " + h(e.calledBy.join(", ")) : (e.unused ? "no frontend caller" : "")].filter(Boolean).join(" · ");
    d.innerHTML = "<h2>" + h(e.id) + '</h2><div class="meta">' + h(e.handler) + (meta ? " · " + meta : "") + "</div>" + canvasHtml("endpoint");
    const c = $(".canvas", d); wire(c); await draw(c, e.mermaid, "endpoint");
  }
}
for (const inp of document.querySelectorAll("[data-filter]")) inp.oninput = () => renderList(inp.dataset.filter, inp.value);
renderList("screens"); renderList("endpoints");

// problems
$("#problems").innerHTML = M.problems.length ? M.problems.map((p) => '<div class="problem"><div class="k">' + (p.kind === "drift" ? "frontend call with no backend route" : "broken wiring") + '</div><div class="t">' + h(p.title) + '</div><div class="d">' + h(p.detail) + "</div>" + (p.where ? "<code>" + h(p.where) + "</code>" : "") + "</div>").join("") : '<div class="empty">✓ No problems: every frontend call reaches a backend route, and all routes are wired up.</div>';

// map
const map = $("#map"); wire(map);
await draw(map, M.map, "map");
const start = location.hash.slice(1);
if (["screens", "endpoints", "problems"].includes(start)) show(start);
document.body.dataset.ready = "1";
</script>
</body>
</html>
`;
}

export function renderDiagramMarkdown(m: DiagramModel): string {
  const out: string[] = [`# flowtrace · ${m.name}`, ""];
  const stats = [
    m.backend && `**Backend:** ${m.backend.framework}, ${m.backend.endpoints} endpoints, ${m.backend.tables} tables`,
    m.frontend && `**Frontend:** ${m.frontend.framework}, ${m.frontend.components} screens, ${m.frontend.matched}/${m.frontend.calls} calls matched`,
    `**Problems:** ${m.problems.length || "none"}`,
  ].filter(Boolean);
  out.push(stats.join("  \n"), "", "## App map", "", "```mermaid", m.map, "```", "");
  if (m.problems.length) {
    out.push("## Problems", "");
    for (const p of m.problems) out.push(`- **${p.kind === "drift" ? "No backend route" : "Broken wiring"}:** \`${p.title}\`${p.where ? ` (\`${p.where}\`)` : ""}. ${p.detail}`);
    out.push("");
  }
  if (m.screens.length) {
    out.push("## Screens", "");
    for (const s of m.screens) out.push(`### ${s.name}`, "", `\`${s.file}:${s.line}\` · ${s.calls} HTTP call${s.calls > 1 ? "s" : ""}`, "", "```mermaid", s.mermaid, "```", "");
  }
  out.push("## Endpoints", "");
  for (const e of m.endpoints) {
    out.push(`<details><summary><code>${e.id}</code> → ${e.handler}${e.tables.length ? ` · ${e.tables.join(", ")}` : ""}</summary>`, "", "```mermaid", e.mermaid, "```", "", "</details>", "");
  }
  out.push(`_Generated by [flowtrace](https://github.com/tanmay0922/flowtrace) on ${m.generatedAt.slice(0, 10)}._`, "");
  return out.join("\n");
}

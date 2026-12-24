import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const json = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));

test("server.json agrees with package.json and fits the MCP Registry limits", () => {
  const [pkg, srv] = [json("package.json"), json("server.json")];
  assert.equal(srv.name, pkg.mcpName);
  assert.equal(srv.version, pkg.version);
  assert.equal(srv.packages[0].identifier, pkg.name);
  assert.equal(srv.packages[0].version, pkg.version);
  assert.ok(srv.description.length <= 100, `description is ${srv.description.length} chars, max 100`);
  assert.ok(pkg.bin[pkg.name], "npx <package> needs a bin with the package's own name");
});

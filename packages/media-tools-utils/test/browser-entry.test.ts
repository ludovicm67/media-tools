import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Module specifiers imported or re-exported by an ES module (static and dynamic imports). */
const importedModules = (code: string): string[] => {
  const source = stripComments(code);
  return [
    ...source.matchAll(/(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']/g),
    ...source.matchAll(/(?:^|[\s;])import\s*["']([^"']+)["']/g),
    ...source.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g),
  ].map((match) => match[1]);
};

describe("browser entry point", () => {
  it("is the main entry of the package, without an exports map", async () => {
    const pkg = JSON.parse(await read("../package.json")) as Record<string, unknown>;
    assert.equal(pkg.main, "dist/index.js");
    assert.equal(pkg.exports, undefined, "an exports map would break deep imports");
  });

  it("does not import Node.js modules nor the CLI helper", async () => {
    const source = stripComments(await read("../dist/index.js"));
    const modules = importedModules(source);
    assert.deepEqual(modules, ["buffer"]);
    assert.doesNotMatch(source, /node:/);
    assert.doesNotMatch(source, /cli/);
  });

  it("only exposes the browser-safe API", async () => {
    const entry = await import("../dist/index.js");
    assert.deepEqual(Object.keys(entry).sort(), [
      "Buffer",
      "blobToArrayBuffer",
      "blobToBuffer",
      "utils",
    ]);
  });

  it("the CLI helper is a separate module", async () => {
    const modules = importedModules(await read("../dist/cli.js"));
    assert.ok(modules.includes("commander"));
    assert.ok(modules.every((name) => name === "commander" || name.startsWith("node:")));
  });
});

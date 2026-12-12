import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

describe("package", () => {
  it("exposes typings that do not depend on @types/node", async () => {
    const typings = await read("../dist/index.d.ts");
    assert.match(typings, /import \{ Buffer, utils \} from "@ludovicm67\/media-tools-utils";/);
    assert.doesNotMatch(
      typings,
      /reference types="node"|NodeJS\.|from "(node:)?(buffer|fs|stream)"/,
    );
  });

  it("does not link to files that are not published", async () => {
    const readme = await read("../README.md");
    const pkg = JSON.parse(await read("../package.json"));
    assert.deepEqual(pkg.files, ["dist", "CHANGELOG.md"]);
    for (const [, target] of readme.matchAll(/\]\(([^)]+)\)/g)) {
      assert.match(target, /^(https?:|#)/, `relative link to ${target}`);
    }
  });

  it("documents the CLI with the published bin path", async () => {
    const cliReadme = await read("../cli/README.md");
    const pkg = JSON.parse(await read("../package.json"));
    assert.equal(pkg.bin, "dist/cli/index.js");
    assert.doesNotMatch(cliReadme, /node index\.js/);
  });
});

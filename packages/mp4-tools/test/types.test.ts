/**
 * The emitted type declarations must not need `@types/node` (bug 8):
 * type-check a small consumer with only the ES and DOM libs.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const packageDir = join(import.meta.dirname, "..");

describe("type declarations", () => {
  it("can be used without @types/node", { timeout: 60_000 }, (t) => {
    const tsc = join(packageDir, "node_modules/.bin/tsc");
    const dir = mkdtempSync(join(tmpdir(), "mp4-tools-types-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const entry = pathToFileURL(join(packageDir, "dist/index.js")).pathname;
    writeFileSync(
      join(dir, "consumer.ts"),
      `import { Buffer, createFixer, fix, parse, parseMdatBox, readBoxHeader, type MP4Fixer } from ${JSON.stringify(entry)};
const input: Uint8Array = new Uint8Array(8);
const output: Buffer = fix(input, input);
const fixer: MP4Fixer = createFixer();
const pushed: Buffer = fixer.push(input);
parse(output);
readBoxHeader(pushed, 0);
parseMdatBox(input, 0);
`,
    );
    const result = spawnSync(
      tsc,
      [
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "false",
        "--types",
        "",
        "--lib",
        "es2022,dom",
        "--target",
        "es2022",
        "--module",
        "nodenext",
        "--moduleResolution",
        "nodenext",
        join(dir, "consumer.ts"),
      ],
      { cwd: dir, encoding: "utf8", shell: process.platform === "win32" },
    );
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  });
});

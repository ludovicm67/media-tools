import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decode } from "../dist/index.js";
import { loadRecording } from "./helpers/webm.ts";

const cli = fileURLToPath(new URL("../dist/cli/index.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "webm-tools-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

const { chunks } = loadRecording("chromium-audio");
const paths = chunks.slice(0, 3).map((chunk, i) => {
  const path = join(dir, `chunk-${i}.webm`);
  writeFileSync(path, chunk);
  return path;
});

describe("CLI", () => {
  test("fix writes the fixed chunk", () => {
    const out = join(dir, "fixed.webm");
    const result = run("fix", paths[0], paths[1], "-o", out);
    assert.equal(result.status, 0, result.stderr);
    const fixed = readFileSync(out);
    assert.ok(decode(fixed).decoded.some(([, tag]) => tag.name === "Tracks"));
  });

  test("merge concatenates the chunks", () => {
    const out = join(dir, "merged.webm");
    const result = run("merge", ...paths, "-o", out);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(out), Buffer.concat(chunks.slice(0, 3)));
    assert.equal(result.stdout, "", "nothing is decoded nor displayed without --debug");
  });

  test("display prints the elements", () => {
    const result = run("display", paths[0]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /start: Segment/);
    assert.match(result.stdout, /tag: MuxingApp/);
  });

  test("errors are reported on stderr with a non-zero exit code", () => {
    const missing = run("display", join(dir, "missing.webm"));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Error: ENOENT/);

    const noHeader = run("fix", paths[1], paths[2], "-o", join(dir, "out.webm"));
    assert.equal(noHeader.status, 1);
    assert.match(
      noHeader.stderr,
      /^Error: The previous chunk doesn't contain a complete WebM header/,
    );
  });
});

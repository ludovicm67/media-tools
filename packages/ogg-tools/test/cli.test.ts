import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fix } from "../dist/index.js";
import { firefoxChunks, fixturesDir } from "./helpers/ogg.ts";

const cli = fileURLToPath(new URL("../dist/cli/index.js", import.meta.url));
const run = async (...args: string[]) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, stdout, stderr };
  }
};
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe("cli", { timeout: 30_000 }, () => {
  let dir = "";
  const chunk = (index: number) => join(fixturesDir, `firefox-chunk-0${index}.ogg`);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "ogg-tools-cli-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("shows the help", async () => {
    const { code, stdout } = await run("--help");
    assert.equal(code, 0);
    assert.match(stdout, /fix \[options\] <previous chunk> <broken chunk>/);
    assert.match(stdout, /merge \[options\]/);
  });

  it("fixes a chunk", async () => {
    const out = join(dir, "fixed.ogg");
    const { code, stderr } = await run("fix", chunk(0), chunk(1), "-o", out);
    assert.equal(code, 0, stderr);
    const [first, second] = firefoxChunks();
    assert.ok((await readFile(out)).equals(fix(first, second)));
  });

  it("merges consecutive chunks", async () => {
    const out = join(dir, "merged.ogg");
    const { code, stderr } = await run("merge", chunk(0), chunk(1), chunk(2), "-o", out);
    assert.equal(code, 0, stderr);
    assert.ok((await readFile(out)).equals(Buffer.concat(firefoxChunks().slice(0, 3))));
  });

  it("refuses to merge separate recordings", async () => {
    const out = join(dir, "separate.ogg");
    const { code, stderr } = await run(
      "merge",
      chunk(0),
      join(fixturesDir, "ffmpeg-sine.ogg"),
      "-o",
      out,
    );
    assert.equal(code, 1);
    assert.equal(
      stderr.trim(),
      "Error: Chunk 2 starts another logical stream: merging separate recordings is not supported",
    );
    assert.equal(await exists(out), false);
  });

  it("reports errors on stderr with a non-zero exit code", async () => {
    const out = join(dir, "error.ogg");
    const missing = join(dir, "missing.ogg");
    const notFound = await run("fix", missing, chunk(1), "-o", out);
    assert.equal(notFound.code, 1);
    assert.match(notFound.stderr, /^Error: ENOENT/);
    assert.doesNotMatch(notFound.stderr, /\n\s+at /, "no stack trace");

    const garbage = join(dir, "garbage.ogg");
    await writeFile(garbage, "not an ogg file");
    const invalid = await run("fix", garbage, chunk(1), "-o", out);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.stderr.trim(), "Error: Missing metadata pages");
    assert.equal(await exists(out), false);
  });
});

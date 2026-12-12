import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { fix, parse } from "../dist/index.js";
import {
  fragment,
  fragmentsOf,
  ftyp,
  loadWebKitChunks,
  moov,
  splitAt,
  splitRestBox,
} from "./helpers.ts";

const cli = join(import.meta.dirname, "../dist/cli/index.js");
const dir = mkdtempSync(join(tmpdir(), "mp4-tools-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

let counter = 0;
const write = (data: Uint8Array): string => {
  const path = join(dir, `file-${counter++}.mp4`);
  writeFileSync(path, data);
  return path;
};

const chunks = loadWebKitChunks();
const file = Buffer.concat(chunks);
const { ftyp: fileFtyp, moov: fileMoov } = parse(file);
assert.ok(fileFtyp && fileMoov, "the WebKit fixture has ftyp and moov boxes");
const header = Buffer.concat([fileFtyp, fileMoov]);
const expectedFragments = fragmentsOf(file).fragments;

describe("CLI", () => {
  it("fix writes the fixed chunk", () => {
    const out = join(dir, "fixed.mp4");
    const result = run("fix", write(chunks[0]), write(chunks[1]), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(out).equals(Buffer.concat([header, chunks[1]])));
  });

  it("fix reports errors on stderr with a non-zero exit code", () => {
    const missing = run(
      "fix",
      join(dir, "missing.mp4"),
      write(chunks[1]),
      "-o",
      join(dir, "x.mp4"),
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Error: .*missing\.mp4/m);
    assert.doesNotMatch(missing.stderr, /at .*\.js:\d+/);

    const noHeader = run("fix", write(chunks[1]), write(chunks[2]), "-o", join(dir, "x.mp4"));
    assert.equal(noHeader.status, 1);
    assert.match(noHeader.stderr, /^Error: Missing required boxes$/m);
  });

  it("merge concatenates consecutive raw chunks", () => {
    const out = join(dir, "merged-raw.mp4");
    const result = run("merge", ...chunks.map(write), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(out).equals(file));
  });

  it("merge supports raw chunks cut anywhere", () => {
    const pieces = splitAt(file, [700, 701, 3000, 5555, 9000]);
    const out = join(dir, "merged-cut.mp4");
    const result = run("merge", ...pieces.map(write), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(out).equals(file));
  });

  it("merge supports fixed chunks (the first raw chunk followed by fix outputs)", () => {
    const pieces = splitAt(file, [1000, 3000, 3200, 7000, 10000]);
    const files = [pieces[0]];
    let prev = pieces[0];
    for (const piece of pieces.slice(1)) {
      prev = fix(prev, piece);
      files.push(prev);
    }
    // Sanity check: some outputs carry an incomplete fragment in a rest box
    assert.ok(files.some((f, i) => i > 0 && splitRestBox(f).rest !== null));

    const out = join(dir, "merged-fixed.mp4");
    const result = run("merge", ...files.map(write), "-o", out);
    assert.equal(result.status, 0, result.stderr);
    const merged = readFileSync(out);
    assert.ok(merged.equals(file));
    assert.deepEqual(fragmentsOf(merged).fragments, expectedFragments);
  });

  it("merge drops a trailing incomplete fragment with a warning", () => {
    const out = join(dir, "merged-truncated.mp4");
    const result = run(
      "merge",
      write(chunks[0]),
      write(file.subarray(chunks[0].length, -10)),
      "-o",
      out,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Warning: dropping \d+ bytes/);
    assert.ok(readFileSync(out).equals(Buffer.concat(chunks.slice(0, -1))));
  });

  it("merge rejects files from different recordings", () => {
    const { moof, mdat } = fragment(1, Buffer.from("other"));
    const other = Buffer.concat([ftyp(), moov("other"), moof, mdat]);
    const result = run("merge", write(chunks[0]), write(other), "-o", join(dir, "x.mp4"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Error: .*does not belong to the same recording/m);
  });
});

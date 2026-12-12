/**
 * Local-only check: the fixed outputs must be readable by ffprobe without any error.
 * Skipped when ffprobe is not installed (e.g. in CI).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createFixer, fix, parse } from "../dist/index.js";
import { loadFfmpegFile, loadWebKitChunks, splitAt } from "./helpers.ts";

const hasFfprobe = spawnSync("ffprobe", ["-version"]).status === 0;

const probe = (dir: string, name: string, data: Uint8Array) => {
  const path = join(dir, name);
  writeFileSync(path, data);
  const result = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
    { encoding: "utf8" },
  );
  return { status: result.status, stderr: result.stderr, duration: Number(result.stdout.trim()) };
};

describe("ffprobe", { skip: !hasFfprobe && "ffprobe is not installed" }, () => {
  it("reads every output of a chain without errors", { timeout: 120_000 }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "mp4-tools-ffprobe-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const webkit = Buffer.concat(loadWebKitChunks());
    const inputs = [
      { name: "webkit", file: webkit, cuts: [800, 2500, 2600, 6000, 9500] },
      { name: "ffmpeg", file: loadFfmpegFile(), cuts: [900, 3100, 7000, 12000] },
    ];
    for (const { name, file, cuts } of inputs) {
      const pieces = splitAt(file, cuts);
      const fixer = createFixer();
      fixer.push(pieces[0]);
      let prev = pieces[0];
      for (const [i, piece] of pieces.slice(1).entries()) {
        prev = fix(prev, piece);
        // Outputs with a trailing rest box, and outputs of createFixer()
        for (const [kind, output] of [
          ["fix", prev],
          ["fixer", fixer.push(piece)],
        ] as const) {
          if (output.length === 0) continue;
          const result = probe(dir, `${name}-${kind}-${i}.mp4`, output);
          assert.equal(result.status, 0, `${name} ${kind} ${i}: ${result.stderr}`);
          assert.equal(result.stderr, "", `${name} ${kind} ${i}`);
          if (parse(output).chunks.some((chunk) => chunk.type === "moof")) {
            assert.ok(result.duration > 0, `${name} ${kind} ${i}`);
          }
        }
      }
    }
  });
});

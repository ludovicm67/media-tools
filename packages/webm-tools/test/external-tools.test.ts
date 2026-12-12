/**
 * Validate fixed chunks with ffprobe and mkvinfo, when they are installed (they are not in CI).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { chainFix, completeBlocks, loadRecording } from "./helpers/webm.ts";

const isInstalled = (command: string, ...args: string[]): boolean =>
  spawnSync(command, args, { stdio: "ignore" }).status === 0;

const hasFfprobe = isInstalled("ffprobe", "-version");
const hasMkvinfo = isInstalled("mkvinfo", "--version");

const dir = mkdtempSync(join(tmpdir(), "webm-tools-external-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Messages about the trailing incomplete element, which is expected. */
const TRUNCATION_MESSAGE = /File ended prematurely|Read error|Truncat/i;

const outputs = ["chromium-audio", "chromium-av", "firefox-audio"].flatMap((name) => {
  const { chunks } = loadRecording(name);
  return chainFix(chunks)
    .slice(1)
    .map((output, i) => {
      const path = join(dir, `${name}-${i + 1}.webm`);
      writeFileSync(path, output);
      return { path, output };
    });
});

describe("fixed chunks with external tools", () => {
  test(
    "ffprobe reads every frame with increasing timestamps",
    { skip: !hasFfprobe && "ffprobe is not installed" },
    () => {
      for (const { path, output } of outputs) {
        const result = spawnSync(
          "ffprobe",
          ["-v", "error", "-show_entries", "packet=stream_index,pts", "-of", "csv=p=0", path],
          { encoding: "utf8" },
        );
        assert.equal(result.status, 0, result.stderr);
        const errors = result.stderr
          .split("\n")
          .filter((line) => line && !TRUNCATION_MESSAGE.test(line));
        assert.deepEqual(errors, [], path);
        const packets = result.stdout
          .trim()
          .split("\n")
          .map((line) => line.split(",").map(Number));
        assert.equal(packets.length, completeBlocks(output).length, path);
        const lastPts = new Map<number, number>();
        for (const [stream, pts] of packets) {
          assert.ok(
            pts > (lastPts.get(stream) ?? -Infinity),
            `${path}: pts of stream ${stream} are increasing`,
          );
          lastPts.set(stream, pts);
        }
      }
    },
  );

  test("mkvinfo reads the files", { skip: !hasMkvinfo && "mkvinfo is not installed" }, () => {
    for (const { path, output } of outputs) {
      const result = spawnSync("mkvinfo", ["-v", path], { encoding: "utf8" });
      const blocks = result.stdout
        .split("\n")
        .filter((line) => line.includes("Simple block")).length;
      assert.equal(blocks, completeBlocks(output).length, path);
      assert.doesNotMatch(result.stdout, /Error:/, path);
    }
  });
});

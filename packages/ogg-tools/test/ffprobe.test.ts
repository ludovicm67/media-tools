/**
 * Local-only check: fixed outputs are accepted by ffprobe/ffmpeg without any
 * error and report the right duration. Skipped when ffprobe is not installed
 * (e.g. in CI).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainFix } from "./helpers/chain.ts";
import {
  firefoxChunks,
  loadFixture,
  opusSamples,
  readOpus,
  repaginate,
  splitAt,
} from "./helpers/ogg.ts";

const available = (command: string) => spawnSync(command, ["-version"]).status === 0;
const hasFfprobe = available("ffprobe");
const hasFfmpeg = available("ffmpeg");

describe(
  "ffprobe",
  { skip: hasFfprobe ? false : "ffprobe is not installed", timeout: 120_000 },
  () => {
    let dir = "";
    before(() => {
      dir = mkdtempSync(join(tmpdir(), "ogg-tools-ffprobe-"));
    });
    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const check = (output: Buffer, label: string) => {
      const audio = readOpus(output).audioPackets;
      if (audio.length === 0) {
        return; // Nothing to play: ffprobe rightly complains.
      }
      const file = join(dir, "output.ogg");
      writeFileSync(file, output);
      const probe = spawnSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "format=duration:format=start_time", "-of", "json", file],
        { encoding: "utf8" },
      );
      assert.equal(probe.status, 0, `${label}: ${probe.stderr}`);
      assert.equal(probe.stderr, "", label);
      const { format } = JSON.parse(probe.stdout);
      assert.equal(Number(format.start_time), 0, `${label}: start time`);
      const decoded = audio.reduce((total, packet) => total + opusSamples(packet.data), 0) / 48000;
      const duration = Number(format.duration);
      assert.ok(
        duration <= decoded + 0.001 && duration >= decoded - 0.05,
        `${label}: duration ${duration} for ${decoded} s of audio`,
      );
      if (hasFfmpeg) {
        const stderr = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        assert.equal(stderr, "", label);
      }
    };

    it("accepts the outputs of fix on the Firefox chunks", () => {
      chainFix(firefoxChunks())
        .slice(1)
        .forEach((output, i) => check(output, `output ${i + 1}`));
    });

    it("accepts the outputs of fix on recordings split at various offsets", () => {
      const recordings = [
        loadFixture("ffmpeg-sine.ogg"),
        repaginate(loadFixture("ffmpeg-sine.ogg"), 3),
        repaginate(Buffer.concat(firefoxChunks()), 5),
      ];
      for (const [index, data] of recordings.entries()) {
        for (const size of [1500, 4000]) {
          const cuts = Array.from(
            { length: Math.ceil(data.length / size) },
            (_, i) => i * size + 17,
          );
          chainFix(splitAt(data, cuts))
            .slice(1)
            .forEach((output, i) =>
              check(output, `recording ${index}, size ${size}, output ${i + 1}`),
            );
        }
      }
    });
  },
);

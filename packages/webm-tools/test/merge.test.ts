/**
 * Tests of `merge`, with the real MediaRecorder recordings and synthetic files.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Buffer, WebMDecodeError, decode, fix, fixDuration, merge } from "../dist/index.js";
import {
  ID,
  el,
  prng,
  segmentInfoAndTracks,
  ebmlHeader,
  concat,
  webmFile,
} from "./helpers/ebml.ts";
import {
  chainFix,
  completeBlocks,
  loadFixture,
  loadRecording,
  splitAt,
  type BlockInfo,
} from "./helpers/webm.ts";
import { checkCues, checkOwnDuration, durationOf, structure } from "./helpers/duration.ts";

const RECORDINGS = ["chromium-audio", "chromium-av", "firefox-audio"];

/**
 * Maximum error on the time between two frames of a track, in ms, when the chunk boundaries are
 * random (see fix-properties.test.ts: when the position of an output has to be estimated, it is
 * exact for Opus audio, and approximate for video frames with irregular durations).
 */
const TOLERANCE_MS: Record<string, number> = {
  "chromium-audio": 1,
  "chromium-av": 100,
  "firefox-audio": 1,
  "ffmpeg-multicluster": 0,
};

const files: Record<string, Uint8Array> = {
  ...Object.fromEntries(RECORDINGS.map((name) => [name, loadRecording(name).file])),
  "ffmpeg-multicluster": loadFixture("ffmpeg-multicluster.webm"),
};

/** Random cut offsets after the header (`fix` needs the whole header in the first chunk). */
const randomCuts = (random: () => number, bytes: Uint8Array): number[] => {
  const headerEnd = decode(bytes).headerBuffer.length;
  const count = 1 + Math.floor(random() * 15);
  const cuts = Array.from(
    { length: count },
    () => headerEnd + 1 + Math.floor(random() * (bytes.length - headerEnd - 1)),
  );
  return [...new Set(cuts)].sort((a, b) => a - b);
};

/** Absolute timestamps, rebased so that the first block is at 0. */
const rebased = (blocks: BlockInfo[]): number[] => {
  const start = Math.min(...blocks.map((block) => block.abs));
  return blocks.map((block) => block.abs - start);
};

/**
 * Check that a merged file contains every frame of the original exactly once, in order, with the
 * same timestamps (exactly, or with an error on the time between two frames of a track of at most
 * `tolerance` ms), and that it is a valid standalone file.
 */
const assertReconstructs = (merged: Uint8Array, original: Uint8Array, tolerance = 0): void => {
  const { decoded, truncated } = decode(merged);
  assert.equal(truncated, false, "the merged file is complete");
  assert.equal(decoded.filter(([kind, tag]) => kind === "start" && tag.name === "EBML").length, 1);
  assert.equal(
    decoded.filter(([kind, tag]) => kind === "start" && tag.name === "Tracks").length,
    1,
  );

  const expected = completeBlocks(original);
  const actual = completeBlocks(merged);
  assert.deepEqual(
    actual.map((block) => block.key),
    expected.map((block) => block.key),
    "every frame exactly once, in order",
  );

  // The Duration of the whole merged file (not the one of the first output, whose header is kept),
  // fresh Cues (no Cues copied from an output), and known sizes
  const duration = checkOwnDuration(merged, "merged file");
  checkCues(merged, true);
  assert.equal(structure(merged).segment.unknownSize, undefined, "the Segment has a known size");

  const expectedTimes = rebased(expected);
  const actualTimes = rebased(actual);
  if (tolerance === 0) {
    assert.deepEqual(actualTimes, expectedTimes, "same timestamps");
    const offset = (blocks: typeof actual): number => Math.min(...blocks.map((b) => b.abs));
    assert.equal(
      (duration as number) - offset(actual),
      (durationOf(fixDuration(original)) as number) - offset(expected),
      "same Duration as the original recording",
    );
    return;
  }
  const last = new Map<number, number>();
  for (const [i, block] of actual.entries()) {
    const previous = last.get(block.track);
    if (previous !== undefined) {
      assert.ok(actualTimes[i] > actualTimes[previous], `track ${block.track} is increasing`);
      const error = Math.abs(
        actualTimes[i] - actualTimes[previous] - (expectedTimes[i] - expectedTimes[previous]),
      );
      assert.ok(error <= tolerance, `frame duration error ${error}ms > ${tolerance}ms`);
    }
    last.set(block.track, i);
  }
};

describe("merge: raw chunks", () => {
  for (const name of RECORDINGS) {
    test(`${name}: merging the MediaRecorder chunks gives their concatenation`, () => {
      const { file, chunks } = loadRecording(name);
      const merged = merge(chunks);
      assert.ok(Buffer.isBuffer(merged));
      assert.ok(merged.equals(file));
    });
  }

  test("raw chunks cut anywhere (even inside the header), with empty chunks", () => {
    const random = prng(1);
    for (const [name, file] of Object.entries(files)) {
      for (let run = 0; run < 10; run++) {
        const cuts = [...new Set([3, ...randomCuts(random, file)])].sort((a, b) => a - b);
        const chunks = splitAt(file, cuts);
        chunks.splice(1, 0, new Uint8Array());
        assert.ok(merge(chunks).equals(file), `${name}, run ${run}`);
      }
    }
  });

  test("rejects invalid data", () => {
    const { chunks } = loadRecording("chromium-audio");
    assert.throws(
      () => merge([chunks[0], new Uint8Array([0, 0, 0, 0]), chunks[1]]),
      WebMDecodeError,
    );
  });

  test("rejects a first chunk without a complete header", () => {
    const { chunks } = loadRecording("chromium-audio");
    assert.throws(() => merge([chunks[1], chunks[2]]), /must start with the EBML header/);
    assert.throws(() => merge([chunks[0].subarray(0, 40)]), /complete WebM header/);
    assert.throws(() => merge([]), /No data to merge/);
    assert.throws(() => merge([new Uint8Array()]), /No data to merge/);
  });
});

describe("merge: fixed outputs", () => {
  for (const name of RECORDINGS) {
    test(`${name}: the outputs of fix give back the recording, with the same timestamps`, () => {
      const { file, chunks } = loadRecording(name);
      const outputs = chainFix(chunks);
      assert.ok(
        outputs.slice(1).every((output) => output[0] === 0x1a),
        "standalone files",
      );
      assertReconstructs(merge(outputs), file);
    });
  }

  test("random chunk boundaries: every frame exactly once, with the original timing", () => {
    const random = prng(2);
    for (const [name, file] of Object.entries(files)) {
      for (let run = 0; run < 40; run++) {
        const outputs = chainFix(splitAt(file, randomCuts(random, file)));
        assertReconstructs(merge(outputs), file, TOLERANCE_MS[name]);
      }
    }
  });

  test("the position of each output is exact when the chunk boundaries are inside Clusters", () => {
    // One chunk boundary inside each Cluster of the video recording
    const file = files["chromium-av"];
    const clusters = decode(file).decoded.filter(
      ([kind, tag]) => kind === "start" && tag.name === "Cluster",
    );
    const cuts = clusters.map(([, tag]) => tag.start + Math.floor((tag.end - tag.start) / 2));
    assertReconstructs(merge(chainFix(splitAt(file, cuts))), file);
  });

  test("the merged file is a valid input for fix", () => {
    const { file, chunks } = loadRecording("firefox-audio");
    const merged = merge(chainFix(chunks));
    const half = Math.floor(merged.length / 2);
    const output = fix(merged.subarray(0, half), merged.subarray(half));
    assert.ok(completeBlocks(output).length > 0);
    assert.ok(completeBlocks(file).length > completeBlocks(output).length);
  });

  test("Clusters with a known size that are cut get an unknown size", () => {
    const clusters = Array.from({ length: 6 }, (_, c) => ({
      timecode: c * 100,
      unknown: false,
      blocks: Array.from({ length: 5 }, (_, b) => ({
        timestamp: b * 20,
        payload: [c, b, 1, 2, 3],
      })),
    }));
    const file = webmFile(clusters);
    const random = prng(3);
    for (let run = 0; run < 30; run++) {
      const outputs = chainFix(splitAt(file, randomCuts(random, file)));
      assertReconstructs(merge(outputs), file, 20);
    }
  });

  test("drops the SeekHead and Cues elements of the outputs (their positions would be wrong)", () => {
    const { chunks } = loadRecording("chromium-audio");
    const cues = el(ID.Cues, [new Uint8Array([0xbb, 0x80])]);
    const seekHead = el(ID.SeekHead, [new Uint8Array([0x4d, 0xbb, 0x80])]);
    const outputs = chainFix(chunks);
    const last = outputs.length - 1;
    outputs[last] = concat(outputs[last], cues, seekHead);
    const merged = merge(outputs);
    const names = decode(merged)
      .decoded.filter(([kind]) => kind !== "end")
      .map(([, tag]) => tag.name);
    assert.ok(!names.includes("SeekHead"));
    // Only the Cues of the merged file, written before its first Cluster
    assert.equal(names.filter((name) => name === "Cues").length, 1);
    checkCues(merged, true);
  });

  for (const name of RECORDINGS) {
    test(`${name}: the merged file has the Duration of the whole recording`, () => {
      const { file, chunks } = loadRecording(name);
      const outputs = chainFix(chunks);
      // The outputs of fix have a Duration in their header, and Cues (except for the video
      // recording, whose outputs have no keyframe: it has a single one, at the start)
      const first = outputs[1];
      assert.ok((durationOf(first) as number) > 0);
      assert.equal(
        outputs.some((output) => structure(output).cuePoints.length > 0),
        name !== "chromium-av",
      );
      const merged = merge(outputs);
      const duration = durationOf(merged) as number;
      assert.ok(duration > (durationOf(outputs.at(-2) as Uint8Array) as number));
      assertReconstructs(merged, file); // Same Duration as the original recording
      // Even when the kept header is the one of an output of fix (merging from the second output)
      const fromFirstOutput = merge(outputs.slice(1));
      assert.ok(Buffer.from(first).subarray(0, 4).equals(fromFirstOutput.subarray(0, 4)));
      assert.ok(
        (checkOwnDuration(fromFirstOutput, "merged outputs") as number) >
          (durationOf(first) as number),
      );
      checkCues(fromFirstOutput, true);
      // Merging is idempotent on its own output (a single standalone file is returned as it is)
      assert.ok(merge([merged]).equals(merged));
      assert.ok(fixDuration(merged).equals(merged), "already fixed");
    });
  }

  test("reports the incomplete trailing element of the last output", () => {
    const { file, chunks } = loadRecording("chromium-audio");
    const outputs = chainFix(chunks.slice(0, 4));
    const warnings: string[] = [];
    const merged = merge(outputs, { onWarning: (message) => warnings.push(message) });
    const dropped = decode(outputs[3]).lastStartBuffer.length;
    assert.ok(dropped > 0);
    assert.deepEqual(warnings, [`dropping ${dropped} bytes of an incomplete trailing element`]);
    // The complete frames of the first 4 chunks are there
    const expected = completeBlocks(Buffer.concat(chunks.slice(0, 4)));
    assert.deepEqual(
      completeBlocks(merged).map((block) => block.key),
      expected.map((block) => block.key),
    );
    assert.ok(completeBlocks(file).length > expected.length);
    // Nothing is reported for complete outputs
    const all: string[] = [];
    merge(chainFix(chunks), { onWarning: (message) => all.push(message) });
    assert.deepEqual(all, []);
  });

  test("ignores empty chunks", () => {
    const { file, chunks } = loadRecording("firefox-audio");
    const outputs = chainFix(chunks);
    outputs.splice(2, 0, new Uint8Array());
    assertReconstructs(merge([...outputs, new Uint8Array()]), file);
  });

  test("rejects a mix of raw chunks and fixed outputs", () => {
    const { chunks } = loadRecording("chromium-audio");
    const outputs = chainFix(chunks);
    assert.throws(() => merge([outputs[0], outputs[1], chunks[2]]), {
      message:
        "Chunk 3 is a raw chunk, but other chunks are standalone files (outputs of `fix`): merge either the raw chunks or the fixed outputs of a recording",
    });
  });

  test("rejects outputs of another recording", () => {
    const { chunks } = loadRecording("chromium-audio");
    const other = concat(
      ebmlHeader(),
      el(ID.Segment, [segmentInfoAndTracks([1, 2])], { unknown: true }),
    );
    assert.throws(() => merge([chunks[0], fix(chunks[0], chunks[1]), other]), {
      message:
        "Chunk 3 does not belong to the same recording as the first chunk (different header)",
    });
  });
});

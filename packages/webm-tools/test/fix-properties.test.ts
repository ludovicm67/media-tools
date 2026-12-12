import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode } from "../dist/index.js";
import { prng } from "./helpers/ebml.ts";
import {
  chainFix,
  completeBlocks,
  elementBoundaries,
  loadFixture,
  loadRecording,
  splitAt,
  timeValues,
  type BlockInfo,
} from "./helpers/webm.ts";

const SEGMENT_UNKNOWN_SIZE = [
  0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

/**
 * Maximum error allowed on the time between two frames of a track (in ms).
 *
 * When a chunk boundary falls inside a Cluster, the Timecode of the next Cluster has to be
 * estimated from frame durations: this is exact for Opus audio (up to the 1 ms jitter of the
 * original recording), but only approximate for video tracks with irregular frame durations
 * (the fake camera produces frames every 26 to 150 ms): when the only reference is a video frame,
 * the error is less than a frame.
 */
const TOLERANCE_MS: Record<string, number> = {
  "chromium-audio.webm": 1,
  "chromium-av.webm": 100,
  "firefox-audio.webm": 1,
  "ffmpeg-multicluster.webm": 0,
};

/**
 * Get the bytes of the first top-level / Segment-level element with the given name.
 *
 * @param bytes Data.
 * @param name Element name.
 * @returns Bytes of the element.
 */
const elementBytes = (bytes: Uint8Array, name: string): Uint8Array => {
  const found = decode(bytes).decoded.find(([kind, tag]) => kind !== "end" && tag.name === name);
  assert.ok(found, `no ${name} element`);
  return bytes.subarray(found[1].start, found[1].end);
};

/**
 * Check all the properties of the outputs of chained `fix` calls over chunks of `original`.
 *
 * @param original The whole recording.
 * @param chunks Its chunks.
 * @param tolerance Maximum error on frame durations.
 */
const checkChain = (original: Uint8Array, chunks: Uint8Array[], tolerance: number): void => {
  const outputs = chainFix(chunks);
  const originalBlocks = completeBlocks(original);
  const ebml = elementBytes(original, "EBML");
  const tracks = elementBytes(original, "Tracks");

  const seen: BlockInfo[] = [];
  for (const [index, output] of outputs.entries()) {
    // Decodes without error, the header comes first
    const { decoded } = decode(output);
    if (index > 0) {
      assert.deepEqual(
        Buffer.from(output.subarray(0, ebml.length)),
        Buffer.from(ebml),
        "output starts with the EBML header",
      );
      assert.deepEqual([...output.subarray(ebml.length, ebml.length + 12)], SEGMENT_UNKNOWN_SIZE);
      assert.deepEqual(
        Buffer.from(elementBytes(output, "Tracks")),
        Buffer.from(tracks),
        "output contains the Tracks",
      );
      const firstCluster = decoded.findIndex(([, tag]) => tag.name === "Cluster");
      const tracksIndex = decoded.findIndex(([, tag]) => tag.name === "Tracks");
      assert.ok(
        firstCluster === -1 || tracksIndex < firstCluster,
        "Tracks before the first Cluster",
      );
    }

    // Timestamps are monotonic
    let lastTimecode = -Infinity;
    for (const [kind, tag] of decoded) {
      if (kind === "tag" && tag.name === "Timecode") {
        assert.ok(Number(tag.value) >= lastTimecode, "cluster timecodes are monotonic");
        lastTimecode = Number(tag.value);
      }
    }
    const blocks = completeBlocks(output);
    const lastByTrack = new Map<number, { abs: number; originalIndex: number }>();
    for (const [i, block] of blocks.entries()) {
      const originalIndex = seen.length + i;
      const originalBlock = originalBlocks[originalIndex];
      assert.ok(originalBlock, "no extra block");
      assert.ok(block.abs >= 0, "timestamps are not negative");
      const last = lastByTrack.get(block.track);
      if (last !== undefined) {
        assert.ok(block.abs > last.abs, `timestamps of track ${block.track} are increasing`);
        // Durations between frames are preserved
        const expected = originalBlock.abs - originalBlocks[last.originalIndex].abs;
        const error = Math.abs(block.abs - last.abs - expected);
        assert.ok(error <= tolerance, `frame duration error ${error}ms > ${tolerance}ms`);
      }
      lastByTrack.set(block.track, { abs: block.abs, originalIndex });
    }
    if (index > 0 && blocks.length > 0) {
      assert.equal(Math.min(...blocks.map((b) => b.abs)), 0, "timestamps start at 0");
    }
    seen.push(...blocks);
  }

  // No frame is lost or duplicated, and their order is kept
  assert.deepEqual(
    seen.map((b) => b.key),
    originalBlocks.map((b) => b.key),
  );
};

/**
 * What the demo e2e test checks: in each output, the differences between consecutive
 * Timecode / SimpleBlock values must be < 100 (outputs with a single Cluster boundary).
 *
 * @param outputs Outputs to check.
 */
const assertDemoCheck = (outputs: Uint8Array[]): void => {
  for (const output of outputs) {
    const values = timeValues(output);
    assert.ok(values.length > 0);
    let last = 0;
    for (const value of values) {
      assert.ok(value - last < 100, `${value} - ${last} >= 100`);
      last = value;
    }
  }
};

describe("fix() properties on real recordings", () => {
  for (const [name, tolerance] of Object.entries(TOLERANCE_MS)) {
    const file = loadFixture(name);
    const headerLength = decode(file).headerBuffer.length;

    test(`${name}: split once at every element boundary`, { timeout: 60_000 }, () => {
      const offsets = elementBoundaries(file).filter((o) => o >= headerLength);
      assert.ok(offsets.length > 100);
      for (const offset of offsets) {
        checkChain(file, splitAt(file, [offset]), tolerance);
      }
    });

    test(`${name}: split once at many offsets inside elements`, { timeout: 60_000 }, () => {
      for (let offset = headerLength + 1; offset < file.length; offset += 7) {
        checkChain(file, splitAt(file, [offset]), tolerance);
      }
    });

    test(`${name}: chained over random multi-chunk splits`, { timeout: 60_000 }, () => {
      const random = prng(0x5eed);
      for (let iteration = 0; iteration < 150; iteration += 1) {
        // From 1 to 30 chunks, some of them can be tiny (down to 1 byte)
        const count = 1 + Math.floor(random() * 30);
        const offsets = new Set<number>();
        for (let i = 0; i < count; i += 1) {
          offsets.add(headerLength + Math.floor(random() * (file.length - headerLength)));
        }
        checkChain(
          file,
          splitAt(
            file,
            [...offsets].sort((a, b) => a - b),
          ),
          tolerance,
        );
      }
    });

    test(`${name}: chunks starting exactly at Cluster boundaries`, () => {
      const clusterStarts = decode(file)
        .decoded.filter(([kind, tag]) => kind === "start" && tag.name === "Cluster")
        .map(([, tag]) => tag.start)
        .filter((offset) => offset >= headerLength);
      assert.ok(clusterStarts.length > 0);
      // One chunk per Cluster: what the demo e2e test checks holds
      const chunks = splitAt(file, clusterStarts);
      checkChain(file, chunks, 0);
      assertDemoCheck(chainFix(chunks).slice(1));
      // One boundary at a time
      for (const offset of clusterStarts) {
        checkChain(file, splitAt(file, [offset]), 0);
      }
    });

    test(`${name}: the first chunk only contains a part of the header`, () => {
      const tracks = elementBytes(file, "Tracks");
      const tracksEnd = tracks.byteOffset - file.byteOffset + tracks.length;
      for (const offset of [1, 4, 20, tracksEnd - 1]) {
        assert.throws(
          () => chainFix(splitAt(file, [offset, headerLength + 10])),
          /complete WebM header/,
        );
      }
    });
  }
});

describe("fix() on real MediaRecorder chunks", () => {
  for (const name of ["chromium-audio", "chromium-av", "firefox-audio"]) {
    const { file, chunks } = loadRecording(name);

    test(`${name}: chaining over the recorded chunks`, () => {
      assert.ok(chunks.length > 5);
      checkChain(file, chunks, TOLERANCE_MS[`${name}.webm`]);
    });

    test(`${name}: what the demo e2e test checks`, () => {
      assertDemoCheck(chainFix(chunks));
    });
  }
});

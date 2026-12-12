/**
 * Property-style tests on real recordings (see fixtures/generate.mjs):
 * split them at many offsets, chain `fix()` (and `createFixer()`), and check that every output is a
 * valid standalone file and that every fragment of the recording is delivered exactly once.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fix, parse } from "../dist/index.js";
import { checkFixChain, checkFixer, type ChainExpectations } from "./chain.ts";
import {
  fragmentsOf,
  loadFfmpegFile,
  loadWebKitChunks,
  prng,
  randomInt,
  splitAt,
  topLevelBoxes,
} from "./helpers.ts";

const expectationsFor = (file: Buffer): ChainExpectations => {
  const parsed = parse(file);
  assert.ok(parsed.ftyp && parsed.moov);
  return {
    header: Buffer.concat([parsed.ftyp, parsed.moov]),
    fragments: fragmentsOf(file).fragments,
  };
};

/** Offsets around every top-level box boundary, inside box headers and inside the boxes. */
const interestingOffsets = (file: Buffer): number[] => {
  const offsets = new Set<number>();
  for (const { start, end } of topLevelBoxes(file)) {
    for (const delta of [-1, 0, 1, 4, 7, 8, 9, 15, 16]) offsets.add(start + delta);
    offsets.add(Math.floor((start + end) / 2));
    offsets.add(end - 1);
  }
  return [...offsets].filter((o) => o > 0 && o < file.length).sort((a, b) => a - b);
};

/**
 * Random sorted cut offsets. `fix()` needs a complete init segment after its first call,
 * so only the first cut may fall inside the `ftyp`+`moov` boxes.
 */
const randomCuts = (random: () => number, file: Buffer, headerLength: number): number[] => {
  const count = randomInt(random, 1, 12);
  const cuts = new Set<number>([randomInt(random, 1, file.length - 1)]);
  for (let i = 1; i < count; i++) {
    cuts.add(randomInt(random, Math.max(headerLength, 1), file.length - 1));
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  return [sorted[0], ...sorted.slice(1).filter((cut) => cut >= headerLength)];
};

describe("WebKit MediaRecorder recording", () => {
  const chunks = loadWebKitChunks();
  const file = Buffer.concat(chunks);
  const expected = expectationsFor(file);

  it("is a fragmented MP4 recording made of several chunks", () => {
    assert.ok(chunks.length >= 5);
    assert.deepEqual(
      topLevelBoxes(chunks[0]).map((b) => b.type),
      ["ftyp", "moov", "moof", "mdat"],
    );
    for (const chunk of chunks.slice(1)) {
      assert.deepEqual(
        topLevelBoxes(chunk).map((b) => b.type),
        ["moof", "mdat"],
      );
    }
  });

  it("fixes the raw chunks as recorded (prev = fix(prev, next))", () => {
    const outputs = checkFixChain(chunks, expected);
    // Safari cuts the chunks at fragment boundaries: each output is ftyp+moov+the chunk
    outputs.forEach((output, i) => {
      assert.ok(output.equals(Buffer.concat([expected.header, chunks[i + 1]])));
    });
  });

  it("fixes the raw chunks with createFixer()", () => {
    const outputs = checkFixer(chunks, expected);
    assert.equal(outputs.length, chunks.length);
    assert.ok(outputs[0].equals(chunks[0]));
  });

  it("chains over every two-way split", { timeout: 120_000 }, () => {
    for (let cut = 1; cut < file.length; cut++) {
      checkFixChain(splitAt(file, [cut]), expected);
    }
  });

  it("chains over splits at box boundaries, inside headers and inside boxes", () => {
    const offsets = interestingOffsets(file);
    for (const cut of offsets) {
      checkFixChain(splitAt(file, [cut]), expected);
      checkFixer(splitAt(file, [cut]), expected);
    }
    // All interesting offsets at once (except inside the init segment)
    const pieces = splitAt(file, [
      offsets[0],
      ...offsets.filter((o) => o >= expected.header.length),
    ]);
    checkFixChain(pieces, expected);
    checkFixer(pieces, expected);
  });

  it("chains over random multi-chunk splits", { timeout: 120_000 }, () => {
    const random = prng(0x5afa21);
    for (let i = 0; i < 300; i++) {
      const pieces = splitAt(file, randomCuts(random, file, expected.header.length));
      checkFixChain(pieces, expected);
      checkFixer(pieces, expected);
    }
  });

  it("chains when each recorded chunk is additionally cut in two", () => {
    const random = prng(42);
    for (let i = 0; i < 100; i++) {
      const pieces = chunks.flatMap((chunk, index) => {
        const min = index === 0 ? expected.header.length : 1;
        return splitAt(chunk, [randomInt(random, min, chunk.length - 1)]);
      });
      checkFixChain(pieces, expected);
      checkFixer(pieces, expected);
    }
  });
});

describe("ffmpeg fragmented recording", () => {
  const file = loadFfmpegFile();
  const expected = expectationsFor(file);

  it("has fragments and a trailing mfra box", () => {
    assert.ok(expected.fragments.length >= 5);
    assert.equal(topLevelBoxes(file).at(-1)?.type, "mfra");
  });

  it("chains over every two-way split (mfra is dropped)", { timeout: 120_000 }, () => {
    for (let cut = 1; cut < file.length; cut++) {
      checkFixChain(splitAt(file, [cut]), expected);
    }
  });

  it("chains over random multi-chunk splits", { timeout: 120_000 }, () => {
    const random = prng(7);
    for (let i = 0; i < 200; i++) {
      const pieces = splitAt(file, randomCuts(random, file, expected.header.length));
      checkFixChain(pieces, expected);
      checkFixer(pieces, expected);
    }
  });

  it("keeps the fragments byte for byte (no timestamp rewriting)", () => {
    const boxes = topLevelBoxes(file);
    const secondMoof = boxes.filter((b) => b.type === "moof")[1];
    const output = fix(file.subarray(0, secondMoof.start), file.subarray(secondMoof.start));
    const mfra = boxes.at(-1);
    assert.ok(mfra);
    assert.ok(
      output.subarray(expected.header.length).equals(file.subarray(secondMoof.start, mfra.start)),
    );
  });
});

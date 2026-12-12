/**
 * Tests of `merge`: the library version of the `merge` command of the CLI.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Buffer, createFixer, fix, merge, parse } from "../dist/index.js";
import {
  fragment,
  fragmentsOf,
  ftyp,
  loadFfmpegFile,
  loadWebKitChunks,
  moov,
  prng,
  randomInt,
  splitAt,
  syntheticFile,
} from "./helpers.ts";

const chunks = loadWebKitChunks();
const file = Buffer.concat(chunks);
const { ftyp: fileFtyp, moov: fileMoov } = parse(file);
const header = Buffer.concat([fileFtyp!, fileMoov!]);

/**
 * The merge logic of the CLI before it was moved to the library (reference implementation):
 * `merge` must behave exactly the same way.
 */
const legacyCliMerge = (pieces: Uint8Array[]): { output: Buffer; dropped: number } => {
  const fixer = createFixer();
  let head: Buffer | null = null;
  const parts: Uint8Array[] = [];
  for (const piece of pieces) {
    const output = fixer.push(piece);
    const currentHeader = fixer.header;
    if (head && currentHeader && !head.equals(currentHeader)) {
      throw new Error("does not belong to the same recording");
    }
    head ??= currentHeader;
    if (output.length > 0 && currentHeader) {
      parts.push(output.subarray(currentHeader.length));
    }
  }
  if (!head) {
    throw new Error("No 'ftyp'/'moov' boxes found");
  }
  return { output: Buffer.concat([head, ...parts]), dropped: fixer.rest.length };
};

/** Outputs of `fix` chained over the pieces, starting with the first raw piece. */
const fixChain = (pieces: Uint8Array[]): Buffer[] => {
  const outputs: Buffer[] = [Buffer.from(pieces[0])];
  for (const piece of pieces.slice(1)) {
    outputs.push(fix(outputs[outputs.length - 1], piece));
  }
  return outputs;
};

/** Outputs of `createFixer` over the pieces (empty outputs skipped). */
const fixerOutputs = (pieces: Uint8Array[]): Buffer[] => {
  const fixer = createFixer();
  return pieces.map((piece) => fixer.push(piece)).filter((output) => output.length > 0);
};

/** Random cut offsets in `[min, length - 1]`, sorted and unique. */
const randomCuts = (random: () => number, min: number, length: number, count: number): number[] =>
  [...new Set(Array.from({ length: count }, () => randomInt(random, min, length - 1)))].sort(
    (a, b) => a - b,
  );

/** Size of the `ftyp` + `moov` boxes: `fix` needs them in its first input. */
const headerSize = (data: Uint8Array): number => {
  const parsed = parse(data);
  return parsed.ftyp!.length + parsed.moov!.length;
};

describe("merge", () => {
  it("concatenates the raw chunks of a WebKit recording", () => {
    const merged = merge(chunks);
    assert.ok(Buffer.isBuffer(merged));
    assert.ok(merged.equals(file));
  });

  it("concatenates raw chunks cut anywhere", () => {
    const random = prng(42);
    for (let run = 0; run < 20; run++) {
      const pieces = splitAt(file, randomCuts(random, 1, file.length, randomInt(random, 1, 12)));
      assert.ok(merge(pieces).equals(file), `run ${run}`);
    }
  });

  it("reconstructs the recording from the outputs of createFixer", () => {
    const outputs = fixerOutputs(chunks);
    assert.equal(outputs.length, chunks.length);
    assert.ok(outputs.slice(1).every((output) => output.subarray(0, header.length).equals(header)));
    assert.ok(merge(outputs).equals(file));
  });

  it("reconstructs the recording from chained fix outputs (with rest boxes)", () => {
    const random = prng(7);
    for (let run = 0; run < 20; run++) {
      const cuts = randomCuts(random, header.length, file.length, randomInt(random, 1, 10));
      const pieces = splitAt(file, cuts);
      const merged = merge(fixChain(pieces));
      assert.ok(merged.equals(file), `run ${run}`);
      // Every fragment exactly once, in order
      assert.deepEqual(fragmentsOf(merged).fragments, fragmentsOf(file).fragments);
    }
  });

  it("supports a mix of raw chunks and fixed outputs, and empty chunks", () => {
    const fixed = fixChain(chunks);
    const mixed = [chunks[0], new Uint8Array(), fixed[1], fixed[2], new Uint8Array(), fixed[3]];
    const expected = Buffer.concat(chunks.slice(0, 4));
    assert.ok(merge(mixed).equals(expected));
  });

  it("accepts plain Uint8Arrays", () => {
    const plain = chunks.map((chunk) => new Uint8Array(chunk));
    assert.ok(merge(plain).equals(file));
    const ffmpeg = loadFfmpegFile();
    const pieces = splitAt(ffmpeg, [100, 2000, 9000]);
    const merged = merge(pieces);
    assert.ok(merge(pieces.map((piece) => new Uint8Array(piece))).equals(merged));
    // The `mfra` box (absolute offsets) is dropped, the rest is kept as is
    const mfra = parse(ffmpeg).chunks.find((chunk) => chunk.type === "mfra")!;
    assert.ok(merged.equals(ffmpeg.subarray(0, ffmpeg.length - mfra.data.length)));
  });

  it("behaves exactly like the former CLI implementation", () => {
    const random = prng(2024);
    const sources = [file, loadFfmpegFile(), syntheticFile(12, 300, 3).file];
    for (const [s, source] of sources.entries()) {
      for (let run = 0; run < 15; run++) {
        const min = headerSize(source);
        const cuts = randomCuts(random, min, source.length, randomInt(random, 1, 8));
        const pieces = splitAt(source, cuts);
        const inputs =
          run % 3 === 0 ? pieces : run % 3 === 1 ? fixChain(pieces) : fixerOutputs(pieces);
        const warnings: string[] = [];
        const actual = merge(inputs, { onWarning: (message) => warnings.push(message) });
        const expected = legacyCliMerge(inputs);
        assert.ok(actual.equals(expected.output), `source ${s}, run ${run}`);
        assert.equal(warnings.length, expected.dropped > 0 ? 1 : 0);
      }
    }
  });

  it("drops an incomplete trailing fragment and reports it", () => {
    const truncated = [chunks[0], file.subarray(chunks[0].length, -10)];
    const warnings: string[] = [];
    const merged = merge(truncated, { onWarning: (message) => warnings.push(message) });
    const fragments = fragmentsOf(file).fragments;
    assert.deepEqual(fragmentsOf(merged).fragments, fragments.slice(0, -1));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^dropping \d+ bytes of an incomplete trailing fragment$/);
    const dropped = Number(/\d+/.exec(warnings[0])![0]);
    assert.equal(merged.length + dropped, file.length - 10);
    // No callback: dropped silently
    assert.ok(merge(truncated).equals(merged));
  });

  it("rejects chunks of another recording", () => {
    const { moof, mdat } = fragment(1, Buffer.from("other"));
    const other = Buffer.concat([ftyp(), moov("other"), moof, mdat]);
    assert.throws(() => merge([chunks[0], chunks[1], other]), {
      message:
        "Chunk 3 does not belong to the same recording as the first chunk (different 'ftyp'/'moov' boxes)",
    });
  });

  it("rejects chunks without ftyp/moov boxes", () => {
    assert.throws(() => merge([chunks[1], chunks[2]]), /No 'ftyp'\/'moov' boxes found/);
    assert.throws(() => merge([]), /No 'ftyp'\/'moov' boxes found/);
  });
});

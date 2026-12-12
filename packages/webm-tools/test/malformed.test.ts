import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, fix, WebMDecodeError } from "../dist/index.js";
import {
  concat,
  concatAll,
  ebmlHeader,
  el,
  ID,
  idBytes,
  prng,
  unknownSize,
  vint,
  webmFile,
} from "./helpers/ebml.ts";
import { elementBoundaries, loadFixture } from "./helpers/webm.ts";

/**
 * Decoding must either succeed or throw a WebMDecodeError (never another error, never hang).
 *
 * @param bytes Data to decode.
 * @returns Whether the decoding succeeded.
 */
const decodeOrDecodeError = (bytes: Uint8Array): boolean => {
  try {
    const result = decode(bytes);
    // The events are always balanced
    let depth = 0;
    for (const [kind] of result.decoded) {
      depth += kind === "start" ? 1 : kind === "end" ? -1 : 0;
      assert.ok(depth >= 0);
    }
    assert.equal(depth, 0);
    return true;
  } catch (error) {
    if (error instanceof WebMDecodeError) {
      return false;
    }
    throw error;
  }
};

const fixtures = [
  "chromium-audio.webm",
  "chromium-av.webm",
  "firefox-audio.webm",
  "ffmpeg-multicluster.webm",
].map((name) => ({
  name,
  file: loadFixture(name),
}));

describe("malformed input", { timeout: 60_000 }, () => {
  test("empty input", () => {
    const result = decode(new Uint8Array(0));
    assert.deepEqual(result.decoded, []);
    assert.equal(result.truncated, false);
    assert.throws(() => fix(new Uint8Array(0), new Uint8Array(0)), /complete WebM header/);
  });

  test("zero bytes", () => {
    for (const length of [1, 2, 10, 1000]) {
      assert.throws(() => decode(new Uint8Array(length)), WebMDecodeError);
    }
  });

  test("random bytes (seeded)", () => {
    const random = prng(1);
    let decoded = 0;
    for (let iteration = 0; iteration < 5000; iteration += 1) {
      const bytes = new Uint8Array(1 + Math.floor(random() * 200));
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Math.floor(random() * 256);
      }
      if (decodeOrDecodeError(bytes)) {
        decoded += 1;
      }
    }
    assert.ok(decoded > 0, "some random inputs are valid (truncated) EBML");
  });

  test("random bytes after a valid header", () => {
    const random = prng(2);
    const header = webmFile([]);
    for (let iteration = 0; iteration < 2000; iteration += 1) {
      const bytes = new Uint8Array(1 + Math.floor(random() * 100));
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Math.floor(random() * 256);
      }
      decodeOrDecodeError(concat(header, bytes));
      try {
        fix(header, bytes);
      } catch (error) {
        assert.ok(error instanceof WebMDecodeError, String(error));
      }
    }
  });

  for (const { name, file } of fixtures) {
    test(`${name}: truncated at every offset`, () => {
      const boundaries = new Set([0, ...elementBoundaries(file)]);
      for (let length = 0; length <= file.length; length += 1) {
        const result = decode(file.subarray(0, length));
        const carryStart = length - result.lastStartBuffer.length;
        if (result.lastStartBuffer.length > 0) {
          // Either an element is incomplete, or it is a Cluster whose Timecode is missing
          const startsWithCluster = [0x1f, 0x43, 0xb6, 0x75].every(
            (b, i) => result.lastStartBuffer[i] === b,
          );
          assert.ok(result.truncated || startsWithCluster, `truncated at ${length}`);
        }
        assert.ok(
          boundaries.has(carryStart) || carryStart === length,
          `carry starts on an element boundary (${length})`,
        );
      }
      assert.equal(decode(file).truncated, false);
    });

    test(`${name}: random byte mutations (seeded)`, () => {
      const random = prng(3);
      const header = decode(file).headerBuffer.length;
      for (let iteration = 0; iteration < 500; iteration += 1) {
        const mutated = Uint8Array.from(file);
        const count = 1 + Math.floor(random() * 4);
        for (let i = 0; i < count; i += 1) {
          mutated[Math.floor(random() * mutated.length)] = Math.floor(random() * 256);
        }
        decodeOrDecodeError(mutated);
        // fix() fails with an Error, or returns something that decodes
        const offset = header + Math.floor(random() * (file.length - header));
        try {
          const output = fix(mutated.subarray(0, offset), mutated.subarray(offset));
          assert.ok(decodeOrDecodeError(output));
        } catch (error) {
          assert.ok(error instanceof Error);
          assert.ok(
            error instanceof WebMDecodeError || /complete WebM header/.test(error.message),
            String(error),
          );
        }
      }
    });
  }

  test("huge declared sizes", () => {
    for (const size of [2 ** 32, 2 ** 53, 2n ** 56n - 2n]) {
      // Leaf: truncated, never allocated
      const leaf = concat(ebmlHeader(), idBytes(ID.Void), vint(size, 8), [1, 2, 3]);
      assert.equal(decode(leaf).truncated, true);
      // Master: its children are decoded
      const master = concat(ebmlHeader(), idBytes(ID.Segment), vint(size, 8), el(ID.Void, [1]));
      const { decoded, truncated } = decode(master);
      assert.equal(truncated, true);
      assert.ok(decoded.some(([, tag]) => tag.name === "Void"));
    }
  });

  test("a huge declared size in a valid chunk does not break fix()", () => {
    const header = webmFile([]);
    const next = concat(
      idBytes(ID.Cluster),
      unknownSize(8),
      idBytes(ID.SimpleBlock),
      vint(2 ** 40, 8),
      [0x81, 0, 0, 0x80],
    );
    const output = fix(header, next);
    assert.equal(decode(output).truncated, true);
  });

  test("deep nesting does not overflow the stack", () => {
    const depth = 100_000;
    const voidElement = el(ID.Void, [1]);
    // Known sizes: build from the inside out
    const parts: Uint8Array[] = [];
    let size = voidElement.length;
    for (let i = 0; i < depth; i += 1) {
      const header = concat(idBytes(ID.Cluster), vint(size, 8));
      parts.push(header);
      size += header.length;
    }
    const content = concatAll([...parts.reverse(), voidElement]);
    let result = decode(content);
    assert.equal(result.decoded.length, depth * 2 + 1);

    // Unknown sizes
    const unknownHeader = concat(idBytes(ID.Cluster), unknownSize(1));
    const unknown = new Uint8Array(unknownHeader.length * depth + voidElement.length);
    for (let i = 0; i < depth; i += 1) {
      unknown.set(unknownHeader, i * unknownHeader.length);
    }
    unknown.set(voidElement, unknownHeader.length * depth);
    result = decode(unknown);
    assert.equal(result.decoded.length, depth * 2 + 1);
  });

  test("many elements in a single Cluster", () => {
    const block = el(ID.SimpleBlock, [0x81, 0, 0, 0x80, 1]);
    const count = 200_000;
    const blocks = new Uint8Array(block.length * count);
    for (let i = 0; i < count; i += 1) {
      blocks.set(block, i * block.length);
    }
    const file = concat(
      webmFile([]),
      idBytes(ID.Cluster),
      unknownSize(8),
      el(ID.Timecode, [0]),
      blocks,
    );
    const { decoded } = decode(file, { fixTimestamps: true });
    assert.equal(decoded.filter(([, tag]) => tag.name === "SimpleBlock").length, count);
  });
});

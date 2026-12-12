/**
 * Malformed input tests: the parser must never hang, never read out of bounds and only throw
 * documented errors.
 *
 * Documented behaviour:
 * - `parse()` and `scanBoxes()` never throw;
 * - `fix()` only throws `Error("Missing required boxes")` when no ftyp/moov can be found;
 * - `createFixer().push()` never throws;
 * - `readBoxHeader()` and the `parse*Box()` helpers throw `InvalidBoxError` or `RangeError`
 *   (with their own messages, not Node.js out-of-bounds errors).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  InvalidBoxError,
  createFixer,
  fix,
  parse,
  parseFtypBox,
  parseMdatBox,
  parseMoofBox,
  parseMoovBox,
  readBoxHeader,
  scanBoxes,
} from "../dist/index.js";
import {
  box,
  loadWebKitChunks,
  prng,
  randomBytes,
  randomInt,
  rawHeader,
  splitRestBox,
  syntheticFile,
  topLevelBoxes,
  u32,
  u64,
} from "./helpers.ts";

const { file: synthetic, header } = syntheticFile(2);
const webkit = Buffer.concat(loadWebKitChunks());

/** Whether the error is one of the documented errors (and not a leaked out-of-bounds error). */
const assertDocumentedError = (error: unknown, context: string): void => {
  const isOwnRangeError =
    error instanceof RangeError &&
    !("code" in error) &&
    /not enough data|does not fit|invalid box offset/i.test(error.message);
  assert.ok(
    error instanceof InvalidBoxError || isOwnRangeError,
    `${context}: unexpected error ${String(error)}`,
  );
};

const assertMissingBoxesError = (error: unknown, context: string): void => {
  assert.ok(error instanceof Error, context);
  assert.equal(error.message, "Missing required boxes", `${context}: ${String(error)}`);
};

/** Run fix() and check that it either throws the documented error or returns a valid file. */
const checkFix = (prev: Buffer, broken: Buffer, context: string): void => {
  let output: Buffer;
  try {
    output = fix(prev, broken);
  } catch (error) {
    assertMissingBoxesError(error, context);
    return;
  }
  // The output is made of complete boxes only (the rest, if any, is in a complete uuid box)
  assert.doesNotThrow(() => topLevelBoxes(output), context);
  assert.deepEqual(
    topLevelBoxes(output)
      .slice(0, 2)
      .map((b) => b.type),
    ["ftyp", "moov"],
    context,
  );
  splitRestBox(output);
};

const checkAllParsers = (data: Buffer, context: string): void => {
  const parsed = parse(data);
  const rebuilt = [
    parsed.ftyp,
    parsed.moov,
    ...parsed.chunks.map((c) => c.data),
    parsed.rest,
    parsed.invalid,
  ].reduce((sum, b) => sum + (b?.length ?? 0), 0);
  assert.ok(rebuilt <= data.length, context);
  scanBoxes(data);
  for (const parser of [parseFtypBox, parseMoovBox, parseMoofBox, parseMdatBox]) {
    try {
      parser(data, 0);
    } catch (error) {
      assertDocumentedError(error, `${context} ${parser.name}`);
    }
  }
  try {
    readBoxHeader(data, 0);
  } catch (error) {
    assertDocumentedError(error, `${context} readBoxHeader`);
  }
};

describe("malformed inputs", () => {
  it("handles empty inputs", () => {
    assert.deepEqual(parse(Buffer.alloc(0)), {
      ftyp: null,
      moov: null,
      chunks: [],
      rest: null,
      invalid: null,
    });
    assert.deepEqual(scanBoxes(Buffer.alloc(0)), { boxes: [], restStart: 0 });
    assert.throws(() => fix(Buffer.alloc(0), Buffer.alloc(0)), {
      message: "Missing required boxes",
    });
    assert.ok(fix(synthetic, Buffer.alloc(0)).equals(header));
    assert.equal(createFixer().push(Buffer.alloc(0)).length, 0);
    checkAllParsers(Buffer.alloc(0), "empty");
  });

  it("survives seeded random bytes", { timeout: 30_000 }, () => {
    const random = prng(0xdecafbad);
    for (let i = 0; i < 3000; i++) {
      const data = randomBytes(random, randomInt(random, 0, 300));
      const context = `iteration ${i}: ${data.toString("hex")}`;
      checkAllParsers(data, context);
      checkFix(data, randomBytes(random, randomInt(random, 0, 64)), context);
      checkFix(synthetic, data, context);
      const fixer = createFixer();
      fixer.push(synthetic.subarray(0, 100));
      fixer.push(data);
    }
  });

  it("survives random boxes with plausible headers", { timeout: 30_000 }, () => {
    const random = prng(1234);
    const types = ["ftyp", "moov", "moof", "mdat", "free", "uuid", "mfhd", "traf"];
    for (let i = 0; i < 2000; i++) {
      const parts: Buffer[] = [];
      for (let j = randomInt(random, 1, 6); j > 0; j--) {
        const type = types[randomInt(random, 0, types.length - 1)];
        const body = randomBytes(random, randomInt(random, 0, 40));
        const sizeKind = randomInt(random, 0, 5);
        if (sizeKind === 0) parts.push(rawHeader(randomInt(random, 0, 7), type), body);
        else if (sizeKind === 1)
          parts.push(rawHeader(1, type), u64(randomInt(random, 0, 2 ** 40)), body);
        else if (sizeKind === 2) parts.push(rawHeader(randomInt(random, 8, 100), type), body);
        else parts.push(box(type, body));
      }
      const data = Buffer.concat(parts);
      const context = `iteration ${i}: ${data.toString("hex")}`;
      checkAllParsers(data, context);
      checkFix(data, synthetic, context);
      checkFix(synthetic, data, context);
    }
  });

  it("survives bit flips in a real recording", { timeout: 30_000 }, () => {
    const random = prng(99);
    for (let i = 0; i < 300; i++) {
      const corrupted = Buffer.from(webkit);
      for (let j = randomInt(random, 1, 8); j > 0; j--) {
        corrupted[randomInt(random, 0, corrupted.length - 1)] ^= 1 << randomInt(random, 0, 7);
      }
      const cut = randomInt(random, 1, corrupted.length - 1);
      const context = `iteration ${i}`;
      checkAllParsers(corrupted, context);
      checkFix(corrupted.subarray(0, cut), corrupted.subarray(cut), context);
    }
  });

  it("parses every truncation of a real recording without throwing (bug 5)", () => {
    for (let end = 0; end <= webkit.length; end++) {
      const parsed = parse(webkit.subarray(0, end));
      assert.equal(parsed.invalid, null, `end=${end}`);
      const consumed =
        (parsed.ftyp?.length ?? 0) +
        (parsed.moov?.length ?? 0) +
        parsed.chunks.reduce((sum, c) => sum + c.data.length, 0) +
        (parsed.rest?.length ?? 0);
      assert.equal(consumed, end, `end=${end}`);
    }
  });

  it("handles sizes 0, 1 and 2 to 7 at the top level (bug 4)", { timeout: 2000 }, () => {
    for (let size = 0; size < 8; size++) {
      const data = Buffer.concat([header, rawHeader(size, "moof"), Buffer.alloc(16)]);
      const parsed = parse(data);
      if (size === 0) {
        assert.equal(parsed.chunks.length, 1, `size ${size}`);
        assert.equal(parsed.chunks[0].data.length, 24);
      } else {
        // size 1: the largesize is 0
        assert.equal(parsed.invalid?.length, 24, `size ${size}`);
      }
      checkFix(data, synthetic, `size ${size}`);
      checkFix(synthetic, data.subarray(header.length), `size ${size}`);
    }
  });

  it("carries a box with a huge size over without hanging", { timeout: 2000 }, () => {
    for (const huge of [
      Buffer.concat([u32(0xffffffff), Buffer.from("mdat")]),
      Buffer.concat([rawHeader(1, "mdat"), u64(Number.MAX_SAFE_INTEGER)]),
    ]) {
      const data = Buffer.concat([header, huge, Buffer.alloc(100)]);
      assert.equal(parse(data).rest?.length, huge.length + 100);
      const output = fix(data, Buffer.alloc(100));
      assert.equal(splitRestBox(output).rest?.length, huge.length + 200);
    }
    // Larger than Number.MAX_SAFE_INTEGER: rejected
    const tooLarge = Buffer.concat([rawHeader(1, "mdat"), u64(2n ** 63n)]);
    assert.equal(parse(Buffer.concat([header, tooLarge])).invalid?.length, 16);
  });

  it("does not recurse into deeply nested boxes", { timeout: 5000 }, () => {
    const depth = 100_000;
    const nested = Buffer.alloc(8 * depth);
    for (let i = 0; i < depth; i++) {
      nested.writeUInt32BE(8 * (depth - i), 8 * i);
      nested.write(i === 0 ? "moov" : "trak", 8 * i + 4, "latin1");
    }
    const parsed = parse(Buffer.concat([box("ftyp", "isom"), nested]));
    assert.equal(parsed.moov?.length, nested.length);
    assert.deepEqual(parseMoovBox(nested, 0).subBoxes, [{ type: "trak", size: 8 * (depth - 1) }]);
  });

  it("does not hang on many tiny boxes", { timeout: 5000 }, () => {
    const tiny = Buffer.alloc(8 * 100_000);
    for (let i = 0; i < 100_000; i++) {
      tiny.writeUInt32BE(8, 8 * i);
      tiny.write("free", 8 * i + 4, "latin1");
    }
    const output = fix(synthetic, tiny);
    assert.equal(output.length, header.length + tiny.length);
  });
});

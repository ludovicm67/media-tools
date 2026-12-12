import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  InvalidBoxError,
  readBoxHeader,
  readBoxSize,
  readBoxType,
  scanBoxes,
} from "../dist/index.js";
import { box, largeBox, rawHeader, u32, u64, uuidBox, zeroSizeBox } from "./helpers.ts";

describe("readBoxHeader", () => {
  it("reads a regular box header", () => {
    const data = box("free", "abcd");
    assert.deepEqual(readBoxHeader(data, 0), {
      type: "free",
      size: 12,
      headerSize: 8,
      extendsToEnd: false,
    });
  });

  it("reads the 64-bit largesize from offset 8, not from the type (bug 3)", () => {
    const data = largeBox("mdat", Buffer.alloc(10));
    const header = readBoxHeader(data, 0);
    assert.equal(header?.size, 26);
    assert.equal(header?.headerSize, 16);
    assert.equal(readBoxSize(data, 0), 26);
  });

  it("reads a largesize using the high 32 bits", () => {
    // 2^32 + 16 bytes: the box is not complete but its header is valid.
    const data = Buffer.concat([u32(1), Buffer.from("mdat"), u64(2 ** 32 + 16)]);
    assert.equal(readBoxHeader(data, 0)?.size, 2 ** 32 + 16);
  });

  it("accepts Number.MAX_SAFE_INTEGER and rejects larger sizes", () => {
    const max = Buffer.concat([u32(1), Buffer.from("mdat"), u64(Number.MAX_SAFE_INTEGER)]);
    assert.equal(readBoxHeader(max, 0)?.size, Number.MAX_SAFE_INTEGER);
    for (const size of [2n ** 53n, 2n ** 64n - 1n]) {
      const data = Buffer.concat([u32(1), Buffer.from("mdat"), u64(size)]);
      assert.throws(() => readBoxHeader(data, 0), InvalidBoxError);
    }
  });

  it("returns the header size of uuid boxes (24, or 32 with a largesize)", () => {
    const userType = "00112233445566778899aabbccddeeff";
    const data = uuidBox(userType, "payload");
    assert.deepEqual(readBoxHeader(data, 0), {
      type: "uuid",
      size: 31,
      headerSize: 24,
      extendsToEnd: false,
      userType,
    });
    const large = largeBox("uuid", Buffer.from(userType, "hex"), "x");
    assert.equal(readBoxHeader(large, 0)?.headerSize, 32);
    assert.equal(readBoxHeader(large, 0)?.size, 33);
  });

  it("resolves a size of 0 to the end of the range (bug 4)", () => {
    const data = Buffer.concat([box("free"), zeroSizeBox("mdat", "0123456789")]);
    assert.deepEqual(readBoxHeader(data, 8), {
      type: "mdat",
      size: 18,
      headerSize: 8,
      extendsToEnd: true,
    });
    assert.equal(readBoxHeader(data, 8, 20)?.size, 12);
    assert.equal(readBoxSize(data, 8), 18);
  });

  it("rejects sizes between 1 and the header size (bug 4)", () => {
    for (const size of [2, 3, 4, 5, 6, 7]) {
      assert.throws(() => readBoxHeader(rawHeader(size, "moof"), 0), InvalidBoxError, `${size}`);
    }
    // largesize smaller than the 16-byte header
    for (const size of [0, 1, 8, 15]) {
      const data = Buffer.concat([u32(1), Buffer.from("mdat"), u64(size)]);
      assert.throws(() => readBoxHeader(data, 0), InvalidBoxError, `${size}`);
    }
    // uuid box smaller than its 24-byte header
    const uuid = Buffer.concat([u32(16), Buffer.from("uuid"), Buffer.alloc(16)]);
    assert.throws(() => readBoxHeader(uuid, 0), InvalidBoxError);
  });

  it("rejects non-printable box types", () => {
    assert.throws(() => readBoxHeader(Buffer.from([0, 0, 0, 8, 0, 1, 2, 3]), 0), InvalidBoxError);
  });

  it("returns null when the header is truncated instead of reading out of bounds (bug 5)", () => {
    const regular = box("moof", "abcdefgh");
    for (let length = 0; length < 8; length++) {
      assert.equal(readBoxHeader(regular.subarray(0, length), 0), null, `${length}`);
    }
    const large = largeBox("mdat", "abc");
    for (let length = 8; length < 16; length++) {
      assert.equal(readBoxHeader(large.subarray(0, length), 0), null, `${length}`);
    }
    const uuid = uuidBox("00112233445566778899aabbccddeeff");
    for (let length = 8; length < 24; length++) {
      assert.equal(readBoxHeader(uuid.subarray(0, length), 0), null, `${length}`);
    }
    // The `end` argument is honored too
    assert.equal(readBoxHeader(regular, 4, 11), null);
  });

  it("works with plain Uint8Array and with offsets", () => {
    const data = new Uint8Array(Buffer.concat([box("ftyp", "isom"), box("moov")]));
    assert.equal(readBoxHeader(data, 12)?.type, "moov");
    assert.equal(readBoxType(data, 12), "moov");
    assert.equal(readBoxSize(data, 12), 8);
  });
});

describe("readBoxSize / readBoxType", () => {
  it("throw a RangeError when there is not enough data (bug 5)", () => {
    assert.throws(() => readBoxSize(Buffer.alloc(4), 0), RangeError);
    assert.throws(() => readBoxSize(box("free"), 4), RangeError);
    assert.throws(() => readBoxType(Buffer.alloc(7), 0), RangeError);
    assert.throws(() => readBoxSize(Buffer.alloc(12), -1), RangeError);
  });

  it("readBoxSize throws an InvalidBoxError for malformed sizes", () => {
    assert.throws(() => readBoxSize(rawHeader(4, "free"), 0), InvalidBoxError);
  });
});

describe("scanBoxes", () => {
  it("lists complete boxes and where the incomplete part starts", () => {
    const data = Buffer.concat([
      box("ftyp", "isom"),
      box("moov"),
      box("moof", "abc").subarray(0, 9),
    ]);
    const result = scanBoxes(data);
    assert.deepEqual(
      result.boxes.map((b) => [b.type, b.start, b.end]),
      [
        ["ftyp", 0, 12],
        ["moov", 12, 20],
      ],
    );
    assert.equal(result.restStart, 20);
    assert.equal(result.error, undefined);
  });

  it("consumes a size 0 box to the end, without looping (bug 4)", () => {
    const data = Buffer.concat([box("moof"), zeroSizeBox("mdat", "abc")]);
    const result = scanBoxes(data);
    assert.deepEqual(
      result.boxes.map((b) => b.type),
      ["moof", "mdat"],
    );
    assert.equal(result.restStart, data.length);
  });

  it("stops on a malformed box and reports the error", () => {
    const data = Buffer.concat([box("moof"), rawHeader(3, "mdat"), Buffer.alloc(20)]);
    const result = scanBoxes(data);
    assert.equal(result.boxes.length, 1);
    assert.equal(result.restStart, 8);
    assert.ok(result.error instanceof InvalidBoxError);
    assert.equal(result.error.offset, 8);
  });

  it("scans a sub-range", () => {
    const inner = Buffer.concat([box("mfhd", "1234"), box("traf")]);
    const data = box("moof", inner);
    const result = scanBoxes(data, 8, data.length);
    assert.deepEqual(
      result.boxes.map((b) => b.type),
      ["mfhd", "traf"],
    );
  });
});

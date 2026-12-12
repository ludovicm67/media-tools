import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebMDecodeError } from "../dist/index.js";
import {
  readDate,
  readElementId,
  readFloat,
  readSigned,
  readUnsigned,
  readUtf8,
  readVint,
  writeSigned,
  writeUnsigned,
} from "../dist/lib/utils.js";
import { intBytes, uintBytes, unknownSize, vint } from "./helpers/ebml.ts";

describe("readVint", () => {
  test("decodes every length, from 1 to 8 bytes", () => {
    for (let length = 1; length <= 8; length += 1) {
      const max = 2n ** BigInt(7 * length) - 2n; // all-ones is reserved for "unknown"
      for (const value of [0n, 1n, 100n, max]) {
        if (value > max) {
          continue;
        }
        const bytes = vint(value, length);
        assert.equal(bytes.length, length);
        assert.deepEqual(readVint(bytes, 0), { length, value: Number(value), unknown: false });
      }
    }
  });

  test("reads at an offset", () => {
    assert.deepEqual(readVint(Uint8Array.from([0xff, 0x40, 0x02]), 1), {
      length: 2,
      value: 2,
      unknown: false,
    });
  });

  test("detects unknown sizes (all value bits set) at any length", () => {
    for (let length = 1; length <= 8; length += 1) {
      assert.equal(readVint(unknownSize(length), 0)?.unknown, true, `length ${length}`);
    }
    // All bits set but one: a regular (big) value
    for (let length = 2; length <= 8; length += 1) {
      const bytes = unknownSize(length);
      bytes[length - 1] = 0xfe;
      assert.equal(readVint(bytes, 0)?.unknown, false, `length ${length}`);
    }
  });

  test("returns null when the data ends before the end of the vint", () => {
    assert.equal(readVint(new Uint8Array(0), 0), null);
    assert.equal(readVint(Uint8Array.from([0x40]), 0), null);
    assert.equal(readVint(Uint8Array.from([0x01, 0, 0, 0, 0, 0, 0]), 0), null);
  });

  test("throws a WebMDecodeError for a 0x00 first byte", () => {
    assert.throws(() => readVint(Uint8Array.from([0x00, 0x81]), 0), WebMDecodeError);
  });
});

describe("readElementId", () => {
  test("keeps the length-marker bits", () => {
    assert.deepEqual(readElementId(Uint8Array.from([0x1f, 0x43, 0xb6, 0x75]), 0), {
      id: 0x1f43b675,
      length: 4,
    });
    assert.deepEqual(readElementId(Uint8Array.from([0xa3]), 0), { id: 0xa3, length: 1 });
    assert.deepEqual(readElementId(Uint8Array.from([0x42, 0x86]), 0), { id: 0x4286, length: 2 });
  });

  test("rejects IDs longer than 4 bytes, 0x00 and reserved IDs", () => {
    for (const bytes of [
      [0x00],
      [0x08, 0, 0, 0, 0],
      [0x01, 1, 1, 1, 1, 1, 1, 1],
      [0xff],
      [0x7f, 0xff],
      [0x1f, 0xff, 0xff, 0xff],
    ]) {
      assert.throws(() => readElementId(Uint8Array.from(bytes), 0), WebMDecodeError, `${bytes}`);
    }
  });

  test("returns null when truncated", () => {
    assert.equal(readElementId(Uint8Array.from([0x1f, 0x43]), 0), null);
  });
});

describe("readUnsigned", () => {
  test("decodes every length as a number while safe", () => {
    assert.equal(readUnsigned(new Uint8Array(0)), 0);
    for (let length = 1; length <= 8; length += 1) {
      assert.equal(readUnsigned(uintBytes(0x42, length)), 0x42);
    }
    assert.equal(readUnsigned(uintBytes(2 ** 40 + 3, 6)), 2 ** 40 + 3);
    assert.equal(readUnsigned(uintBytes(Number.MAX_SAFE_INTEGER, 7)), Number.MAX_SAFE_INTEGER);
    assert.equal(readUnsigned(uintBytes(Number.MAX_SAFE_INTEGER, 8)), Number.MAX_SAFE_INTEGER);
  });

  test("returns a bigint beyond 2^53", () => {
    assert.equal(readUnsigned(uintBytes(2n ** 53n, 7)), 2n ** 53n);
    assert.equal(readUnsigned(uintBytes(2n ** 64n - 1n, 8)), 2n ** 64n - 1n);
  });
});

describe("readSigned", () => {
  test("decodes every length, positive and negative", () => {
    assert.equal(readSigned(new Uint8Array(0)), 0);
    for (let length = 1; length <= 8; length += 1) {
      const max = 2 ** (8 * length - 1) - 1;
      for (const value of [
        0,
        1,
        -1,
        -2,
        100,
        -100,
        Math.min(max, Number.MAX_SAFE_INTEGER),
        Math.max(-max - 1, Number.MIN_SAFE_INTEGER),
      ]) {
        if (length === 1 && Math.abs(value) > 128) {
          continue;
        }
        assert.equal(readSigned(intBytes(value, length)), value, `${value} on ${length} bytes`);
      }
    }
  });

  test("returns a bigint outside of the safe range", () => {
    assert.equal(readSigned(intBytes(-(2n ** 63n), 8)), -(2n ** 63n));
    assert.equal(readSigned(intBytes(2n ** 63n - 1n, 8)), 2n ** 63n - 1n);
  });
});

describe("readFloat", () => {
  test("decodes 0, 4 and 8 byte floats", () => {
    assert.equal(readFloat(new Uint8Array(0)), 0);
    const f32 = new Uint8Array(4);
    new DataView(f32.buffer).setFloat32(0, 48000);
    assert.equal(readFloat(f32), 48000);
    const f64 = new Uint8Array(8);
    new DataView(f64.buffer).setFloat64(0, 1234.5678);
    assert.equal(readFloat(f64), 1234.5678);
  });

  test("returns NaN for invalid lengths", () => {
    assert.ok(Number.isNaN(readFloat(new Uint8Array(3))));
  });
});

describe("readDate", () => {
  const epoch = Date.UTC(2001, 0, 1);
  test("is a signed number of nanoseconds since 2001-01-01T00:00:00Z", () => {
    assert.equal(readDate(new Uint8Array(0)).getTime(), epoch);
    assert.equal(readDate(intBytes(0, 8)).getTime(), epoch);
    assert.equal(readDate(intBytes(1_500_000_000n, 8)).getTime(), epoch + 1500);
    assert.equal(readDate(intBytes(-1_000_000n, 8)).getTime(), epoch - 1);
    assert.equal(readDate(intBytes(-1n, 8)).getTime(), epoch - 1, "rounded towards -Infinity");
    const date = new Date("2026-12-12T10:00:00.123Z");
    assert.equal(
      readDate(intBytes(BigInt(date.getTime() - epoch) * 1_000_000n, 8)).toISOString(),
      date.toISOString(),
    );
  });
});

describe("readUtf8", () => {
  test("decodes UTF-8 without Node's global Buffer", () => {
    const saved = globalThis.Buffer;
    // @ts-expect-error: simulate a browser
    delete globalThis.Buffer;
    try {
      assert.equal(readUtf8(new TextEncoder().encode("Chrome ✓")), "Chrome ✓");
    } finally {
      globalThis.Buffer = saved;
    }
  });

  test("stops at the first null byte (padding)", () => {
    assert.equal(readUtf8(Uint8Array.from([0x61, 0x62, 0, 0])), "ab");
  });

  test("replaces invalid sequences", () => {
    assert.equal(readUtf8(Uint8Array.from([0x61, 0xff])), "a�");
  });
});

describe("writeUnsigned", () => {
  test("writes exactly the field size, big-endian", () => {
    for (let length = 1; length <= 8; length += 1) {
      const buffer = new Uint8Array(length + 2).fill(0xee);
      writeUnsigned(buffer, 1, length, 5);
      assert.deepEqual([...buffer], [0xee, ...uintBytes(5, length), 0xee], `length ${length}`);
    }
  });

  test("writes values beyond 2^32 correctly", () => {
    const buffer = new Uint8Array(8);
    writeUnsigned(buffer, 0, 8, 2 ** 40 + 0x01020304);
    assert.deepEqual([...buffer], [0, 0, 1, 0, 1, 2, 3, 4]);
    writeUnsigned(buffer, 0, 8, Number.MAX_SAFE_INTEGER);
    assert.equal(readUnsigned(buffer), Number.MAX_SAFE_INTEGER);
    writeUnsigned(buffer, 0, 8, 2n ** 64n - 1n);
    assert.deepEqual(
      [...buffer],
      Array.from({ length: 8 }, () => 0xff),
    );
  });

  test("throws when the value does not fit", () => {
    const buffer = new Uint8Array(8);
    assert.throws(() => writeUnsigned(buffer, 0, 1, 256), RangeError);
    assert.throws(() => writeUnsigned(buffer, 0, 2, 65536), RangeError);
    assert.throws(() => writeUnsigned(buffer, 0, 4, 2 ** 32), RangeError);
    assert.throws(() => writeUnsigned(buffer, 0, 8, 2n ** 64n), RangeError);
    assert.throws(() => writeUnsigned(buffer, 0, 1, -1), RangeError);
    assert.throws(() => writeUnsigned(buffer, 0, 1, 1.5), RangeError);
    assert.throws(() => writeUnsigned(buffer, 0, 8, 2 ** 60), RangeError, "unsafe integer");
    assert.throws(() => writeUnsigned(buffer, 6, 4, 1), RangeError, "out of bounds");
    assert.throws(() => writeUnsigned(buffer, 0, 9, 1), RangeError, "invalid length");
  });
});

describe("writeSigned", () => {
  test("writes two's complement values of every size", () => {
    for (let length = 1; length <= 8; length += 1) {
      for (const value of [0, 1, -1, -128, 127]) {
        const buffer = new Uint8Array(length);
        writeSigned(buffer, 0, length, value);
        assert.equal(readSigned(buffer), value);
      }
    }
  });

  test("throws when the value does not fit", () => {
    const buffer = new Uint8Array(8);
    assert.throws(() => writeSigned(buffer, 0, 1, 128), RangeError);
    assert.throws(() => writeSigned(buffer, 0, 1, -129), RangeError);
    assert.throws(() => writeSigned(buffer, 0, 2, 32768), RangeError);
  });
});

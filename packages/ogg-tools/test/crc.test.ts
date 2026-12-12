import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "../dist/index.js";
import { crc32Bitwise, firefoxChunks, loadFixture, random, readPages } from "./helpers/ogg.ts";

describe("crc32", () => {
  it("matches known vectors", () => {
    assert.equal(crc32(new Uint8Array(0)), 0);
    // CRC-32/CKSUM ("123456789") is 0x765e7680 with a final XOR: the Ogg CRC has none.
    assert.equal(crc32(Buffer.from("123456789", "latin1")), (0x765e7680 ^ 0xffffffff) >>> 0);
    assert.equal(crc32(Buffer.from("123456789", "latin1")), 0x89a1897f);
    assert.equal(crc32(Uint8Array.of(0x00)), 0);
    assert.equal(crc32(Uint8Array.of(0x01)), 0x04c11db7);
    assert.equal(crc32(Uint8Array.of(0x80)), 0x690ce0ee);
  });

  it("supports start and end offsets", () => {
    const data = Buffer.from("xx123456789yy", "latin1");
    assert.equal(crc32(data, 2, 11), 0x89a1897f);
  });

  it("matches a bitwise implementation on random data", () => {
    const rand = random(42);
    for (let i = 0; i < 200; i++) {
      const data = Buffer.alloc(Math.floor(rand() * 600));
      for (let j = 0; j < data.length; j++) {
        data[j] = Math.floor(rand() * 256);
      }
      assert.equal(crc32(data), crc32Bitwise(data));
    }
  });

  it("verifies the checksum of every page of the real fixtures", () => {
    const files = [loadFixture("ffmpeg-sine.ogg"), Buffer.concat(firefoxChunks())];
    let checked = 0;
    for (const file of files) {
      const { pages, end } = readPages(file);
      assert.equal(end, file.length);
      for (const { offset, length } of pages) {
        const page = Buffer.from(file.subarray(offset, offset + length));
        const stored = page.readUInt32LE(22);
        page.writeUInt32LE(0, 22);
        assert.equal(crc32(page), stored, `page at offset ${offset}`);
        checked++;
      }
    }
    assert.ok(checked > 10);
  });

  it("verifies a known real page (Firefox OpusHead page)", () => {
    const page = Buffer.from(firefoxChunks()[0].subarray(0, 47));
    assert.equal(page.toString("latin1", 28, 36), "OpusHead");
    const stored = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    assert.equal(crc32(page), stored);
  });
});

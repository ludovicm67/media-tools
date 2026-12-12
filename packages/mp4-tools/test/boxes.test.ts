import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  InvalidBoxError,
  parseFtypBox,
  parseMdatBox,
  parseMoofBox,
  parseMoovBox,
} from "../dist/index.js";
import {
  box,
  fullBox,
  largeBox,
  loadWebKitChunks,
  rawHeader,
  u32,
  zeroSizeBox,
} from "./helpers.ts";

describe("parseFtypBox", () => {
  it("parses the brands", () => {
    const data = Buffer.concat([box("free"), box("ftyp", "iso5", u32(512), "iso5", "isom")]);
    assert.deepEqual(parseFtypBox(data, 8, 24), {
      majorBrand: "iso5",
      minorVersion: 512,
      compatibleBrands: ["iso5", "isom"],
    });
    // The size defaults to the one from the header
    assert.deepEqual(parseFtypBox(data, 8).compatibleBrands, ["iso5", "isom"]);
  });

  it("parses the ftyp box of the WebKit recording", () => {
    const [first] = loadWebKitChunks();
    const ftyp = parseFtypBox(first, 0);
    assert.equal(typeof ftyp.majorBrand, "string");
    assert.equal(ftyp.majorBrand.length, 4);
    assert.ok(ftyp.compatibleBrands.length > 0);
  });

  it("ignores a trailing partial brand", () => {
    const data = box("ftyp", "iso5", u32(0), "isom", "ab");
    assert.deepEqual(parseFtypBox(data, 0).compatibleBrands, ["isom"]);
  });

  it("rejects truncated or too small boxes instead of reading out of bounds (bug 5)", () => {
    const data = box("ftyp", "iso5", u32(0), "isom");
    assert.throws(() => parseFtypBox(data.subarray(0, 19), 0), RangeError);
    assert.throws(() => parseFtypBox(data, 0, 100), RangeError);
    assert.throws(() => parseFtypBox(data.subarray(0, 4), 0), RangeError);
    assert.throws(() => parseFtypBox(box("ftyp", "iso5"), 0), InvalidBoxError);
    assert.throws(() => parseFtypBox(box("moov", "iso5", u32(0)), 0), InvalidBoxError);
  });
});

describe("parseMoovBox / parseMoofBox", () => {
  it("lists the direct children", () => {
    const moov = box("moov", fullBox("mvhd", 0, 0, Buffer.alloc(96)), box("trak", box("tkhd")));
    assert.deepEqual(parseMoovBox(moov, 0, moov.length), {
      type: "moov",
      subBoxes: [
        { type: "mvhd", size: 108 },
        { type: "trak", size: 16 },
      ],
    });
  });

  it("lists the children of the real moov and moof boxes", () => {
    const [first, second] = loadWebKitChunks();
    const moovStart = first.readUInt32BE(0);
    const moov = parseMoovBox(first, moovStart);
    assert.deepEqual(
      moov.subBoxes.map((b) => b.type),
      ["mvhd", "trak", "mvex"],
    );
    const moof = parseMoofBox(second, 0);
    assert.deepEqual(
      moof.subBoxes.map((b) => b.type),
      ["mfhd", "traf"],
    );
  });

  it("supports largesize and size 0 children (bugs 3 and 4)", () => {
    const moof = box("moof", largeBox("mfhd", u32(0), u32(1)), zeroSizeBox("traf", "abc"));
    assert.deepEqual(parseMoofBox(moof, 0).subBoxes, [
      { type: "mfhd", size: 24 },
      { type: "traf", size: 11 },
    ]);
  });

  it("rejects children overflowing the box instead of returning garbage (bug 4)", () => {
    // This used to return a fake ~1.65 GB child box
    const moov = box("moov", rawHeader(0x62626262, "trak"));
    assert.throws(() => parseMoovBox(moov, 0), InvalidBoxError);
    const moof = box("moof", box("mfhd"), rawHeader(1000, "traf"));
    assert.throws(() => parseMoofBox(moof, 0), InvalidBoxError);
  });

  it("rejects malformed children without looping forever (bug 4)", () => {
    for (const size of [1, 2, 3, 4, 5, 6, 7]) {
      const moov = box("moov", rawHeader(size, "trak"), Buffer.alloc(16));
      assert.throws(() => parseMoovBox(moov, 0), InvalidBoxError, `size ${size}`);
    }
    // A partial child header
    assert.throws(() => parseMoovBox(box("moov", "abc"), 0), InvalidBoxError);
  });

  it("rejects boxes that do not fit in the buffer (bug 5)", () => {
    const moov = box("moov", box("mvhd"));
    assert.throws(() => parseMoovBox(moov.subarray(0, 10), 0), RangeError);
    assert.throws(() => parseMoovBox(moov, 0, moov.length + 1), RangeError);
    assert.throws(() => parseMoofBox(moov, 0), InvalidBoxError);
  });
});

describe("parseMdatBox", () => {
  it("returns where the data starts for a regular header", () => {
    const data = Buffer.concat([box("free"), box("mdat", "0123456789")]);
    assert.deepEqual(parseMdatBox(data, 8, 18), { type: "mdat", dataStart: 16, dataSize: 10 });
  });

  it("accounts for the 16-byte header of a largesize box (bug 3)", () => {
    const data = Buffer.concat([box("free"), largeBox("mdat", "0123456789")]);
    assert.deepEqual(parseMdatBox(data, 8), { type: "mdat", dataStart: 24, dataSize: 10 });
  });

  it("supports a size 0 box (bug 4)", () => {
    const data = zeroSizeBox("mdat", "0123");
    assert.deepEqual(parseMdatBox(data, 0), { type: "mdat", dataStart: 8, dataSize: 4 });
  });

  it("rejects malformed boxes", () => {
    assert.throws(() => parseMdatBox(rawHeader(4, "mdat"), 0), InvalidBoxError);
    assert.throws(() => parseMdatBox(box("mdat", "abc"), 0, 4), InvalidBoxError);
    assert.throws(() => parseMdatBox(box("mdat", "abc"), 0, 100), RangeError);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Buffer as LibBuffer, buildFile, parse } from "../dist/index.js";
import {
  REST_BOX_USER_TYPE,
  box,
  fragment,
  ftyp,
  largeBox,
  moov,
  rawHeader,
  syntheticFile,
  uuidBox,
  zeroSizeBox,
} from "./helpers.ts";

const types = (chunks: { type: string }[]): string[] => chunks.map((chunk) => chunk.type);

describe("parse", () => {
  it("parses a complete fragmented file", () => {
    const { file, header, fragments } = syntheticFile(3);
    const parsed = parse(file);
    assert.ok(parsed.ftyp?.equals(ftyp()));
    assert.ok(parsed.moov?.equals(moov()));
    assert.deepEqual(types(parsed.chunks), ["moof", "mdat", "moof", "mdat", "moof", "mdat"]);
    assert.ok(LibBuffer.concat([header, ...fragments]).equals(file));
    assert.equal(parsed.rest, null);
    assert.equal(parsed.invalid, null);
  });

  it("returns Buffers from the library's Buffer implementation", () => {
    const parsed = parse(new Uint8Array(syntheticFile(1).file));
    assert.ok(parsed.ftyp instanceof LibBuffer);
    assert.ok(parsed.chunks[0].data instanceof LibBuffer);
  });

  it("keeps unknown top-level boxes in order (bug 6)", () => {
    const { moof, mdat } = fragment(1, Buffer.from("samples"));
    const file = Buffer.concat([
      ftyp(),
      moov(),
      box("styp", "msdh"),
      box("sidx", "index"),
      box("emsg", "event"),
      moof,
      mdat,
      box("free", "padding"),
      box("skip"),
      box("mfra", "random access"),
    ]);
    const parsed = parse(file);
    assert.deepEqual(types(parsed.chunks), [
      "styp",
      "sidx",
      "emsg",
      "moof",
      "mdat",
      "free",
      "skip",
      "mfra",
    ]);
  });

  it("keeps additional ftyp/moov boxes as chunks", () => {
    const { file } = syntheticFile(1);
    const parsed = parse(Buffer.concat([file, file]));
    assert.deepEqual(types(parsed.chunks), ["moof", "mdat", "ftyp", "moov", "moof", "mdat"]);
  });

  it("puts a truncated trailing box in rest, at every truncation point (bug 5)", () => {
    const { file, header } = syntheticFile(3);
    for (let end = header.length; end <= file.length; end++) {
      const parsed = parse(file.subarray(0, end));
      assert.equal(parsed.invalid, null, `end=${end}`);
      const rebuilt = Buffer.concat([
        ...parsed.chunks.map((c) => c.data),
        parsed.rest ?? Buffer.alloc(0),
      ]);
      assert.ok(rebuilt.equals(file.subarray(header.length, end)), `end=${end}`);
      // Only the last, incomplete, box is in rest
      assert.ok((parsed.rest?.length ?? 0) < 130, `end=${end}`);
    }
  });

  it("handles fewer than 8 (or 16 for largesize) trailing bytes (bug 5)", () => {
    const base = Buffer.concat([ftyp(), moov()]);
    for (const tail of [
      Buffer.from([0]),
      Buffer.from([0, 0, 0, 1, 0x6d]),
      largeBox("mdat").subarray(0, 12),
    ]) {
      const parsed = parse(Buffer.concat([base, tail]));
      assert.ok(parsed.rest?.equals(tail));
    }
  });

  it("does not loop forever on a size 0 box (bug 4)", { timeout: 2000 }, () => {
    const { moof } = fragment(1, Buffer.alloc(0));
    const file = Buffer.concat([ftyp(), moov(), moof, zeroSizeBox("mdat", "until the end")]);
    const parsed = parse(file);
    assert.deepEqual(types(parsed.chunks), ["moof", "mdat"]);
    assert.equal(parsed.chunks[1].data.length, 21);
    // The size field is set in the returned data
    assert.equal(parsed.chunks[1].data.readUInt32BE(0), 21);
    assert.equal(file.readUInt32BE(file.length - 21), 0);
    assert.equal(parsed.rest, null);
  });

  it("parses a largesize mdat (bug 3)", () => {
    const { moof, mdat } = fragment(1, Buffer.from("large samples"), { mdatType: "large" });
    const parsed = parse(Buffer.concat([ftyp(), moov(), moof, mdat]));
    assert.deepEqual(types(parsed.chunks), ["moof", "mdat"]);
    assert.ok(parsed.chunks[1].data.equals(mdat));
  });

  it("puts the data after a malformed box in invalid (bug 4)", () => {
    for (const size of [1, 2, 3, 4, 5, 6, 7]) {
      // With a size of 1, the 64-bit largesize that follows is 0.
      const malformed = Buffer.concat([rawHeader(size, "mdat"), Buffer.alloc(8)]);
      const parsed = parse(Buffer.concat([ftyp(), moov(), malformed]));
      assert.ok(parsed.invalid?.equals(malformed), `size ${size}`);
      assert.equal(parsed.rest, null);
    }
  });

  it("reads the content of a trailing rest box written by fix() as rest", () => {
    const pending = Buffer.from("incomplete moof");
    const parsed = parse(Buffer.concat([ftyp(), moov(), uuidBox(REST_BOX_USER_TYPE, pending)]));
    assert.ok(parsed.rest?.equals(pending));
    assert.deepEqual(parsed.chunks, []);
  });

  it("ignores rest boxes that are not at the very end, keeps other uuid boxes", () => {
    const { file } = syntheticFile(1);
    const other = uuidBox("00112233445566778899aabbccddeeff", "x");
    const parsed = parse(
      Buffer.concat([
        file,
        uuidBox(REST_BOX_USER_TYPE, "stale"),
        other,
        box("moof").subarray(0, 4),
      ]),
    );
    assert.deepEqual(types(parsed.chunks), ["moof", "mdat", "uuid"]);
    assert.ok(parsed.chunks[2].data.equals(other));
    assert.equal(parsed.rest?.length, 4);
  });
});

describe("buildFile", () => {
  it("throws without ftyp/moov", () => {
    assert.throws(() => buildFile({ ftyp: null, moov: null, chunks: [], rest: null }), {
      message: "Missing required boxes",
    });
  });

  it("uses the context ftyp/moov", () => {
    const { header, fragments } = syntheticFile(1);
    const parsed = parse(fragments[0]);
    const { filedata, rest } = buildFile(parsed, parse(header));
    assert.ok(filedata.equals(Buffer.concat([header, fragments[0]])));
    assert.equal(rest.length, 0);
  });

  it("keeps a leading orphan mdat instead of dropping everything (bug 1)", () => {
    const { header, fragments } = syntheticFile(2);
    const orphan = box("mdat", "orphan");
    const { filedata, rest } = buildFile(
      parse(Buffer.concat([orphan, ...fragments])),
      parse(header),
    );
    assert.ok(filedata.equals(Buffer.concat([header, orphan, ...fragments])));
    assert.equal(rest.length, 0);
  });

  it("moves a trailing moof without its mdat to rest", () => {
    const { file, fragments } = syntheticFile(2);
    const { moof, mdat } = fragment(3, Buffer.from("third"));
    const partial = Buffer.concat([file, moof, mdat.subarray(0, 5)]);
    const { filedata, rest } = buildFile(parse(partial));
    assert.ok(filedata.equals(file));
    assert.ok(rest.equals(Buffer.concat([moof, mdat.subarray(0, 5)])));
    assert.equal(fragments.length, 2);
  });

  it("drops extra ftyp/moov and mfra boxes, keeps other boxes", () => {
    const { file, header, fragments } = syntheticFile(1);
    const emsg = box("emsg", "e");
    const { filedata } = buildFile(parse(Buffer.concat([file, header, emsg, box("mfra")])));
    assert.ok(filedata.equals(Buffer.concat([header, fragments[0], emsg])));
  });
});

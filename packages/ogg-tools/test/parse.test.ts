import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse } from "../dist/index.js";
import {
  FLAG_BOS,
  FLAG_CONTINUED,
  FLAG_EOS,
  NO_GRANULE,
  buildPage,
  firefoxChunks,
  loadFixture,
  opusHead,
  opusStream,
  opusTags,
  packetLacing,
} from "./helpers/ogg.ts";

const bytes = (...values: number[]) => Buffer.from(values);

describe("parse", () => {
  it("returns an empty result for an empty buffer", () => {
    const parsed = parse(Buffer.alloc(0));
    assert.deepEqual(parsed.pages, []);
    assert.equal(parsed.rest.length, 0);
    assert.equal(parsed.isIncomplete, false);
    assert.deepEqual(parsed.skipped, []);
  });

  it("exposes the page header fields", () => {
    const body = Buffer.alloc(300, 7);
    const page = buildPage({
      flags: FLAG_CONTINUED | FLAG_EOS,
      granule: 0x1_0000_0001n,
      serial: 0xfedcba98,
      sequence: 0x89abcdef,
      body,
    });
    const [parsed] = parse(page).pages;
    assert.equal(parsed.offset, 0);
    assert.equal(parsed.length, page.length);
    assert.equal(parsed.headerType, FLAG_CONTINUED | FLAG_EOS);
    assert.equal(parsed.granulePosition, 0x1_0000_0001n);
    assert.equal(parsed.serialNumber, 0xfedcba98);
    assert.equal(parsed.sequenceNumber, 0x89abcdef);
    assert.equal(parsed.checksum, page.readUInt32LE(22));
    assert.deepEqual(parsed.segmentTable, [255, 45]);
    assert.deepEqual(parsed.content, page);
  });

  it("reads -1 granule positions as -1n", () => {
    const page = buildPage({ granule: NO_GRANULE, lacing: [255], body: Buffer.alloc(255) });
    assert.equal(parse(page).pages[0].granulePosition, -1n);
  });

  it("detects Opus header pages (OpusTags spanning several pages)", () => {
    const stream = opusStream({ tagsPadding: 1000, tagsMaxSegments: 2 });
    assert.equal(stream.headerPages.length, 4);
    const { pages } = parse(stream.data);
    assert.deepEqual(
      pages.slice(0, 5).map((page) => [page.type, page.isMetadata]),
      [
        ["Opus Head", true],
        ["Opus Tags", true],
        ["Opus Tags", true],
        ["Opus Tags", true],
        ["Unknown", false],
      ],
    );
    assert.ok(pages.slice(4).every((page) => !page.isMetadata));
  });

  it("detects header pages by signature when the BOS page is missing", () => {
    const tags = buildPage({ sequence: 1, body: opusTags() });
    const audio = buildPage({ sequence: 2, granule: 960n, body: bytes(0xf8, 1, 2, 3) });
    const { pages } = parse(Buffer.concat([tags, audio]));
    assert.deepEqual(
      pages.map((page) => page.type),
      ["Opus Tags", "Unknown"],
    );
  });

  it("detects Vorbis and Theora header types", () => {
    const vorbis = buildPage({ flags: FLAG_BOS, serial: 1, body: Buffer.from("\x01vorbis....") });
    const theora = buildPage({
      flags: FLAG_BOS,
      serial: 2,
      body: Buffer.from("\x80theora....", "latin1"),
    });
    const { pages } = parse(Buffer.concat([vorbis, theora]));
    assert.deepEqual(
      pages.map((page) => page.type),
      ["Vorbis Identification Header", "Theora Identification Header"],
    );
  });

  it("parses the real fixtures without any skipped byte", () => {
    for (const data of [loadFixture("ffmpeg-sine.ogg"), Buffer.concat(firefoxChunks())]) {
      const parsed = parse(data);
      assert.deepEqual(parsed.skipped, []);
      assert.equal(parsed.rest.length, 0);
      assert.equal(parsed.isIncomplete, false);
      assert.deepEqual(
        parsed.pages.map((page) => page.sequenceNumber),
        parsed.pages.map((_, i) => i),
      );
      assert.equal(parsed.pages[0].type, "Opus Head");
      assert.equal(parsed.pages[1].type, "Opus Tags");
      assert.ok(parsed.pages.slice(2).every((page) => !page.isMetadata));
      assert.equal(parsed.pages.at(-1)?.headerType, FLAG_EOS);
    }
  });

  describe("incomplete data", () => {
    const page = buildPage({ sequence: 3, body: Buffer.alloc(600, 1) });

    it("keeps a page truncated inside the fixed header in rest", () => {
      const parsed = parse(page.subarray(0, 20));
      assert.equal(parsed.pages.length, 0);
      assert.equal(parsed.isIncomplete, true);
      assert.deepEqual(parsed.rest, page.subarray(0, 20));
      assert.deepEqual(parsed.skipped, []);
    });

    // Regression: the page size used to be NaN, a page of length NaN was
    // returned and rest was the whole buffer.
    it("keeps a page truncated inside the segment table in rest", () => {
      const data = Buffer.concat([page, page.subarray(0, 28)]);
      const parsed = parse(data);
      assert.equal(parsed.pages.length, 1);
      assert.equal(parsed.pages[0].length, page.length);
      assert.ok(parsed.pages.every((p) => Number.isInteger(p.length)));
      assert.equal(parsed.isIncomplete, true);
      assert.deepEqual(parsed.rest, page.subarray(0, 28));
    });

    it("keeps a page truncated inside its body in rest", () => {
      const data = Buffer.concat([page, page.subarray(0, page.length - 1)]);
      const parsed = parse(data);
      assert.equal(parsed.pages.length, 1);
      assert.equal(parsed.rest.length, page.length - 1);
    });

    it("keeps a trailing prefix of the capture pattern in rest", () => {
      for (const tail of ["O", "Og", "Ogg"]) {
        const parsed = parse(Buffer.concat([page, Buffer.from(tail)]));
        assert.equal(parsed.pages.length, 1);
        assert.equal(parsed.rest.toString(), tail);
        assert.equal(parsed.isIncomplete, true);
        assert.deepEqual(parsed.skipped, []);
      }
    });

    it("does not need the fixed header to be complete to reject a wrong version", () => {
      const parsed = parse(Buffer.from("OggS\x01\x00\x00", "latin1"));
      assert.equal(parsed.rest.length, 0);
      assert.deepEqual(parsed.skipped, [{ offset: 0, length: 7, reason: "unsupported-version" }]);
    });
  });

  describe("invalid data", () => {
    const pages = [0, 1, 2].map((sequence) =>
      buildPage({
        sequence,
        granule: BigInt(sequence),
        body: Buffer.alloc(100 + sequence, sequence),
      }),
    );

    // Regression: one stray byte used to stop parsing, the rest was silently
    // returned in `rest`.
    it("resynchronizes after stray bytes between pages", () => {
      const data = Buffer.concat([pages[0], bytes(1, 2, 3), pages[1], bytes(0x4f), pages[2]]);
      const parsed = parse(data);
      assert.deepEqual(
        parsed.pages.map((page) => page.sequenceNumber),
        [0, 1, 2],
      );
      assert.deepEqual(parsed.skipped, [
        { offset: pages[0].length, length: 3, reason: "invalid-capture-pattern" },
        {
          offset: pages[0].length + 3 + pages[1].length,
          length: 1,
          reason: "invalid-capture-pattern",
        },
      ]);
      assert.equal(parsed.rest.length, 0);
      assert.equal(parsed.isIncomplete, false);
    });

    it("skips leading garbage", () => {
      const parsed = parse(Buffer.concat([Buffer.from("garbage"), pages[0]]));
      assert.equal(parsed.pages.length, 1);
      assert.equal(parsed.pages[0].offset, 7);
      assert.deepEqual(parsed.skipped, [
        { offset: 0, length: 7, reason: "invalid-capture-pattern" },
      ]);
    });

    it("skips trailing garbage (no rest)", () => {
      const parsed = parse(Buffer.concat([pages[0], Buffer.from("garbage")]));
      assert.equal(parsed.pages.length, 1);
      assert.equal(parsed.rest.length, 0);
      assert.equal(parsed.isIncomplete, false);
      assert.deepEqual(parsed.skipped, [
        { offset: pages[0].length, length: 7, reason: "invalid-capture-pattern" },
      ]);
    });

    it("rejects pages with a bad CRC", () => {
      const bad = buildPage({ sequence: 1, body: Buffer.alloc(50), badCrc: true });
      const parsed = parse(Buffer.concat([pages[0], bad, pages[2]]));
      assert.deepEqual(
        parsed.pages.map((page) => page.sequenceNumber),
        [0, 2],
      );
      assert.deepEqual(parsed.skipped, [
        { offset: pages[0].length, length: bad.length, reason: "crc-mismatch" },
      ]);
    });

    it("rejects a page with a single corrupted byte", () => {
      const corrupted = Buffer.from(pages[1]);
      corrupted[corrupted.length - 10] ^= 0xff;
      const parsed = parse(Buffer.concat([pages[0], corrupted, pages[2]]));
      assert.deepEqual(
        parsed.pages.map((page) => page.sequenceNumber),
        [0, 2],
      );
      assert.equal(parsed.skipped[0].reason, "crc-mismatch");
    });

    it("rejects pages with an unsupported version", () => {
      const bad = buildPage({ sequence: 1, body: Buffer.alloc(50), version: 1 });
      const parsed = parse(Buffer.concat([pages[0], bad, pages[2]]));
      assert.deepEqual(
        parsed.pages.map((page) => page.sequenceNumber),
        [0, 2],
      );
      assert.deepEqual(parsed.skipped, [
        { offset: pages[0].length, length: bad.length, reason: "unsupported-version" },
      ]);
    });

    it("finds a capture pattern inside a corrupted page", () => {
      // A bad CRC page whose body contains a valid page.
      const inner = pages[1];
      const outer = buildPage({ body: Buffer.concat([bytes(1, 2), inner]), badCrc: true });
      const parsed = parse(outer);
      assert.deepEqual(
        parsed.pages.map((page) => page.sequenceNumber),
        [1],
      );
      assert.equal(parsed.skipped[0].reason, "crc-mismatch");
    });
  });

  describe("zero-segment pages", () => {
    it("parses a final page without segments (27 bytes)", () => {
      const head = buildPage({ flags: FLAG_BOS, body: opusHead() });
      const empty = buildPage({ flags: FLAG_EOS, sequence: 1, lacing: [] });
      assert.equal(empty.length, 27);
      const parsed = parse(Buffer.concat([head, empty]));
      assert.equal(parsed.pages.length, 2);
      assert.equal(parsed.pages[1].length, 27);
      assert.deepEqual(parsed.pages[1].segmentTable, []);
      assert.equal(parsed.rest.length, 0);
    });

    it("parses a buffer made of a single empty page", () => {
      const parsed = parse(buildPage({ lacing: [] }));
      assert.equal(parsed.pages.length, 1);
      assert.equal(parsed.isIncomplete, false);
    });
  });

  it("handles packets spanning pages (lacing values of 255)", () => {
    const body = Buffer.alloc(255 * 3, 9);
    const first = buildPage({
      lacing: packetLacing(255 * 2, false),
      body: body.subarray(0, 510),
      granule: NO_GRANULE,
    });
    const second = buildPage({
      flags: FLAG_CONTINUED,
      sequence: 1,
      lacing: [255, 0],
      body: body.subarray(510),
    });
    const parsed = parse(Buffer.concat([first, second]));
    assert.equal(parsed.pages.length, 2);
    assert.deepEqual(parsed.pages[0].segmentTable, [255, 255]);
    assert.deepEqual(parsed.pages[1].segmentTable, [255, 0]);
    assert.equal(parsed.pages[1].headerType, FLAG_CONTINUED);
  });
});

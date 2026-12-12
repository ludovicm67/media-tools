import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildFile, fix, parse } from "../dist/index.js";
import { assertChain, assertStandaloneOutput, chainFix } from "./helpers/chain.ts";
import {
  FLAG_BOS,
  FLAG_CONTINUED,
  FLAG_EOS,
  NO_GRANULE,
  buildPage,
  opusHead,
  opusStream,
  opusTags,
  paginate,
  readOpus,
  readPages,
  splitAt,
} from "./helpers/ogg.ts";

/** Offset of the end of page `index` (exclusive) in `stream.data`. */
const pageEnd = (pages: Buffer[], index: number): number =>
  pages.slice(0, index + 1).reduce((total, page) => total + page.length, 0);

describe("fix", () => {
  const stream = opusStream({ packets: 60, maxSegments: 10 });
  const headersEnd = pageEnd(stream.pages, stream.headerPages.length - 1);
  // Packets do not span pages here.
  const simple = opusStream({ packets: 60, maxSegments: 4, packetSize: (i) => 50 + i });

  // Regression: the incomplete trailing page of the previous chunk was written
  // twice (once truncated, once completed), so the output contained a page
  // failing the CRC check right after the header pages.
  it("does not duplicate the incomplete page of the previous chunk", () => {
    const cut = pageEnd(stream.pages, 4) + 20; // inside the 6th page
    const [first, second] = splitAt(stream.data, [cut]);
    const output = fix(first, second);
    const { pages, end } = readPages(output);
    assert.equal(end, output.length);
    assert.ok(pages.every((page) => page.crcOk));
    assert.equal(pages.length, stream.headerPages.length + stream.pages.length - 5);
    assertStandaloneOutput(output, stream.data, "output");
  });

  it("buildFile does not insert the context rest", () => {
    const cut = pageEnd(stream.pages, 4) + 20;
    const [first, second] = splitAt(stream.data, [cut]);
    const context = parse(first);
    const data = parse(Buffer.concat([context.rest, second]));
    const { filedata, rest } = buildFile(data, context);
    assert.equal(rest.length, 0);
    const { pages, end } = readPages(filedata);
    assert.equal(end, filedata.length);
    assert.ok(pages.every((page) => page.crcOk));
    assert.equal(pages.length, stream.headerPages.length + stream.pages.length - 5);
  });

  // Regression: the incomplete trailing page of the broken chunk was dropped,
  // so the next chunk of the chain started in the middle of a page.
  it("keeps the incomplete trailing page so that the next call can complete it", () => {
    const cuts = [pageEnd(stream.pages, 3) + 7, pageEnd(stream.pages, 6) + 30];
    const chunks = splitAt(stream.data, cuts);
    const [, middle] = chainFix(chunks);
    const partial = stream.pages[7].subarray(0, 30);
    assert.ok(middle.subarray(middle.length - 30).equals(partial));
    assertChain(stream.data, chunks);
  });

  it("starts with the header pages of the previous chunk, even when it is a fix output", () => {
    const chunks = splitAt(stream.data, [
      pageEnd(stream.pages, 3),
      pageEnd(stream.pages, 5),
      pageEnd(stream.pages, 8),
    ]);
    const outputs = chainFix(chunks);
    for (const output of outputs.slice(1)) {
      assert.ok(output.subarray(0, headersEnd).equals(stream.data.subarray(0, headersEnd)));
    }
  });

  // Regression: page sequence numbers jumped after the header pages (libogg
  // reports a hole) and the granule positions did not start at 0, so players
  // reported wrong durations.
  it("renumbers pages, recomputes CRCs and rebases Opus granule positions", () => {
    // The output pages are the original ones.
    const cut = pageEnd(simple.pages, 9);
    const [first, second] = splitAt(simple.data, [cut]);
    const output = fix(first, second);
    const { pages } = readPages(output);
    assert.deepEqual(
      pages.map((page) => page.sequence),
      pages.map((_, i) => i),
    );
    assert.ok(pages.every((page) => page.crcOk));

    const original = readPages(simple.data).pages.slice(10);
    const fixed = pages.slice(simple.headerPages.length);
    assert.equal(fixed.length, original.length);
    const firstGranule = original.find((page) => page.granule !== NO_GRANULE)!.granule;
    const shift = firstGranule - fixed.find((page) => page.granule !== NO_GRANULE)!.granule;
    assert.ok(shift > 0n);
    fixed.forEach((page, i) => {
      assert.equal(page.flags, original[i].flags);
      assert.deepEqual(page.lacing, original[i].lacing);
      assert.ok(page.body.equals(original[i].body));
      assert.equal(
        page.granule,
        original[i].granule === NO_GRANULE ? NO_GRANULE : original[i].granule - shift,
      );
    });
    assert.equal(fixed.at(-1)!.flags & FLAG_EOS, FLAG_EOS);
    assertStandaloneOutput(output, simple.data, "output");
  });

  describe("packets spanning pages", () => {
    const spanning = opusStream({ packets: 30, maxSegments: 3, packetSize: (i) => 300 + i * 41 });
    const continuedPages = readPages(spanning.data)
      .pages.map((page, index) => ({ page, index }))
      .filter(({ page }) => page.flags & FLAG_CONTINUED);

    it("has continued pages in the synthetic stream", () => {
      assert.ok(continuedPages.length > 5);
    });

    it("carries over the beginning of a packet started in the previous chunk", () => {
      const { index } = continuedPages[2];
      const [first, second] = splitAt(spanning.data, [pageEnd(spanning.pages, index - 1)]);
      const output = fix(first, second);
      const { pages } = readPages(output);
      const carry = pages[spanning.headerPages.length];
      assert.equal(carry.flags, 0);
      assert.equal(carry.granule, NO_GRANULE);
      assert.ok(carry.lacing.every((value) => value === 255));
      assert.equal(pages[spanning.headerPages.length + 1].flags & FLAG_CONTINUED, FLAG_CONTINUED);
      assertChain(spanning.data, [first, second]);
    });

    it("never loses nor duplicates a packet, whatever the page boundary", () => {
      for (let index = spanning.headerPages.length; index < spanning.pages.length; index++) {
        const chunks = splitAt(spanning.data, [pageEnd(spanning.pages, index - 1)]);
        assertChain(spanning.data, chunks, `cut before page ${index}`);
      }
    });

    it("carries over a packet spanning many pages, split over several chunks", () => {
      const big = opusStream({
        packets: 4,
        maxSegments: 255,
        packetSize: (i) => (i === 1 ? 200_000 : 100),
      });
      assert.ok(big.pages.length >= 5);
      const cuts = big.pages.map((_, i) => pageEnd(big.pages, i));
      assertChain(big.data, splitAt(big.data, cuts), "every page");
      assertChain(big.data, splitAt(big.data, [cuts[2], cuts[3] + 1000]), "two chunks");
      // A carried fragment bigger than 255 segments needs several carry pages.
      const [, output] = chainFix(splitAt(big.data, [cuts[4]]));
      const carry = readPages(output).pages.slice(2, 5);
      assert.deepEqual(
        carry.map((page) => [page.flags, page.granule]),
        [
          [0, NO_GRANULE],
          [FLAG_CONTINUED, NO_GRANULE],
          [FLAG_CONTINUED, NO_GRANULE],
        ],
      );
    });

    it("drops the end of a packet whose beginning is unknown", () => {
      const { index } = continuedPages[1];
      const orphan = Buffer.concat(spanning.pages.slice(index));
      const headers = Buffer.concat(spanning.headerPages);
      const output = fix(headers, orphan);
      const fixed = readOpus(output);
      assertStandaloneOutput(output, spanning.data, "output");
      const expected = readOpus(Buffer.concat([headers, orphan])).audioPackets;
      assert.deepEqual(
        fixed.audioPackets.map((packet) => packet.data),
        expected.map((packet) => packet.data),
      );
      assert.ok(expected.length > 0);
    });

    it("drops a whole page holding only the end of an unknown packet", () => {
      const pages = paginate([Buffer.alloc(255 * 4, 1), Buffer.alloc(10, 2)], {
        maxSegments: 2,
        firstSequence: 2,
      });
      assert.equal(pages.length, 3);
      const output = fix(Buffer.concat(stream.headerPages), Buffer.concat(pages.slice(1)));
      const fixed = readPages(output).pages;
      // The middle page only holds 255-byte segments of the unknown packet.
      assert.equal(fixed.length, stream.headerPages.length + 1);
      assert.deepEqual(
        readOpus(output).audioPackets.map((packet) => packet.data),
        [Buffer.alloc(10, 2)],
      );
    });
  });

  it("completes the header pages when the first chunk ends inside them", () => {
    const tagged = opusStream({ packets: 10, tagsPadding: 2000, tagsMaxSegments: 3 });
    const tagsEnd = pageEnd(tagged.pages, tagged.headerPages.length - 1);
    for (const cut of [10, 47, 60, 200, 600, tagsEnd - 1, tagsEnd]) {
      assertChain(tagged.data, splitAt(tagged.data, [cut]), `cut at ${cut}`);
      assertChain(tagged.data, splitAt(tagged.data, [cut, cut + 300]), `cuts at ${cut}, +300`);
    }
  });

  it("returns a broken chunk starting a new logical stream unchanged", () => {
    const other = opusStream({ packets: 5, serial: 42 });
    const output = fix(stream.data, other.data);
    assert.ok(output.equals(other.data));
  });

  it("keeps a new logical stream that starts in the middle of the broken chunk", () => {
    const other = opusStream({ packets: 5, serial: 42 });
    const cut = pageEnd(stream.pages, 9);
    const output = fix(
      stream.data.subarray(0, cut),
      Buffer.concat([stream.data.subarray(cut), other.data]),
    );
    assert.ok(output.subarray(output.length - other.data.length).equals(other.data));
    assertStandaloneOutput(
      output.subarray(0, output.length - other.data.length),
      stream.data,
      "first stream",
    );
  });

  it("drops pages of other logical streams", () => {
    const cut = pageEnd(simple.pages, 9);
    const foreign = buildPage({ serial: 99, sequence: 5, body: Buffer.alloc(30) });
    const broken = Buffer.concat([simple.pages[10], foreign, ...simple.pages.slice(11)]);
    const output = fix(simple.data.subarray(0, cut), broken);
    assertStandaloneOutput(output, simple.data, "output");
    assert.equal(
      readPages(output).pages.length,
      simple.pages.length - 10 + simple.headerPages.length,
    );
  });

  it("drops duplicate header pages found in the broken chunk", () => {
    const cut = pageEnd(stream.pages, 9);
    const tags = buildPage({ serial: 0x1234abcd, sequence: 1, body: opusTags() });
    const output = fix(
      stream.data.subarray(0, cut),
      Buffer.concat([tags, stream.data.subarray(cut)]),
    );
    assertStandaloneOutput(output, stream.data, "output");
  });

  it("throws when there are no header pages", () => {
    const cut = pageEnd(stream.pages, 9);
    const audio = stream.data.subarray(headersEnd, cut);
    assert.throws(() => fix(audio, stream.data.subarray(cut)), {
      message: "Missing metadata pages",
    });
    assert.throws(() => fix(Buffer.alloc(0), Buffer.alloc(0)), {
      message: "Missing metadata pages",
    });
  });

  it("returns the header pages and the pending bytes for a tiny broken chunk", () => {
    const cut = pageEnd(simple.pages, 9);
    const output = fix(simple.data.subarray(0, cut), simple.data.subarray(cut, cut + 10));
    assert.ok(
      output.equals(Buffer.concat([...simple.headerPages, simple.data.subarray(cut, cut + 10)])),
    );
  });

  it("does not rebase granule positions of non Opus streams", () => {
    const serial = 7;
    const vorbisHeaders = [
      buildPage({
        flags: FLAG_BOS,
        serial,
        sequence: 0,
        body: Buffer.from("\x01vorbis-identification"),
      }),
      ...paginate([Buffer.from("\x03vorbis-comment"), Buffer.from("\x05vorbis-setup")], {
        serial,
        firstSequence: 1,
        samplesPerPacket: 0,
      }),
    ];
    const audio = paginate(
      Array.from({ length: 20 }, (_, i) => Buffer.alloc(100 + i, i)),
      { serial, firstSequence: 2, maxSegments: 4, granuleStart: 1000n, samplesPerPacket: 256 },
    );
    const output = fix(
      Buffer.concat([...vorbisHeaders, ...audio.slice(0, 2)]),
      Buffer.concat(audio.slice(2)),
    );
    const { pages } = readPages(output);
    assert.equal(pages.length, 2 + audio.length - 2);
    assert.deepEqual(
      pages.map((page) => page.sequence),
      pages.map((_, i) => i),
    );
    assert.deepEqual(
      pages.slice(2).map((page) => page.granule),
      readPages(Buffer.concat(audio.slice(2))).pages.map((page) => page.granule),
    );
  });

  it("logs dropped data in debug mode only", (t) => {
    const debug = t.mock.method(console, "debug", () => {});
    const cut = pageEnd(stream.pages, 9);
    const broken = Buffer.concat([Buffer.from("garbage"), stream.data.subarray(cut, -5)]);
    const quiet = fix(stream.data.subarray(0, cut), broken);
    assert.equal(debug.mock.callCount(), 0);
    const verbose = fix(stream.data.subarray(0, cut), broken, { debug: true });
    assert.ok(verbose.equals(quiet));
    const messages = debug.mock.calls.map((call) => call.arguments.join(" "));
    assert.ok(messages.some((message) => message.includes("invalid-capture-pattern")));
    assert.ok(messages.some((message) => message.includes("incomplete page")));
  });

  it("accepts an OpusHead-only previous chunk", () => {
    const head = buildPage({ flags: FLAG_BOS, serial: 0x1234abcd, body: opusHead() });
    const output = fix(head, stream.data.subarray(head.length));
    assertStandaloneOutput(output, stream.data, "output");
  });
});

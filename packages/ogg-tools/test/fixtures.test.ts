/**
 * Property-style tests on real recordings (see test/fixtures/generate-fixtures.ts):
 * the recordings are split at many offsets, `fix` is chained over the chunks and
 * every output must be a valid standalone Ogg Opus stream, with every audio packet
 * of the recording appearing exactly once across the chain.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertChain } from "./helpers/chain.ts";
import {
  FLAG_BOS,
  firefoxChunks,
  loadFixture,
  random,
  readOpus,
  readPages,
  repaginate,
  splitAt,
} from "./helpers/ogg.ts";

const TIMEOUT = 120_000;

const recordings: [string, Buffer][] = [
  ["firefox", Buffer.concat(firefoxChunks())],
  ["ffmpeg", loadFixture("ffmpeg-sine.ogg")],
  ["ffmpeg repaginated (spanning packets)", repaginate(loadFixture("ffmpeg-sine.ogg"), 3)],
  ["firefox repaginated (spanning packets)", repaginate(Buffer.concat(firefoxChunks()), 5)],
];

describe("real recordings", { timeout: TIMEOUT }, () => {
  it("are valid Ogg Opus streams", () => {
    for (const [name, data] of recordings) {
      const { read, headerPackets, audioPackets } = readOpus(data);
      assert.equal(read.end, data.length, name);
      assert.ok(
        read.pages.every((page) => page.crcOk),
        name,
      );
      assert.equal(read.pages[0].flags, FLAG_BOS, name);
      assert.equal(headerPackets[0].data.toString("latin1", 0, 8), "OpusHead", name);
      assert.equal(headerPackets[1].data.toString("latin1", 0, 8), "OpusTags", name);
      assert.ok(audioPackets.length > 50, name);
    }
  });

  it("chains fix over the raw Firefox MediaRecorder chunks", () => {
    const chunks = firefoxChunks();
    assert.ok(chunks.length >= 3);
    const outputs = assertChain(Buffer.concat(chunks), chunks, "firefox chunks");
    // Firefox flushes whole pages: nothing is pending between chunks.
    for (const output of outputs) {
      assert.equal(readPages(output).end, output.length);
    }
  });

  for (const [name, data] of recordings) {
    describe(name, () => {
      const { pages } = readPages(data);
      const headersEnd = pages[2].offset;

      it("is split in two at every page boundary", () => {
        for (const page of pages.slice(1)) {
          assertChain(data, splitAt(data, [page.offset]), `cut at ${page.offset}`);
        }
      });

      it("is split in two at every offset of the header pages", () => {
        for (let cut = 1; cut <= headersEnd + 40; cut++) {
          assertChain(data, splitAt(data, [cut]), `cut at ${cut}`);
        }
      });

      it("is split inside fixed headers, segment tables and bodies of every page", () => {
        for (const page of pages) {
          const segmentTableEnd = 27 + page.lacing.length;
          for (const delta of [
            1,
            4,
            5,
            14,
            26,
            27,
            28,
            segmentTableEnd - 1,
            segmentTableEnd,
            segmentTableEnd + 1,
            Math.floor(page.length / 2),
            page.length - 1,
          ]) {
            const cut = page.offset + delta;
            assertChain(data, splitAt(data, [cut]), `cut at ${cut}`);
            assertChain(data, splitAt(data, [cut, cut + 700]), `cuts at ${cut}, +700`);
          }
        }
      });

      it("is split in fixed-size chunks", () => {
        for (const size of [100, 333, 1000, 4096, 5000]) {
          const cuts = Array.from({ length: Math.ceil(data.length / size) }, (_, i) => i * size);
          assertChain(data, splitAt(data, cuts), `chunks of ${size} bytes`);
        }
      });

      it("is split in random chunks", () => {
        const rand = random(1234);
        for (let iteration = 0; iteration < 60; iteration++) {
          const count = 1 + Math.floor(rand() * 12);
          const cuts = Array.from({ length: count }, () => Math.floor(rand() * data.length));
          assertChain(data, splitAt(data, cuts), `random cuts ${cuts.join(",")}`);
        }
      });
    });
  }
});

/**
 * Tests of `merge`, with the real MediaRecorder recordings committed as fixtures of the format
 * packages (and a synthetic Ogg stream whose packets span several pages).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Buffer, MediaTypes, createFixer, fix, merge, mp4, ogg, webm } from "../dist/index.js";
import { opusStream } from "../../ogg-tools/test/helpers/ogg.ts";
import {
  concat,
  mp4Chunks,
  oggChunks,
  prng,
  randomCuts,
  splitAt,
  webmRecording,
} from "./helpers/fixtures.ts";

/** The non-empty outputs of `createFixer` for the given raw chunks. */
const fixerOutputs = (chunks: Uint8Array[]): Uint8Array[] => {
  const fixer = createFixer();
  return chunks.map((chunk) => fixer.push(chunk)).filter((output) => output.length > 0);
};

/** The outputs of chained `fix` calls, starting with the first raw chunk. */
const fixOutputs = (chunks: Uint8Array[]): Uint8Array[] => {
  const outputs = [chunks[0]];
  for (const chunk of chunks.slice(1)) {
    outputs.push(fix(outputs[outputs.length - 1], chunk));
  }
  return outputs;
};

const equal = (actual: Uint8Array, expected: Uint8Array, message?: string): void =>
  assert.ok(Buffer.from(actual).equals(Buffer.from(expected)), message);

/** Size of the header pages of an Ogg stream (`fix` needs them in its first input). */
const oggHeaderSize = (data: Uint8Array): number =>
  ogg
    .parse(data)
    .pages.filter((page) => page.isMetadata)
    .reduce((sum, page) => sum + page.length, 0);

/**
 * Check that a merged Ogg stream is the original: same pages, except that the granule position of
 * the last page may lose the end trimming (when it is the only page with a granule position of an
 * output, `fix` rebases it to the number of samples).
 */
const assertSameOgg = (merged: Uint8Array, original: Uint8Array, label: string): void => {
  const actual = ogg.parse(merged);
  const expected = ogg.parse(original).pages;
  assert.deepEqual(actual.skipped, [], label);
  assert.equal(actual.rest.length, 0, label);
  assert.equal(actual.pages.length, expected.length, label);
  for (const [i, page] of actual.pages.entries()) {
    const reference = expected[i];
    if (i < expected.length - 1 || page.granulePosition === reference.granulePosition) {
      equal(page.content, reference.content, `${label}: page ${i}`);
    } else {
      assert.ok(reference.headerType & 0x04, `${label}: only the last page can differ`);
      assert.ok(page.granulePosition > reference.granulePosition, label);
      assert.ok(page.granulePosition - reference.granulePosition < 5760n, label);
      equal(page.content.subarray(26), reference.content.subarray(26), `${label}: page ${i}`);
    }
  }
  // Every Ogg page passes the validation of `ogg.merge` (one stream, consecutive pages)
  ogg.merge([merged]);
};

const webmBlocks = (data: Uint8Array): { key: string; abs: number }[] => {
  const blocks: { key: string; abs: number }[] = [];
  let timecode = 0;
  for (const [kind, tag] of webm.decode(data).decoded) {
    if (kind === "tag" && tag.name === "Timecode") {
      timecode = Number(tag.value);
    } else if (kind === "tag" && tag.name === "SimpleBlock") {
      const payload = Buffer.from(tag.payload as Uint8Array).toString("hex");
      blocks.push({ key: `${tag.track}:${payload}`, abs: timecode + Number(tag.value) });
    }
  }
  const start = Math.min(...blocks.map((block) => block.abs));
  return blocks.map((block) => ({ ...block, abs: block.abs - start }));
};

const mp4Fragments = (data: Uint8Array): string[] =>
  mp4
    .parse(data)
    .chunks.filter((chunk) => chunk.type === "moof" || chunk.type === "mdat")
    .map((chunk) => chunk.data.toString("hex"));

describe("merge: raw chunks", () => {
  it("gives the concatenation of the chunks, for every format", () => {
    const recordings = [
      oggChunks(),
      mp4Chunks(),
      ...["chromium-audio", "chromium-av", "firefox-audio"].map(
        (name) => webmRecording(name as "chromium-av").chunks,
      ),
    ];
    for (const chunks of recordings) {
      const merged = merge(chunks);
      assert.ok(Buffer.isBuffer(merged));
      equal(merged, concat(chunks));
    }
  });

  it("ignores empty chunks", () => {
    const chunks = oggChunks();
    equal(
      merge([new Uint8Array(), chunks[0], new Uint8Array(), ...chunks.slice(1)]),
      concat(chunks),
    );
  });

  it("validates the chunks (Ogg)", () => {
    const chunks = oggChunks();
    assert.throws(() => merge([chunks[0], chunks[2]]), /Missing page\(s\) before chunk 2/);
  });
});

describe("merge: outputs of createFixer and fix", () => {
  it("Ogg: gives back the recording, page for page", () => {
    const chunks = oggChunks();
    equal(merge(fixerOutputs(chunks)), concat(chunks));
    equal(merge(fixOutputs(chunks)), concat(chunks));
  });

  it("Ogg: random chunk boundaries (incomplete pages)", () => {
    const random = prng(1);
    const file = concat(oggChunks());
    for (let run = 0; run < 40; run++) {
      const pieces = splitAt(file, randomCuts(random, oggHeaderSize(file) + 1, file.length));
      assertSameOgg(merge(fixerOutputs(pieces)), file, `createFixer, run ${run}`);
      assertSameOgg(merge(fixOutputs(pieces)), file, `fix, run ${run}`);
    }
  });

  it("Ogg: packets spanning pages (fix carries the beginning of a packet)", () => {
    const { data } = opusStream({ packets: 80, packetSize: (i) => 100 + ((i * 397) % 1500) });
    const random = prng(2);
    let carried = 0;
    for (let run = 0; run < 40; run++) {
      const pieces = splitAt(data, randomCuts(random, oggHeaderSize(data) + 1, data.length));
      const outputs = fixerOutputs(pieces);
      // Count the outputs that start with a page created by fix (granule -1, not continued)
      carried += outputs
        .slice(1)
        .filter((output) => ogg.parse(output).pages[2]?.granulePosition === -1n).length;
      assertSameOgg(merge(outputs), data, `run ${run}`);
    }
    assert.ok(carried > 10, `carried packets are tested (${carried})`);
  });

  it("Ogg: reports the incomplete trailing page of the last output", () => {
    const file = concat(oggChunks());
    const outputs = fixOutputs(splitAt(file.subarray(0, file.length - 100), [5000, 20000]));
    const warnings: string[] = [];
    const merged = merge(outputs, { onWarning: (message) => warnings.push(message) });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^dropping \d+ bytes of an incomplete trailing page$/);
    const pages = ogg.parse(merged).pages;
    equal(merged, file.subarray(0, merged.length));
    assert.equal(pages.length, ogg.parse(file).pages.length - 1);
  });

  it("Ogg: rejects separate recordings, mixes and invalid data", () => {
    const chunks = oggChunks();
    const outputs = fixerOutputs(chunks);
    assert.throws(() => merge([outputs[0], outputs[1], chunks[2]]), /Chunk 3 is a raw chunk/);
    const other = opusStream().data;
    assert.throws(
      () => merge([outputs[0], outputs[1], other]),
      /Chunk 3 does not belong to the same recording/,
    );
    const corrupted = Buffer.from(outputs[2]);
    corrupted[corrupted.length - 1] ^= 0xff;
    assert.throws(() => merge([outputs[0], outputs[1], corrupted]), /Invalid data in chunk 3/);
  });

  it("MP4: gives back the recording", () => {
    const chunks = mp4Chunks();
    equal(merge(fixerOutputs(chunks)), concat(chunks));
    equal(merge(fixOutputs(chunks)), concat(chunks));
  });

  it("MP4: every fragment exactly once with random chunk boundaries", () => {
    const random = prng(3);
    const file = concat(mp4Chunks());
    const parsed = mp4.parse(file);
    const headerSize = (parsed.ftyp?.length ?? 0) + (parsed.moov?.length ?? 0);
    for (let run = 0; run < 20; run++) {
      const pieces = splitAt(file, randomCuts(random, headerSize, file.length));
      const merged = merge(fixerOutputs(pieces));
      assert.deepEqual(mp4Fragments(merged), mp4Fragments(file), `run ${run}`);
      equal(merged, file);
      equal(merge(fixOutputs(pieces)), file);
    }
  });

  for (const name of ["chromium-audio", "chromium-av", "firefox-audio"] as const) {
    it(`WebM (${name}): every frame exactly once, with the original timestamps`, () => {
      const { file, chunks } = webmRecording(name);
      const merged = merge(fixerOutputs(chunks));
      assert.deepEqual(webmBlocks(merged), webmBlocks(file));
      assert.equal(webm.decode(merged).truncated, false);
    });
  }

  it("forwards onWarning to the format packages", () => {
    const chunks = mp4Chunks();
    const warnings: string[] = [];
    const truncated = concat(chunks).subarray(0, -10);
    merge([chunks[0], truncated.subarray(chunks[0].length)], {
      onWarning: (message) => warnings.push(message),
    });
    assert.deepEqual(warnings.length, 1);

    const { chunks: webmChunks } = webmRecording("chromium-audio");
    merge(fixerOutputs(webmChunks.slice(0, 3)), { onWarning: (message) => warnings.push(message) });
    assert.match(warnings[1], /incomplete trailing element/);
  });
});

describe("merge: media type", () => {
  it("is detected from the first chunk, or set with the mediaType option", () => {
    const chunks = mp4Chunks();
    equal(merge(chunks, { mediaType: MediaTypes.MP4 }), merge(chunks));
    // A wrong media type: the chunks are validated as Ogg
    assert.throws(() => merge(chunks, { mediaType: MediaTypes.OGG }));
  });

  it("explains how to fix an undetectable media type", () => {
    assert.throws(
      () => merge([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])]),
      /set the `mediaType` option/,
    );
  });

  it("rejects an empty list", () => {
    assert.throws(() => merge([]), /No data to merge/);
    assert.throws(() => merge([new Uint8Array()]), /No data to merge/);
  });
});

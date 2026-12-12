/**
 * Tests of `merge`, with the real MediaRecorder recordings committed as fixtures of the format
 * packages (and a synthetic Ogg stream whose packets span several pages).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Buffer, MediaTypes, createFixer, fix, merge, mp4, ogg, webm } from "../dist/index.js";
import {
  FLAG_BOS,
  FLAG_CONTINUED,
  FLAG_EOS,
  buildPage,
  opusHead,
  opusStream,
  opusTags,
  paginate,
} from "../../ogg-tools/test/helpers/ogg.ts";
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

describe("merge: Ogg edge cases", () => {
  const headers = [
    buildPage({ flags: FLAG_BOS, sequence: 0, body: opusHead() }),
    buildPage({ sequence: 1, body: opusTags() }),
  ];
  const fixedOutputs = (data: Uint8Array, cuts: number[]): Uint8Array[] =>
    fixOutputs(splitAt(data, cuts));

  it("counts the samples of every kind of Opus packet", () => {
    // 960 samples per packet: SILK, Hybrid, CELT with 1, 2 (codes 1 and 2) and n (code 3) frames
    const tocs = [[0x08], [0x68], [0xf8], [0x91], [0x92], [0x93, 0x02]];
    const packets = Array.from({ length: 120 }, (_, i) => {
      const packet = new Uint8Array(40 + ((i * 53) % 400)).fill(i & 0xff);
      packet.set(tocs[i % tocs.length]);
      return packet;
    });
    const data = concat([
      ...headers,
      ...paginate(packets, { firstSequence: 2, maxSegments: 5, eos: true }),
    ]);
    const random = prng(4);
    for (let run = 0; run < 20; run++) {
      const cuts = randomCuts(random, oggHeaderSize(data) + 1, data.length);
      assertSameOgg(merge(fixedOutputs(data, cuts)), data, `run ${run}`);
    }
  });

  it("keeps the granule positions when packets can't be understood", () => {
    // Empty packets and code 3 packets without their frame count byte
    const packets = Array.from({ length: 60 }, (_, i) =>
      i % 7 === 3
        ? new Uint8Array(0)
        : i % 11 === 5
          ? new Uint8Array([0x93])
          : new Uint8Array(30).fill(0xf8),
    );
    const data = concat([
      ...headers,
      ...paginate(packets, { firstSequence: 2, maxSegments: 4, eos: true }),
    ]);
    const random = prng(5);
    for (let run = 0; run < 20; run++) {
      const cuts = randomCuts(random, oggHeaderSize(data) + 1, data.length);
      assertSameOgg(merge(fixedOutputs(data, cuts)), data, `run ${run}`);
    }
  });

  it("keeps the granule positions of other codecs", () => {
    const otherCodec = [
      buildPage({
        flags: FLAG_BOS,
        sequence: 0,
        // An unknown codec: its header is the BOS page only
        body: new TextEncoder().encode("UnknownCodecHeader"),
      }),
    ];
    const packets = Array.from({ length: 30 }, (_, i) => new Uint8Array(100).fill(i));
    const audio = paginate(packets, { firstSequence: 1, maxSegments: 3, eos: true });
    const data = concat([...otherCodec, ...audio]);
    // Granule positions are not rebased for other codecs: the outputs only repeat the header
    const outputs = [
      concat([...otherCodec, ...audio.slice(0, 4)]),
      concat([...otherCodec, ...audio.slice(4)]),
    ];
    equal(merge(outputs), data);
  });

  it("ignores a continued packet whose beginning is missing in the first chunk", () => {
    const orphan = buildPage({
      flags: FLAG_CONTINUED,
      sequence: 2,
      granule: 960n,
      body: new Uint8Array(10),
    });
    const packets = Array.from({ length: 20 }, () => new Uint8Array(30).fill(0xf8));
    const audio = paginate(packets, {
      firstSequence: 3,
      maxSegments: 3,
      granuleStart: 960n,
      eos: true,
    });
    const data = concat([...headers, orphan, ...audio]);
    const cut = headers[0].length + headers[1].length + orphan.length + audio[0].length + 5;
    assertSameOgg(merge(fixedOutputs(data, [cut])), data, "orphan");
  });

  it("only drops the pages that carry the unfinished packet of the previous output", () => {
    // The first output ends with an unfinished packet (two 255-byte segments)
    const unfinished = buildPage({
      sequence: 2,
      granule: -1n,
      lacing: [255, 255],
      body: new Uint8Array(510).fill(7),
    });
    const first = concat([...headers, unfinished]);
    const end = buildPage({
      flags: FLAG_CONTINUED | FLAG_EOS,
      sequence: 3,
      granule: 960n,
      body: new Uint8Array(10),
    });
    const carry = (body: Uint8Array, flags = 0) =>
      buildPage({
        flags,
        granule: -1n,
        sequence: 2,
        lacing: Array.from({ length: body.length / 255 }, () => 255),
        body,
      });
    // Not a page created by fix (a granule position): kept
    const notCarried = buildPage({ sequence: 2, granule: 960n, body: new Uint8Array(10) });
    assert.equal(ogg.parse(merge([first, concat([...headers, notCarried])])).pages.length, 4);
    // Bigger than the unfinished packet: kept
    const bigger = carry(new Uint8Array(765).fill(7));
    assert.equal(ogg.parse(merge([first, concat([...headers, bigger, end])])).pages.length, 5);
    // Same size, different content: kept
    const different = carry(new Uint8Array(510).fill(8));
    assert.equal(ogg.parse(merge([first, concat([...headers, different, end])])).pages.length, 5);
    // The right pages: dropped
    const carried = carry(new Uint8Array(510).fill(7));
    equal(merge([first, concat([...headers, carried, end])]), concat([first, end]));
    // Split on two pages
    const split = [
      carry(new Uint8Array(255).fill(7)),
      carry(new Uint8Array(255).fill(7), FLAG_CONTINUED),
    ];
    equal(merge([first, concat([...headers, ...split, end])]), concat([first, end]));
  });

  it("rejects invalid sequences of outputs", () => {
    const stream = opusStream({ packets: 20 });
    const outputs = fixerOutputs(splitAt(stream.data, [oggHeaderSize(stream.data) + 300, 2000]));
    // A first chunk without the header pages
    assert.throws(
      () =>
        merge([outputs[1].subarray(oggHeaderSize(outputs[1])), outputs[1]], { mediaType: "ogg" }),
      /The first chunk must start with the stream header pages/,
    );
    // Another OpusTags page after the audio pages
    const last = outputs[outputs.length - 1];
    assert.ok(ogg.parse(last).pages.some((page) => !page.isMetadata));
    const otherTags = buildPage({ sequence: 1, body: opusTags("other") });
    assert.throws(
      () => merge([last, concat([headers[0], otherTags])]),
      /Unexpected header page in chunk 2/,
    );
    // Data after the end of the stream
    assert.throws(() => merge([stream.data, last]), /Chunk 2 comes after the end of the stream/);
  });
});

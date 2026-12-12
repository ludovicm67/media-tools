/**
 * Tests of the media-tools entry point, using the real MediaRecorder recordings committed as
 * fixtures of the format packages.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  Buffer,
  MediaTypes,
  createFixer,
  detectMediaType,
  fix,
  mp4,
  ogg,
  webm,
} from "../dist/index.js";

const packagesDir = new URL("../../", import.meta.url);
const read = (path: string): Uint8Array => new Uint8Array(readFileSync(new URL(path, packagesDir)));

/** Firefox MediaRecorder Ogg/Opus chunks (cut on page boundaries). */
const oggChunks = [0, 1, 2, 3, 4].map((i) =>
  read(`ogg-tools/test/fixtures/firefox-chunk-0${i}.ogg`),
);

/** WebKit MediaRecorder fragmented MP4 chunks (ftyp moov moof mdat, then moof mdat). */
const mp4Chunks = [0, 1, 2, 3, 4, 5, 6].map((i) =>
  read(`mp4-tools/test/fixtures/webkit/chunk-0${i}.mp4`),
);

/**
 * Chromium MediaRecorder WebM chunks: each chunk ends with the first byte of the next block,
 * so every chunk needs the end of the previous one.
 */
const webmChunks = (() => {
  const file = read("webm-tools/test/fixtures/chromium-audio.webm");
  const sizes = JSON.parse(
    readFileSync(
      new URL("webm-tools/test/fixtures/chromium-audio.chunks.json", packagesDir),
      "utf8",
    ),
  ) as number[];
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const size of sizes) {
    chunks.push(file.subarray(offset, offset + size));
    offset += size;
  }
  assert.equal(offset, file.length);
  return { file, chunks };
})();

const oggDataPages = (data: Uint8Array): number =>
  ogg.parse(Buffer.from(data)).pages.filter((page) => !page.isMetadata).length;

const webmBlocks = (data: Uint8Array): Uint8Array[] =>
  webm
    .decode(data)
    .decoded.filter(([type, tag]) => type === "tag" && tag.name === "SimpleBlock")
    .map(([, tag]) => tag.payload as Uint8Array);

const mp4Fragments = (data: Uint8Array): number =>
  mp4.parse(data).chunks.filter((chunk) => chunk.type === "moof").length;

describe("detectMediaType", () => {
  it("detects the first chunk of each format", () => {
    assert.equal(detectMediaType(webmChunks.chunks[0]), MediaTypes.WEBM);
    assert.equal(detectMediaType(oggChunks[0]), MediaTypes.OGG);
    assert.equal(detectMediaType(mp4Chunks[0]), MediaTypes.MP4);
  });

  it("returns undefined for unknown or too short data", () => {
    assert.equal(detectMediaType(new Uint8Array()), undefined);
    assert.equal(detectMediaType(new Uint8Array([0x1a, 0x45, 0xdf])), undefined);
    assert.equal(detectMediaType(new TextEncoder().encode("RIFF....WAVEfmt ")), undefined);
    // A later MP4 chunk starts with a moof box, not with a ftyp box
    assert.equal(detectMediaType(mp4Chunks[1]), undefined);
  });
});

describe("fix", () => {
  it("detects the media type from the previous chunk when it is not set", () => {
    for (const chunks of [oggChunks, mp4Chunks, webmChunks.chunks]) {
      const mediaType = detectMediaType(chunks[0]);
      assert.deepEqual(
        fix(chunks[0], chunks[1]),
        fix(chunks[0], chunks[1], { mediaType }),
        `same output for ${mediaType}`,
      );
    }
  });

  it("explains how to fix an undetectable media type", () => {
    assert.throws(() => fix(mp4Chunks[1], mp4Chunks[2]), /set the `mediaType` option/);
  });

  it("rejects unsupported media types", () => {
    assert.throws(
      // @ts-expect-error: testing an invalid value
      () => fix(oggChunks[0], oggChunks[1], { mediaType: "wav" }),
      /Unsupported media type: 'wav'/,
    );
  });

  it("accepts plain Uint8Arrays", () => {
    const output = fix(oggChunks[0], oggChunks[1], { mediaType: MediaTypes.OGG });
    assert.ok(Buffer.isBuffer(output));
    assert.equal(oggDataPages(output), oggDataPages(oggChunks[1]));
  });
});

describe("createFixer", () => {
  it("rejects an undetectable first chunk", () => {
    assert.throws(() => createFixer().push(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /mediaType/);
  });

  it("Ogg: every output is standalone and no audio page is lost or duplicated", () => {
    const fixer = createFixer();
    let dataPages = 0;
    for (const [i, chunk] of oggChunks.entries()) {
      const output = fixer.push(chunk);
      const parsed = ogg.parse(output);
      assert.equal(fixer.mediaType, MediaTypes.OGG);
      assert.deepEqual(parsed.skipped, [], `output ${i} has only valid pages`);
      assert.deepEqual(
        parsed.pages.slice(0, 2).map((page) => page.type),
        ["Opus Head", "Opus Tags"],
        `output ${i} starts with the Opus headers`,
      );
      dataPages += oggDataPages(output);
    }
    assert.equal(
      dataPages,
      oggChunks.reduce((sum, chunk) => sum + oggDataPages(chunk), 0),
    );
  });

  it("MP4: every output is standalone and no fragment is lost or duplicated", () => {
    const fixer = createFixer({ mediaType: MediaTypes.MP4 });
    let fragments = 0;
    for (const [i, chunk] of mp4Chunks.entries()) {
      const output = fixer.push(chunk);
      const parsed = mp4.parse(output);
      assert.ok(parsed.ftyp && parsed.moov, `output ${i} starts with ftyp and moov`);
      assert.equal(parsed.rest, null, `output ${i} contains no incomplete box`);
      fragments += mp4Fragments(output);
    }
    assert.equal(
      fragments,
      mp4Chunks.reduce((sum, chunk) => sum + mp4Fragments(chunk), 0),
    );
  });

  it("MP4: returns an empty buffer for a chunk that completes no fragment", () => {
    const first = mp4Chunks[0];
    const header = mp4.parse(first);
    assert.ok(header.ftyp && header.moov);
    const fixer = createFixer();
    // Only the ftyp and moov boxes, as Chromium's first MP4 chunk
    const headerOnly = first.subarray(0, header.ftyp.length + header.moov.length);
    assert.equal(fixer.push(headerOnly).length, 0);
    assert.equal(fixer.mediaType, MediaTypes.MP4);
    assert.equal(mp4Fragments(fixer.push(first.subarray(headerOnly.length))), 1);
  });

  it("WebM: every output is standalone and every block appears exactly once", () => {
    const fixer = createFixer();
    const outputs = webmChunks.chunks.map((chunk) => fixer.push(chunk));
    for (const [i, output] of outputs.entries()) {
      const names = webm
        .decode(output)
        .decoded.filter(([type]) => type === "start")
        .map(([, tag]) => tag.name);
      assert.equal(names[0], "EBML", `output ${i} starts with an EBML header`);
      assert.ok(names.includes("Tracks"), `output ${i} has the Tracks`);
    }

    // The block cut between two chunks belongs to the output that completes it
    const original = webmBlocks(webmChunks.file).map((payload) =>
      Buffer.from(payload).toString("hex"),
    );
    const chained = outputs.flatMap((output) =>
      webmBlocks(output).map((payload) => Buffer.from(payload).toString("hex")),
    );
    assert.deepEqual(chained, original);
  });

  it("ignores empty chunks", () => {
    const fixer = createFixer();
    const first = fixer.push(oggChunks[0]);
    assert.equal(fixer.push(new Uint8Array()).length, 0);
    assert.equal(oggDataPages(fixer.push(oggChunks[1])), oggDataPages(oggChunks[1]));
    assert.ok(first.length > 0);
  });
});

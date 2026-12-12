/**
 * Tests of `recover` and of the headerless media type detection (`sniffMediaType`), using the
 * real MediaRecorder recordings committed as fixtures of the format packages.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  MediaTypes,
  detectMediaType,
  mp4,
  ogg,
  recover,
  sniffMediaType,
  webm,
} from "../dist/index.js";

const packagesDir = new URL("../../", import.meta.url);
const read = (path: string): Buffer => readFileSync(new URL(path, packagesDir));

const range = (count: number) => Array.from({ length: count }, (_, i) => i);

/** Split a WebM recording in its MediaRecorder chunks. */
const webmChunks = (name: string): Buffer[] => {
  const file = read(`webm-tools/test/fixtures/${name}.webm`);
  const sizes = JSON.parse(
    readFileSync(new URL(`webm-tools/test/fixtures/${name}.chunks.json`, packagesDir), "utf8"),
  ) as number[];
  let offset = 0;
  return sizes.map((size) => file.subarray(offset, (offset += size)));
};

const recordings = {
  ogg: {
    chunks: range(5).map((i) => read(`ogg-tools/test/fixtures/firefox-chunk-0${i}.ogg`)),
    donor: read("ogg-tools/test/fixtures/firefox-donor.ogg"),
  },
  webm: {
    chunks: webmChunks("firefox-audio"),
    donor: read("webm-tools/test/fixtures/firefox-audio-donor.webm"),
  },
  mp4: {
    chunks: range(7).map((i) => read(`mp4-tools/test/fixtures/webkit/chunk-0${i}.mp4`)),
    donor: read("mp4-tools/test/fixtures/webkit-donor.mp4"),
  },
};
const others = {
  "webm (chromium audio)": webmChunks("chromium-audio"),
  "webm (chromium audio+video)": webmChunks("chromium-av"),
  "mp4 (chromium)": range(8).map((i) => read(`mp4-tools/test/fixtures/chromium/chunk-0${i}.mp4`)),
};

/** A seeded pseudo-random number generator (mulberry32). */
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const types = ["ogg", "webm", "mp4"] as const;

describe("sniffMediaType", () => {
  it("detects every chunk but the first, without any header", () => {
    for (const type of types) {
      for (const chunk of recordings[type].chunks.slice(1)) {
        const result = sniffMediaType(chunk);
        assert.equal(result?.mediaType, type);
        // A WebM chunk may not contain any Cluster start: its blocks are a medium confidence match
        assert.equal(result.confidence === "high" || type === "webm", true);
        assert.equal(detectMediaType(chunk, { headerless: true }), type);
      }
    }
    for (const [name, chunks] of Object.entries(others)) {
      for (const chunk of chunks.slice(1)) {
        assert.equal(sniffMediaType(chunk)?.mediaType, name.slice(0, name.indexOf(" ")), name);
      }
    }
  });

  it("detects arbitrary slices of the recordings", () => {
    const random = prng(42);
    for (const type of types) {
      const file = Buffer.concat(recordings[type].chunks);
      for (let n = 0; n < 50; n++) {
        const start = Math.floor(random() * (file.length - 9000));
        const slice = file.subarray(start, start + 9000);
        const result = sniffMediaType(slice);
        assert.equal(result?.mediaType, type, `${type} [${start}, ${start + 9000})`);
        assert.ok(result.offset >= 0 && result.offset < slice.length);
      }
    }
  });

  it("reports where the structure is found, and how confident it is", () => {
    const chunk = recordings.ogg.chunks[2];
    const garbage = Buffer.from("not a media file at all");
    assert.deepEqual(sniffMediaType(Buffer.concat([garbage, chunk])), {
      mediaType: "ogg",
      offset: garbage.length,
      confidence: "high",
      evidence: "Ogg page with a valid CRC",
    });
    // A truncated page only: medium confidence
    const truncated = sniffMediaType(chunk.subarray(0, 100));
    assert.equal(truncated?.mediaType, "ogg");
    assert.equal(truncated.confidence, "medium");
    // The data after the limit is not read
    assert.equal(sniffMediaType(Buffer.concat([garbage, chunk]), { limit: 10 }), undefined);
  });

  it("rejects what only looks like the structures of a format", () => {
    const sniff = (...parts: (number[] | string | Uint8Array)[]) =>
      sniffMediaType(
        Buffer.concat(
          parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))),
        ),
      );
    const padding = Array.from({ length: 40 }, () => 0x20);
    // Ogg: truncated fixed header or segment table (medium), unknown flags, bad CRC
    assert.equal(sniff("OggS", [0, 0, 1, 2])?.confidence, "medium");
    assert.equal(
      sniff(
        "OggS",
        [0, 2],
        Array.from({ length: 20 }, () => 0),
        [10],
        [1, 2],
      )?.confidence,
      "medium",
    );
    assert.equal(
      sniff(
        "OggS",
        [0, 8],
        Array.from({ length: 21 }, () => 0),
        [0],
        padding,
      ),
      undefined,
    );
    const page = Buffer.from(recordings.ogg.chunks[2]);
    page[30] ^= 0xff;
    assert.notEqual(sniffMediaType(page)?.offset, 0);
    // MP4: moof without mfhd, mdat that does not end the data, ftyp with an invalid brand
    const u32 = (n: number) => [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
    assert.equal(sniff(u32(24), "moof", u32(16), "mfhx", padding), undefined);
    assert.equal(sniff(u32(16), "mdat", padding), undefined);
    assert.equal(sniff(u32(16), "ftyp", [1, 2, 3, 4], padding), undefined);
    assert.deepEqual(sniff(u32(16), "styp", "msdh", u32(0), padding)?.evidence, "styp box");
    // WebM: EBML header too large, Cluster with an invalid size, Cluster with a CRC-32
    assert.equal(sniff([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0, 0, 0, 0, 0, 1, 0], padding), undefined);
    assert.equal(sniff([0x1f, 0x43, 0xb6, 0x75, 0x00], padding), undefined);
    assert.deepEqual(
      sniff([0x1f, 0x43, 0xb6, 0x75, 0x81, 0xbf, 0x84, 1, 2, 3, 4, 0xe7, 0x81, 0], padding),
      { mediaType: "webm", offset: 0, confidence: "high", evidence: "Cluster" },
    );
  });

  it("returns undefined on random data", () => {
    const random = prng(7);
    for (let n = 0; n < 20; n++) {
      const data = Buffer.from(range(5000).map(() => Math.floor(random() * 256)));
      assert.equal(sniffMediaType(data), undefined);
      assert.equal(detectMediaType(data, { headerless: true }), undefined);
    }
    assert.equal(sniffMediaType(new Uint8Array()), undefined);
    // Without the option, detectMediaType only looks for a header
    assert.equal(detectMediaType(recordings.mp4.chunks[1]), undefined);
  });
});

describe("recover", () => {
  it("dispatches to the recover function of the format", () => {
    const expected = {
      ogg: ogg.recover(recordings.ogg.chunks[2]),
      webm: webm.recover(recordings.webm.chunks[2]),
      mp4: mp4.recover(recordings.mp4.chunks[2], { hints: { sampleRate: 44100 } }),
    };
    for (const type of types) {
      const hints = type === "mp4" ? { sampleRate: 44100 } : undefined;
      for (const mediaType of [undefined, type]) {
        const result = recover(recordings[type].chunks[2], { mediaType, hints });
        assert.equal(result.mediaType, type);
        assert.deepEqual(result.data, expected[type].data, type);
        assert.deepEqual(result.report, expected[type].report, type);
        assert.equal(result.report.header, "synthesized");
      }
    }
    assert.equal(MediaTypes.MP4, "mp4");
  });

  it("uses the header of the chunk, or the donor", () => {
    for (const type of types) {
      const { chunks, donor } = recordings[type];
      assert.equal(recover(Buffer.concat(chunks)).report.header, "data", type);
      const result = recover(chunks[3], { header: donor });
      assert.equal(result.mediaType, type);
      assert.equal(result.report.header, "donor", type);
    }
  });

  it("fails clearly", () => {
    assert.throws(
      () => recover(Buffer.from("definitely not a media file")),
      /Unable to detect the media type of the chunk: please set the `mediaType` option/,
    );
    assert.throws(
      () => recover(recordings.ogg.chunks[2], { mediaType: "mp4" }),
      /Nothing to recover/,
    );
    assert.throws(
      () => recover(recordings.ogg.chunks[2], { mediaType: "flac" as "mp4" }),
      /Unsupported media type: 'flac'/,
    );
  });
});

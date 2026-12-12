/**
 * Tests of `recover`: making an Ogg chunk playable without the first chunk of the recording.
 *
 * The outputs are checked with the independent reader of `helpers/ogg.ts`: every page has a
 * valid CRC, the stream starts with OpusHead/OpusTags, and the audio packets are exactly the
 * complete packets present in the input (none invented, none duplicated, none lost).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recover } from "../dist/index.js";
import {
  FLAG_BOS,
  FLAG_CONTINUED,
  FLAG_EOS,
  NO_GRANULE,
  buildPage,
  firefoxChunks,
  loadFixture,
  opusSamples,
  opusStream,
  paginate,
  random,
  readOpus,
  readPackets,
  readPages,
  repaginate,
  type ReadPage,
} from "./helpers/ogg.ts";

const TIMEOUT = 60_000;
const chunks = firefoxChunks();
const recording = Buffer.concat(chunks);
const donor = loadFixture("firefox-donor.ogg");
const repaginated = repaginate(recording, 5); // small pages
/** A synthetic stream whose packets (up to 700 bytes) span several pages. */
const spanning = opusStream({ packets: 80, maxSegments: 3 }).data;

/** Pages of `full` (a valid stream) that are entirely inside `full[start:end]`. */
const pagesInside = (full: Buffer, start: number, end: number): ReadPage[] =>
  readPages(full).pages.filter((page) => page.offset >= start && page.offset + page.length <= end);

/** Audio packets (not OpusHead/OpusTags) that a decoder gets from consecutive pages. */
const audioPacketsOf = (pages: ReadPage[]): Buffer[] =>
  readPackets(pages)
    .map((packet) => packet.data)
    .filter((data) => !["OpusHead", "OpusTags"].includes(data.toString("latin1", 0, 8)));

/** Number of incomplete packets at the boundaries of consecutive pages. */
const incompletePackets = (pages: ReadPage[]): number =>
  pages.length === 0
    ? 0
    : (pages[0].flags & FLAG_CONTINUED ? 1 : 0) +
      (pages[pages.length - 1].lacing.at(-1) === 255 ? 1 : 0);

/** Check that the output is a valid, standalone Ogg Opus stream and return what it holds. */
const checkOutput = (output: Buffer, label: string) => {
  const { read, headerPackets, audioPackets } = readOpus(output);
  assert.equal(read.end, output.length, `${label}: only complete pages`);
  assert.ok(read.pages.length >= 3, `${label}: header pages and audio pages`);
  read.pages.forEach((page, i) => {
    assert.ok(page.crcOk, `${label}: CRC of page ${i}`);
    assert.equal(page.serial, read.pages[0].serial, `${label}: one logical stream`);
    assert.equal(page.sequence, i, `${label}: page ${i} sequence number`);
    assert.equal(page.flags & FLAG_BOS, i === 0 ? FLAG_BOS : 0, `${label}: BOS flag of page ${i}`);
  });
  assert.equal(read.pages[0].flags & FLAG_CONTINUED, 0);
  assert.equal(headerPackets[0].data.toString("latin1", 0, 8), "OpusHead", label);
  assert.equal(headerPackets[1].data.toString("latin1", 0, 8), "OpusTags", label);
  const head = headerPackets[0].data;
  // Granule positions: non-decreasing, and the first one is the number of samples of the
  // packets that end on its page (plus what is needed to reach the pre-skip).
  const preSkip = head.readUInt16LE(10);
  const dataPages = read.pages.slice(headerPackets[1].page + 1);
  let previous = 0n;
  for (const page of dataPages) {
    if (page.granule !== NO_GRANULE) {
      assert.ok(page.granule >= previous, `${label}: granule positions do not decrease`);
      previous = page.granule;
    }
  }
  const firstGranulePage = read.pages.findIndex(
    (page, i) => i > headerPackets[1].page && page.granule !== NO_GRANULE,
  );
  const samplesBefore = audioPackets
    .filter((packet) => packet.page <= firstGranulePage)
    .reduce((total, packet) => total + opusSamples(packet.data), 0);
  const firstGranule = read.pages[firstGranulePage].granule;
  assert.equal(
    firstGranule,
    BigInt(Math.max(samplesBefore, preSkip)),
    `${label}: first granule position`,
  );
  return { read, head, audio: audioPackets.map((packet) => packet.data) };
};

describe("recover", { timeout: TIMEOUT }, () => {
  it("recovers every chunk of a Firefox recording but the first, with a synthesized header", () => {
    const realHead = readOpus(chunks[0]).headerPackets[0].data;
    chunks.slice(1).forEach((chunk, i) => {
      const label = `chunk ${i + 1}`;
      const { data, report } = recover(chunk);
      const { read, head, audio } = checkOutput(data, label);
      const inputPages = readPages(chunk).pages;
      const expected = audioPacketsOf(inputPages);
      assert.deepEqual(audio, expected, `${label}: packets`);

      // Synthesized header fields that can be inferred match the real header
      assert.equal(head[8], 1, "version");
      assert.equal(head[9], realHead[9], "channels");
      assert.equal(head[18], realHead[18], "channel mapping family");
      assert.equal(head.readUInt16LE(10), 312, "pre-skip (default, like Firefox)");
      assert.equal(head.readUInt16LE(10), realHead.readUInt16LE(10), "Firefox writes 312 too");
      assert.equal(read.pages[0].serial, inputPages[0].serial, "serial number of the chunk");

      assert.equal(report.header, "synthesized");
      assert.equal(report.frames, expected.length);
      assert.equal(report.droppedFrames, incompletePackets(inputPages));
      assert.equal(report.skippedBytes, 0);
      assert.equal(report.trailingBytes, 0);
      assert.equal(report.invalidBytes, 0);
      assert.equal(report.pages, read.pages.length);
      assert.equal(report.duration, expected.reduce((t, p) => t + opusSamples(p), 0) / 48000);
      assert.equal(report.confidence, "high");
      assert.deepEqual(report.warnings, []);
      assert.deepEqual(report.tracks, [
        {
          id: inputPages[0].serial,
          type: "audio",
          codec: "opus",
          channels: 1,
          sampleRate: 48000,
          frames: expected.length,
          inferred: ["channels", "codec", "serialNumber"],
          guessed: ["preSkip", "inputSampleRate", "outputGain"],
        },
      ]);
    });
  });

  it("recovers arbitrary byte ranges of real recordings (packets spanning pages included)", () => {
    const rand = random(42);
    for (const [name, full] of [
      ["firefox", recording],
      ["firefox repaginated", repaginated],
      ["synthetic (packets spanning pages)", spanning],
      ["ffmpeg", loadFixture("ffmpeg-sine.ogg")],
    ] as const) {
      for (let n = 0; n < 60; n++) {
        const start = Math.floor(rand() * full.length * 0.8);
        const end = Math.min(full.length, start + 200 + Math.floor(rand() * full.length * 0.5));
        const label = `${name} [${start}, ${end})`;
        const hasHeader = pagesInside(full, start, end).some((page) => page.flags & FLAG_BOS);
        // Without the OpusHead page, an OpusTags page is not usable (it is replaced).
        const inside = pagesInside(full, start, end).filter(
          (page) => hasHeader || page.body.toString("latin1", 0, 8) !== "OpusTags",
        );
        const expected = audioPacketsOf(inside);
        if (expected.length === 0) {
          assert.throws(() => recover(full.subarray(start, end)), /Nothing to recover/, label);
          continue;
        }
        const { data, report } = recover(full.subarray(start, end));
        const { audio } = checkOutput(data, label);
        assert.deepEqual(audio, expected, `${label}: packets`);
        assert.equal(report.frames, expected.length, label);
        assert.equal(report.header, hasHeader ? "data" : "synthesized", label);
        assert.equal(report.skippedBytes, inside[0].offset - start, `${label}: skipped bytes`);
        const last = inside[inside.length - 1];
        assert.equal(report.trailingBytes, end - (last.offset + last.length), `${label}: trailing`);
        if (!hasHeader) {
          assert.equal(report.droppedFrames, incompletePackets(inside), `${label}: dropped`);
        }
      }
    }
  });

  it("uses the header pages found in the chunk", () => {
    const { data, report } = recover(chunks[0]);
    const original = readOpus(chunks[0]);
    const output = checkOutput(data, "chunk 0");
    assert.equal(report.header, "data");
    assert.deepEqual(
      output.read.pages.slice(0, 2).map((p) => p.body),
      original.read.pages.slice(0, 2).map((p) => p.body),
    );
    assert.deepEqual(
      output.audio,
      original.audioPackets.map((p) => p.data),
    );
  });

  it("grafts the header of another recording (donor): serial rewritten, CRCs valid", () => {
    const donorPages = readOpus(donor).read.pages;
    assert.notEqual(donorPages[0].serial, readPages(chunks[1]).pages[0].serial);
    for (const [i, chunk] of chunks.slice(1).entries()) {
      const label = `chunk ${i + 1}`;
      const { data, report } = recover(chunk, { header: donor });
      const { read, audio } = checkOutput(data, label);
      assert.equal(report.header, "donor");
      assert.equal(read.pages[0].serial, donorPages[0].serial, `${label}: donor's serial`);
      // The header pages are the donor's, unchanged
      assert.deepEqual(
        data.subarray(0, donorPages[2].offset),
        donor.subarray(0, donorPages[2].offset),
      );
      assert.deepEqual(audio, audioPacketsOf(readPages(chunk).pages), `${label}: packets`);
      assert.deepEqual(report.tracks[0].inferred, []);
      assert.ok(report.notes.some((note) => note.includes("Rewrote the serial number")));
    }
  });

  it("grafts a donor from another encoder (ffmpeg) and on arbitrary ranges", () => {
    const ffmpeg = loadFixture("ffmpeg-sine.ogg");
    const start = 1234;
    const { data, report } = recover(spanning.subarray(start, start + 5000), { header: ffmpeg });
    const { read, audio } = checkOutput(data, "ffmpeg donor");
    assert.equal(read.pages[0].serial, readPages(ffmpeg).pages[0].serial);
    assert.deepEqual(audio, audioPacketsOf(pagesInside(spanning, start, start + 5000)));
    assert.equal(report.header, "donor");
  });

  it("rejects a donor without header pages", () => {
    assert.throws(() => recover(chunks[2], { header: chunks[1] }), /header donor/);
    assert.throws(() => recover(chunks[2], { header: Buffer.from("garbage") }), /header donor/);
  });

  it("detects stereo from the TOC bytes, and uses the hints", () => {
    const packets = Array.from({ length: 20 }, (_, i) => {
      const packet = Buffer.alloc(40 + i, i);
      packet[0] = i === 5 ? 0xfc : 0xf8; // one stereo packet (CELT 20 ms)
      return packet;
    });
    const pages = paginate(packets, { serial: 77, firstSequence: 10, maxSegments: 4 });
    const stream = Buffer.concat(pages);
    assert.equal(readOpus(recover(stream).data).headerPackets[0].data[9], 2);
    const { data, report } = recover(stream, {
      hints: { channels: 1, preSkip: 0, inputSampleRate: 44100, outputGain: -256, vendor: "me" },
    });
    const { head } = checkOutput(data, "hints");
    assert.equal(head[9], 1);
    assert.equal(head.readUInt16LE(10), 0);
    assert.equal(head.readUInt32LE(12), 44100);
    assert.equal(head.readInt16LE(16), -256);
    assert.equal(readOpus(data).headerPackets[1].data.toString("latin1", 12, 14), "me");
    assert.deepEqual(report.tracks[0].guessed.includes("channels"), true);
    assert.throws(() => recover(stream, { hints: { channels: 3 } }), RangeError);
    assert.throws(() => recover(stream, { hints: { preSkip: -1 } }), RangeError);
  });

  it("drops the packets cut by a missing page, and reports the gap", () => {
    const { pages } = readPages(spanning);
    // Remove a page in the middle of the data, between pages carrying parts of a packet
    const index = pages.findIndex(
      (page, i) => i > 10 && page.flags & FLAG_CONTINUED && pages[i + 1]?.flags & FLAG_CONTINUED,
    );
    assert.ok(index > 0);
    const before = pages.slice(4, index);
    const after = pages.slice(index + 1, index + 12);
    const input = Buffer.concat(
      [...before, ...after].map((p) => spanning.subarray(p.offset, p.offset + p.length)),
    );
    const { data, report } = recover(input);
    const { audio } = checkOutput(data, "gap");
    assert.deepEqual(audio, [...audioPacketsOf(before), ...audioPacketsOf(after)]);
    assert.equal(report.droppedFrames, incompletePackets(before) + incompletePackets(after));
    assert.ok(report.warnings.some((warning) => warning.includes("Missing page")));
    assert.equal(report.confidence, "medium");
  });

  it("skips garbage and pages with a bad CRC", () => {
    const { pages } = readPages(repaginated);
    const page = (i: number) =>
      repaginated.subarray(pages[i].offset, pages[i].offset + pages[i].length);
    const corrupted = Buffer.from(page(6));
    corrupted[corrupted.length - 1] ^= 0xff;
    const input = Buffer.concat([
      Buffer.alloc(77, 0x4f),
      page(5),
      Buffer.from("OggS garbage"),
      corrupted,
      page(7),
    ]);
    const { data, report } = recover(input);
    const { audio } = checkOutput(data, "garbage");
    assert.equal(report.skippedBytes, 77);
    assert.equal(report.invalidBytes, 12 + corrupted.length);
    // Page 6 is lost: the packets of pages 5 and 7 that do not span it are kept
    const p0 = readPages(page(5)).pages;
    const p2 = readPages(page(7)).pages;
    assert.deepEqual(audio, [...audioPacketsOf(p0), ...audioPacketsOf(p2)]);
  });

  it("keeps the end of stream flag and the end trimming of the last page", () => {
    const last = chunks[chunks.length - 1];
    const { data } = recover(last);
    const pagesOut = readPages(data).pages;
    const pagesIn = readPages(last).pages;
    assert.equal(pagesOut.at(-1)!.flags & FLAG_EOS, FLAG_EOS);
    // The last page holds fewer samples than its packets (end trimming): same difference
    const trimIn = pagesIn.at(-1)!.granule - pagesIn.at(-2)!.granule;
    const trimOut = pagesOut.at(-1)!.granule - pagesOut.at(-2)!.granule;
    assert.equal(trimOut, trimIn);
  });

  it("drops the other logical streams", () => {
    const other = opusStream({ serial: 999, packets: 3 }).pages.slice(2);
    const input = Buffer.concat([chunks[1], ...other]);
    const { data, report } = recover(input);
    checkOutput(data, "other stream");
    assert.deepEqual(report.droppedTracks, [
      { id: 999, pages: other.length, reason: "another logical stream" },
    ]);
  });

  it("fails clearly on garbage, empty, truncated and non-Opus input (without hanging)", () => {
    const rand = random(7);
    for (let n = 0; n < 20; n++) {
      const garbage = Buffer.from(
        Array.from({ length: 1 + Math.floor(rand() * 20000) }, () => Math.floor(rand() * 256)),
      );
      assert.throws(() => recover(garbage), /Nothing to recover/);
    }
    assert.throws(() => recover(Buffer.alloc(0)), /Nothing to recover/);
    assert.throws(() => recover(chunks[1].subarray(0, 30)), /Nothing to recover/);
    // A page holding only the middle of a packet
    const middle = buildPage({
      flags: FLAG_CONTINUED,
      granule: NO_GRANULE,
      lacing: [255, 255],
      body: Buffer.alloc(510, 1),
    });
    assert.throws(() => recover(middle), /no complete packet/);
    // Valid pages, but not Opus packets (code 3 packets with an invalid frame count)
    const notOpus = Buffer.concat(
      paginate([Buffer.from([0x03, 0x00, 1, 2]), Buffer.from([0x03, 0x00])], {}),
    );
    assert.throws(() => recover(notOpus), /not valid Opus packets/);
  });
});

describe("recover edge cases", () => {
  /** Valid Opus packets (CELT 20 ms, mono), of different sizes. */
  const celt = (count: number, first = 0xf8) =>
    Array.from({ length: count }, (_, i) => {
      const packet = Buffer.alloc(30 + i, i + 1);
      packet[0] = first;
      return packet;
    });

  it("drops a leading page that only ends a packet, and a trailing page that only starts one", () => {
    const packets = celt(12);
    const lead = buildPage({
      flags: FLAG_CONTINUED,
      serial: 5,
      sequence: 9,
      granule: 960n,
      lacing: [100],
      body: Buffer.alloc(100, 7),
    });
    const pages = paginate(packets, { serial: 5, firstSequence: 10, maxSegments: 4 });
    const tail = buildPage({
      serial: 5,
      sequence: 10 + pages.length,
      granule: NO_GRANULE,
      lacing: [255],
      body: Buffer.alloc(255, 8),
    });
    const { data, report } = recover(Buffer.concat([lead, ...pages, tail]));
    const { audio } = checkOutput(data, "lead and tail");
    assert.deepEqual(audio, packets);
    assert.equal(report.droppedFrames, 2);
    assert.equal(report.pages, pages.length + 2);
  });

  it("finds the header pages among other streams", () => {
    const stream = opusStream({ packets: 10, serial: 1 });
    const unknownBos = buildPage({ flags: FLAG_BOS, serial: 2, body: Buffer.from("FLAC....") });
    const input = Buffer.concat([
      stream.headerPages[0],
      unknownBos,
      ...stream.headerPages.slice(1),
      ...stream.pages.slice(stream.headerPages.length),
    ]);
    const { data, report } = recover(input);
    const { audio } = checkOutput(data, "interleaved");
    assert.equal(report.header, "data");
    assert.deepEqual(audio, stream.audioPackets);
  });

  it("rejects a donor with incomplete header pages", () => {
    const head = readPages(donor).pages[0];
    const onlyHead = donor.subarray(0, head.offset + head.length);
    assert.throws(() => recover(chunks[2], { header: onlyHead }), /header donor/);
  });

  it("logs what it does in debug mode", (t) => {
    const debug = t.mock.method(console, "debug", () => {});
    recover(chunks[2], { debug: true });
    assert.ok(debug.mock.callCount() > 0);
    assert.match(String(debug.mock.calls[0].arguments[0]), /\[ogg-tools\] recover/);
  });

  it("warns when the packets do not look like Opus, with an Opus header", () => {
    const stream = opusStream({ packets: 4 });
    const invalid = paginate([Buffer.from([0x03, 0x00, 1]), Buffer.from([0x03, 0x00])], {
      serial: 0x1234abcd,
      firstSequence: stream.headerPages.length,
    });
    const { report } = recover(Buffer.concat([...stream.headerPages, ...invalid]));
    assert.equal(report.header, "data");
    assert.ok(report.warnings.includes("2 of 2 packets are not valid Opus packets"));
    assert.equal(report.confidence, "low");
  });

  it("warns when a mono donor gets stereo packets", () => {
    const pages = paginate(celt(10, 0xfc), { serial: 3, firstSequence: 4 });
    const { report } = recover(Buffer.concat(pages), { header: donor });
    assert.ok(
      report.warnings.includes("The donor header is mono, but the chunk has stereo packets"),
    );
  });

  it("recomputes granule positions that are not monotonic", () => {
    const packets = celt(12);
    // A packet spanning 3 pages (a page without granule position), then granules going back
    packets[3] = Buffer.concat([Buffer.from([0xf8]), Buffer.alloc(600, 9)]);
    const first = paginate(packets.slice(0, 6), {
      serial: 4,
      firstSequence: 3,
      maxSegments: 1,
      granuleStart: 100_000n,
    });
    const second = paginate(packets.slice(6), {
      serial: 4,
      firstSequence: 3 + first.length,
      maxSegments: 2,
    });
    assert.ok(readPages(Buffer.concat(first)).pages.some((p) => p.granule === NO_GRANULE));
    const { data, report } = recover(Buffer.concat([...first, ...second]));
    const { audio } = checkOutput(data, "not monotonic");
    assert.deepEqual(audio, packets);
    assert.ok(
      report.warnings.includes(
        "The granule positions were not monotonic: recomputed from the packets",
      ),
    );
    const granules = readPages(data)
      .pages.map((p) => p.granule)
      .filter((g) => g !== NO_GRANULE && g > 0n);
    // Recomputed from the packet durations (the first page is already past the pre-skip)
    assert.equal(granules[0], 960n);
    assert.equal(granules.at(-1), 12n * 960n);
  });

  it("keeps the granule positions of other codecs (Vorbis)", () => {
    const serial = 6;
    const vorbisHeader = (type: number) =>
      Buffer.concat([Buffer.from([type]), Buffer.from("vorbis"), Buffer.alloc(30, type)]);
    const header = [
      buildPage({ flags: FLAG_BOS, serial, sequence: 0, granule: 0n, body: vorbisHeader(1) }),
      ...paginate([vorbisHeader(3), vorbisHeader(5)], {
        serial,
        firstSequence: 1,
        samplesPerPacket: 0,
      }),
    ];
    const audio = paginate(
      Array.from({ length: 5 }, (_, i) => Buffer.alloc(20, i)),
      { serial, firstSequence: 2, samplesPerPacket: 1024, granuleStart: 5000n },
    );
    const { data, report } = recover(Buffer.concat([...header, ...audio]));
    assert.equal(report.tracks[0].codec, "vorbis");
    assert.equal(report.duration, 0);
    assert.ok(report.warnings.includes("Granule positions of vorbis streams are kept as is"));
    const out = readPages(data).pages;
    assert.deepEqual(
      out.slice(-audio.length).map((p) => p.granule),
      readPages(Buffer.concat(audio)).pages.map((p) => p.granule),
    );
  });
});

const hasFfmpeg = ["ffprobe", "ffmpeg"].every(
  (command) => spawnSync(command, ["-version"]).status === 0,
);

describe(
  "recover outputs in ffprobe/ffmpeg (local only)",
  { skip: hasFfmpeg ? false : "ffprobe/ffmpeg are not installed", timeout: TIMEOUT },
  () => {
    it("are accepted without any error", () => {
      const dir = mkdtempSync(join(tmpdir(), "ogg-tools-recover-"));
      try {
        const third = Math.floor(recording.length / 3);
        const inputs = [...chunks.slice(1), recording.subarray(third + 11, 2 * third + 3)];
        for (const [i, input] of inputs.entries()) {
          for (const options of [{}, { header: donor }]) {
            const { data, report } = recover(input, options);
            const file = join(dir, `recovered-${i}.ogg`);
            writeFileSync(file, data);
            const probe = spawnSync(
              "ffprobe",
              [
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name,channels:format=duration",
                "-of",
                "json",
                file,
              ],
              { encoding: "utf8" },
            );
            assert.equal(probe.status, 0, probe.stderr);
            assert.equal(probe.stderr, "", `input ${i}: ${probe.stderr}`);
            const info = JSON.parse(probe.stdout);
            assert.equal(info.streams[0].codec_name, "opus");
            assert.equal(info.streams[0].channels, 1);
            // Duration: the recovered packets, minus the pre-skip, minus the end trimming
            assert.ok(
              Math.abs(Number(info.format.duration) - report.duration) < 0.03,
              `input ${i}: ${info.format.duration} vs ${report.duration}`,
            );
            const decode = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], {
              encoding: "utf8",
            });
            assert.equal(decode.status, 0);
            assert.equal(decode.stderr, "", `input ${i}: ${decode.stderr}`);
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

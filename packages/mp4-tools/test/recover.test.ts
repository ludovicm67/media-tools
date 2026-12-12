/**
 * Tests of `recover`: making a fragmented MP4 chunk playable without the first chunk of the
 * recording (the one with the `ftyp` and `moov` boxes).
 *
 * The expected samples are computed from the complete recording with an independent (minimal)
 * reader: the samples of the `moof` boxes that are entirely inside the input, whose data is
 * entirely inside the input too.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { recover } from "../dist/index.js";
import { fixturesDir, prng } from "./helpers.ts";

const TIMEOUT = 120_000;
const names = ["chromium", "webkit"] as const;
type Name = (typeof names)[number];

interface Sample {
  track: number;
  /** Absolute offset of the data. */
  start: number;
  end: number;
  duration: number;
  decodeTime: number;
  /** Index of the fragment (in the described data). */
  fragment: number;
  moofStart: number;
  moofEnd: number;
  bytes: string;
}

interface TrackInfo {
  id: number;
  entry: string;
  channels: number;
  sampleRate: number;
  timescale: number;
  mediaTime?: number;
  /** Opus: dOps pre-skip. */
  preSkip?: number;
  /** AAC: AudioSpecificConfig fields. */
  asc?: { objectType: number; sampleRate: number; channels: number };
}

interface Described {
  boxes: { type: string; start: number; end: number }[];
  samples: Sample[];
  tracks: TrackInfo[];
  init?: Buffer;
}

const AAC_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000,
];

const children = (buf: Buffer, start: number, end: number) => {
  const boxes: { type: string; start: number; end: number; body: number }[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    let body = pos + 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(pos + 8));
      body += 8;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < 8 || pos + size > end) {
      break;
    }
    boxes.push({
      type: buf.toString("latin1", pos + 4, pos + 8),
      start: pos,
      end: pos + size,
      body,
    });
    pos += size;
  }
  return boxes;
};

const child = (buf: Buffer, parent: { body: number; end: number }, type: string, skip = 0) =>
  children(buf, parent.body + skip, parent.end).find((b) => b.type === type);

/** Read the tracks of a `moov` box. */
const describeMoov = (buf: Buffer, moov: { body: number; end: number }): TrackInfo[] =>
  children(buf, moov.body, moov.end)
    .filter((b) => b.type === "trak")
    .map((trak) => {
      const tkhd = child(buf, trak, "tkhd")!;
      const id = buf.readUInt32BE(tkhd.body + (buf[tkhd.body] === 1 ? 20 : 12));
      const mdia = child(buf, trak, "mdia")!;
      const mdhd = child(buf, mdia, "mdhd")!;
      const timescale = buf.readUInt32BE(mdhd.body + (buf[mdhd.body] === 1 ? 20 : 12));
      const stbl = child(buf, child(buf, child(buf, mdia, "minf")!, "stbl")!, "stsd")!;
      const entry = children(buf, stbl.body + 8, stbl.end)[0];
      const track: TrackInfo = {
        id,
        entry: entry.type,
        channels: buf.readUInt16BE(entry.body + 16),
        sampleRate: buf.readUInt32BE(entry.body + 24) >>> 16,
        timescale,
      };
      const elst = child(buf, child(buf, trak, "edts") ?? { body: 0, end: 0 }, "elst");
      if (elst) {
        track.mediaTime =
          buf[elst.body] === 1
            ? Number(buf.readBigInt64BE(elst.body + 16))
            : buf.readInt32BE(elst.body + 12);
      }
      const dops = child(buf, entry, "dOps", 28);
      if (dops) {
        track.preSkip = buf.readUInt16BE(dops.body + 2);
      }
      const esds = child(buf, entry, "esds", 28);
      if (esds) {
        // ES_Descriptor > DecoderConfigDescriptor > DecoderSpecificInfo (ISO 14496-1)
        const descriptor = (at: number) => {
          let length = 0;
          let pos = at + 1;
          let byte: number;
          do {
            byte = buf[pos++];
            length = (length << 7) | (byte & 0x7f);
          } while (byte & 0x80);
          return { tag: buf[at], body: pos, length };
        };
        const es = descriptor(esds.body + 4);
        assert.equal(es.tag, 0x03);
        const esFlags = buf[es.body + 2];
        let next = es.body + 3;
        next += (esFlags & 0x80 ? 2 : 0) + (esFlags & 0x20 ? 2 : 0);
        next += esFlags & 0x40 ? 1 + buf[next] : 0;
        const config = descriptor(next);
        assert.equal(config.tag, 0x04);
        const specific = descriptor(config.body + 13);
        assert.equal(specific.tag, 0x05);
        const pos = specific.body;
        track.asc = {
          objectType: buf[pos] >> 3,
          sampleRate: AAC_RATES[((buf[pos] & 7) << 1) | (buf[pos + 1] >> 7)],
          channels: (buf[pos + 1] >> 3) & 0x0f,
        };
      }
      return track;
    });

/** Describe (well-formed) fragmented MP4 data: top-level boxes, tracks and samples. */
const describeMp4 = (data: Uint8Array): Described => {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const boxes = children(buf, 0, buf.length);
  const result: Described = { boxes, samples: [], tracks: [] };
  const ftyp = boxes.find((b) => b.type === "ftyp");
  const moov = boxes.find((b) => b.type === "moov");
  if (ftyp && moov) {
    result.tracks = describeMoov(buf, moov);
    result.init = buf.subarray(ftyp.start, moov.end);
  }
  let fragment = 0;
  for (const moof of boxes.filter((b) => b.type === "moof")) {
    for (const traf of children(buf, moof.body, moof.end).filter((b) => b.type === "traf")) {
      const tfhd = child(buf, traf, "tfhd")!;
      const tfhdFlags = buf.readUInt32BE(tfhd.body) & 0xffffff;
      const track = buf.readUInt32BE(tfhd.body + 4);
      let pos = tfhd.body + 8;
      assert.equal(tfhdFlags & 0x01, 0, "no base_data_offset in the fixtures");
      pos += tfhdFlags & 0x02 ? 4 : 0;
      const defaultDuration = tfhdFlags & 0x08 ? buf.readUInt32BE(pos) : 0;
      pos += tfhdFlags & 0x08 ? 4 : 0;
      const defaultSize = tfhdFlags & 0x10 ? buf.readUInt32BE(pos) : 0;
      const tfdt = child(buf, traf, "tfdt")!;
      let decodeTime =
        buf[tfdt.body] === 1
          ? Number(buf.readBigUInt64BE(tfdt.body + 4))
          : buf.readUInt32BE(tfdt.body + 4);
      for (const trun of children(buf, traf.body, traf.end).filter((b) => b.type === "trun")) {
        const flags = buf.readUInt32BE(trun.body) & 0xffffff;
        const count = buf.readUInt32BE(trun.body + 4);
        let p = trun.body + 8;
        let offset = moof.start + (flags & 0x01 ? buf.readInt32BE(p) : 0);
        p += flags & 0x01 ? 4 : 0;
        p += flags & 0x04 ? 4 : 0;
        for (let i = 0; i < count; i++) {
          const duration = flags & 0x100 ? buf.readUInt32BE(p) : defaultDuration;
          p += flags & 0x100 ? 4 : 0;
          const size = flags & 0x200 ? buf.readUInt32BE(p) : defaultSize;
          p += flags & 0x200 ? 4 : 0;
          p += (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
          result.samples.push({
            track,
            start: offset,
            end: offset + size,
            duration,
            decodeTime,
            fragment,
            moofStart: moof.start,
            moofEnd: moof.end,
            bytes: buf.toString("hex", offset, offset + size),
          });
          offset += size;
          decodeTime += duration;
        }
      }
    }
    fragment++;
  }
  return result;
};

const loadChunks = (name: Name): Buffer[] => {
  const dir = join(fixturesDir, name);
  return readdirSync(dir)
    .filter((file) => file.startsWith("chunk-"))
    .sort()
    .map((file) => readFileSync(join(dir, file)));
};

const recordings = Object.fromEntries(
  names.map((name) => {
    const chunks = loadChunks(name);
    const file = Buffer.concat(chunks);
    const donor = readFileSync(join(fixturesDir, `${name}-donor.mp4`));
    return [name, { chunks, file, donor, described: describeMp4(file) }];
  }),
) as Record<Name, { chunks: Buffer[]; file: Buffer; donor: Buffer; described: Described }>;

/** WebKit records AAC at 44.1 kHz, which can not be read from the samples. */
const hintsOf = (name: Name) => (name === "webkit" ? { sampleRate: 44100 } : {});

/** Check that a recovered output is well-formed, and describe it. */
const checkStructure = (output: Uint8Array, label: string): Described => {
  const described = describeMp4(output);
  assert.deepEqual(
    described.boxes.slice(0, 3).map((b) => b.type),
    ["ftyp", "moov", "moof"],
    label,
  );
  assert.equal(described.boxes.at(-1)?.end, output.length, `${label}: complete boxes`);
  const types = described.boxes.slice(2).map((b) => b.type);
  assert.deepEqual(
    types,
    types.map((_, i) => (i % 2 === 0 ? "moof" : "mdat")),
    `${label}: moof + mdat pairs`,
  );
  // Every sample is inside the mdat that follows its moof
  for (const sample of described.samples) {
    const mdat = described.boxes.find((b) => b.start === sample.moofEnd);
    assert.ok(mdat && sample.start >= mdat.start + 8 && sample.end <= mdat.end, `${label}: data`);
  }
  return described;
};

/** Sample durations, and decode times relative to the first sample, per track. */
const timing = (samples: Sample[]) =>
  samples.map((s) => `${s.track}:${s.decodeTime - samples[0].decodeTime}+${s.duration}`);

/** The samples of `file[start:end]` that `recover` can use. */
const expectedSamples = (name: Name, start: number, end: number): Sample[] =>
  recordings[name].described.samples.filter(
    (s) => s.moofStart >= start && s.moofEnd <= end && s.end <= end,
  );

describe("recover", { timeout: TIMEOUT }, () => {
  test("refuses the first Chromium chunk (no media)", () => {
    assert.throws(() => recover(recordings.chromium.chunks[0]), /Nothing to recover/);
  });

  for (const name of names) {
    test(`recovers every ${name} chunk but the first, with a synthesized header`, () => {
      const { chunks, described: full } = recordings[name];
      const real = full.tracks[0];
      for (const [i, chunk] of chunks.entries()) {
        if (i === 0) continue;
        const label = `${name} chunk ${i}`;
        const { data, report } = recover(chunk, { hints: hintsOf(name) });
        const out = checkStructure(data, label);
        const input = describeMp4(chunk);
        // Exactly the samples of the chunk, with the same durations
        assert.deepEqual(
          out.samples.map((s) => s.bytes),
          input.samples.map((s) => s.bytes),
          label,
        );
        assert.deepEqual(timing(out.samples), timing(input.samples), `${label}: timing`);
        assert.equal(out.samples[0].decodeTime, 0, `${label}: starts at 0`);
        // Header fields: the same as the real header (but the pre-skip, which is guessed)
        assert.equal(out.tracks.length, 1);
        const track = out.tracks[0];
        assert.deepEqual(
          [track.id, track.entry, track.channels, track.sampleRate, track.timescale],
          [real.id, real.entry, real.channels, real.sampleRate, real.timescale],
          label,
        );
        if (real.asc) {
          assert.deepEqual(track.asc, real.asc, label);
        }
        // The report
        const last = input.samples.at(-1)!;
        assert.equal(report.header, "synthesized");
        assert.equal(report.frames, input.samples.length);
        assert.equal(report.tracks[0].frames, input.samples.length);
        assert.equal(report.droppedFrames, 0);
        assert.equal(report.skippedBytes, 0);
        assert.equal(report.invalidBytes, 0);
        assert.equal(report.trailingBytes, 0);
        assert.equal(report.fragments, input.boxes.filter((b) => b.type === "moof").length);
        assert.equal(
          report.duration,
          (last.decodeTime + last.duration - input.samples[0].decodeTime) / real.timescale,
        );
        assert.equal(report.confidence, input.samples.length < 3 ? "low" : "high", label);
        assert.deepEqual(report.warnings, [], label);
      }
    });

    test(`recovers arbitrary byte ranges of the ${name} recording`, () => {
      const { file } = recordings[name];
      const random = prng(name === "webkit" ? 7 : 8);
      for (let n = 0; n < 150; n++) {
        const start = 1 + Math.floor(random() * (file.length - 100));
        const end = Math.min(file.length, start + 50 + Math.floor(random() * 5000));
        const label = `${name} [${start}, ${end})`;
        const expected = expectedSamples(name, start, end);
        const input = file.subarray(start, end);
        if (expected.length === 0) {
          assert.throws(
            () => recover(input, { hints: hintsOf(name) }),
            /Nothing to recover/,
            label,
          );
          continue;
        }
        let result;
        try {
          result = recover(input, { hints: hintsOf(name) });
        } catch (error) {
          // Only acceptable when the codec can not be identified (one or two samples)
          assert.match((error as Error).message, /Nothing to recover/, label);
          assert.ok(expected.length <= 2, `${label}: ${(error as Error).message}`);
          continue;
        }
        const { data, report } = result;
        const out = checkStructure(data, label);
        assert.deepEqual(
          out.samples.map((s) => s.bytes),
          expected.map((s) => s.bytes),
          `${label}: samples`,
        );
        assert.deepEqual(timing(out.samples), timing(expected), `${label}: timing`);
        assert.equal(report.frames, expected.length, label);
        // The samples of the complete moof boxes that are cut by the end
        const parsed = recordings[name].described.samples.filter(
          (s) => s.moofStart >= start && s.moofEnd <= end,
        );
        assert.equal(report.droppedFrames, parsed.length - expected.length, `${label}: dropped`);
        assert.equal(report.skippedBytes, expected[0].moofStart - start, `${label}: skipped`);
        assert.equal(report.invalidBytes, 0, label);
        // The incomplete box at the end; a moof whose mdat header is cut is useless too
        const boxes = recordings[name].described.boxes;
        const cut = boxes.findIndex((b) => b.start < end && end < b.end);
        let trailingStart = cut === -1 ? end : boxes[cut].start;
        if (cut > 0 && boxes[cut].type === "mdat" && end - boxes[cut].start < 8) {
          trailingStart = boxes[cut - 1].start >= start ? boxes[cut - 1].start : trailingStart;
        }
        assert.equal(report.trailingBytes, end - trailingStart, `${label}: trailing`);
      }
    });

    test(`grafts the header of another ${name} recording (donor)`, () => {
      const { chunks, donor } = recordings[name];
      const donorInit = describeMp4(donor);
      for (const [i, chunk] of chunks.entries()) {
        if (i === 0) continue;
        const label = `${name} chunk ${i}`;
        const { data, report } = recover(chunk, { header: donor });
        const out = checkStructure(data, label);
        const input = describeMp4(chunk);
        assert.deepEqual(out.init, donorInit.init, `${label}: the donor's ftyp and moov`);
        assert.deepEqual(
          out.samples.map((s) => s.bytes),
          input.samples.map((s) => s.bytes),
        );
        assert.deepEqual(timing(out.samples), timing(input.samples), `${label}: timing`);
        // The edit list of the donor skips its priming samples: start right after them
        assert.equal(out.samples[0].decodeTime, Math.max(0, donorInit.tracks[0].mediaTime ?? 0));
        assert.equal(report.header, "donor");
        assert.equal(report.frames, input.samples.length);
        assert.deepEqual(report.tracks[0].guessed, []);
        assert.deepEqual(report.warnings, []);
      }
    });
  }

  test("uses the header found in the data", () => {
    const { file, chunks, described } = recordings.webkit;
    const { data, report } = recover(file);
    const out = checkStructure(data, "webkit");
    assert.deepEqual(out.init, describeMp4(chunks[0]).init);
    assert.deepEqual(
      out.samples.map((s) => s.bytes),
      described.samples.map((s) => s.bytes),
    );
    assert.equal(report.header, "data");
    assert.equal(out.samples[0].decodeTime, described.tracks[0].mediaTime);
  });

  test("assumes 48 kHz for AAC without hints, and says so", () => {
    const chunk = recordings.webkit.chunks[2];
    const { data, report } = recover(chunk);
    const track = checkStructure(data, "webkit").tracks[0];
    assert.deepEqual([track.entry, track.sampleRate, track.timescale], ["mp4a", 48000, 48000]);
    assert.deepEqual(track.asc, { objectType: 2, sampleRate: 48000, channels: 2 });
    assert.equal(report.confidence, "medium");
    assert.match(report.warnings.join("\n"), /48000 Hz was assumed \(set hints\.sampleRate/);
    assert.deepEqual(report.tracks[0].inferred, ["codec", "channels", "timescale"]);
    assert.deepEqual(report.tracks[0].guessed, ["sampleRate", "audioObjectType"]);
  });

  test("uses the hints", () => {
    const chunk = recordings.chromium.chunks[3];
    const { data, report } = recover(chunk, { hints: { channels: 2, preSkip: 312 } });
    const track = checkStructure(data, "hints").tracks[0];
    assert.deepEqual([track.entry, track.channels, track.preSkip], ["Opus", 2, 312]);
    assert.deepEqual(report.tracks[0].guessed, ["channels", "preSkip"]);
    const forced = recover(chunk, { hints: { codec: "opus" } });
    assert.deepEqual(forced.report.tracks[0].guessed, ["preSkip", "codec"]);
    assert.throws(() => recover(chunk, { hints: { channels: 0 } }), RangeError);
    assert.throws(() => recover(chunk, { hints: { sampleRate: -1 } }), RangeError);
  });

  test("renumbers a single track to match the donor, and rejects mismatching tracks", () => {
    // Rewrite the track_ID of the tfhd boxes of a chunk
    const chunk = Buffer.from(recordings.chromium.chunks[2]);
    const tfhd = chunk.indexOf("tfhd", 0, "latin1");
    chunk.writeUInt32BE(7, tfhd + 8);
    const synthesized = recover(chunk);
    assert.equal(checkStructure(synthesized.data, "id 7").tracks[0].id, 7);
    const { data, report } = recover(chunk, { header: recordings.chromium.donor });
    const out = checkStructure(data, "renumbered");
    assert.deepEqual([...new Set(out.samples.map((s) => s.track))], [1]);
    assert.ok(report.notes.includes("Renumbered track 7 to the header's track 1"));

    // Opus samples with an AAC header
    assert.throws(
      () => recover(recordings.chromium.chunks[2], { header: recordings.webkit.donor }),
      /Track 1 of the chunk looks like opus, but it is mp4a in the header/,
    );
    assert.throws(
      () => recover(recordings.chromium.chunks[2], { header: Buffer.from("nothing") }),
      /header donor/,
    );
  });

  test("skips garbage before and between the fragments", () => {
    const { chunks } = recordings.chromium;
    const garbage = Buffer.alloc(300, 0x6d); // "mmmm…"
    const input = Buffer.concat([
      Buffer.from("garbage before"),
      chunks[2],
      garbage,
      chunks[3],
      chunks[4],
    ]);
    const { data, report } = recover(input);
    const out = checkStructure(data, "garbage");
    assert.deepEqual(
      out.samples.map((s) => s.bytes),
      [chunks[2], chunks[3], chunks[4]].flatMap((c) => describeMp4(c).samples.map((s) => s.bytes)),
    );
    assert.equal(report.skippedBytes, "garbage before".length);
    assert.equal(report.invalidBytes, garbage.length);
    assert.equal(report.confidence, "medium");
  });

  test("keeps the complete samples of a truncated mdat", () => {
    const chunk = recordings.chromium.chunks[3];
    const samples = describeMp4(chunk).samples;
    const kept = Math.floor(samples.length / 2);
    const end = samples[kept].end - 10; // in the middle of a sample
    const { data, report } = recover(chunk.subarray(0, end));
    const out = checkStructure(data, "truncated");
    assert.deepEqual(
      out.samples.map((s) => s.bytes),
      samples.slice(0, kept).map((s) => s.bytes),
    );
    assert.equal(report.frames, kept);
    assert.equal(report.droppedFrames, samples.length - kept);
    assert.equal(report.trailingBytes, end - describeMp4(chunk).boxes[1].start);
  });

  test("fails clearly on garbage, empty and truncated input, without hanging", () => {
    const random = prng(99);
    for (let n = 0; n < 30; n++) {
      const garbage = Buffer.from(
        Array.from({ length: 1 + Math.floor(random() * 30000) }, () => Math.floor(random() * 256)),
      );
      assert.throws(() => recover(garbage), /Nothing to recover/);
    }
    assert.throws(() => recover(new Uint8Array(0)), /Nothing to recover/);
    const chunk = recordings.chromium.chunks[2];
    // Cut in the moof box, or right after it
    assert.throws(() => recover(chunk.subarray(0, 100)), /Nothing to recover/);
    assert.throws(() => recover(chunk.subarray(0, 164 + 8)), /Nothing to recover/);
    // A moof box without its beginning
    assert.throws(() => recover(chunk.subarray(1)), /Nothing to recover/);
  });
});

const isInstalled = (command: string, ...args: string[]) =>
  spawnSync(command, args, { stdio: "ignore" }).status === 0;

describe("recover outputs with ffprobe (local only)", { timeout: TIMEOUT }, () => {
  const hasTools = isInstalled("ffprobe", "-version");
  test("are read without any error", { skip: !hasTools && "ffprobe is not installed" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "mp4-tools-recover-"));
    try {
      for (const name of names) {
        const { chunks, file, donor } = recordings[name];
        const third = Math.floor(file.length / 3);
        const inputs = [...chunks.slice(1), file.subarray(third + 5, 2 * third + 9)];
        for (const [i, input] of inputs.entries()) {
          for (const options of [{ hints: hintsOf(name) }, { header: donor }]) {
            const { data, report } = recover(input, options);
            const path = join(dir, `${name}-${i}.mp4`);
            writeFileSync(path, data);
            const probe = spawnSync(
              "ffprobe",
              ["-v", "error", "-show_entries", "packet=stream_index", "-of", "csv=p=0", path],
              { encoding: "utf8" },
            );
            assert.equal(probe.status, 0, probe.stderr);
            assert.equal(probe.stderr, "", `${name} ${i}: ${probe.stderr}`);
            assert.equal(probe.stdout.trim().split("\n").length, report.frames, `${name} ${i}`);
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

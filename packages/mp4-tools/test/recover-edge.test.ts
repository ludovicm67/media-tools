/**
 * Tests of `recover` on synthetic fragments: the `tfhd`/`trun` variants that the browsers do not
 * write, malformed fragments, video tracks of a donor, and the checks of the donor's tracks.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { recover } from "../dist/index.js";
import { box, fullBox, u32, u64 } from "./helpers.ts";

interface SampleSpec {
  data: Buffer;
  duration?: number;
  flags?: number;
  cto?: number;
}

interface RunSpec {
  /** trun flags (default: data offset, duration and size). */
  flags?: number;
  version?: number;
  firstSampleFlags?: number;
  samples: SampleSpec[];
}

interface TrafSpec {
  trackId: number;
  /** tfhd flags (default: default-base-is-moof). */
  tfhdFlags?: number;
  defaultDuration?: number;
  defaultSize?: number;
  defaultFlags?: number;
  /** tfdt (default: version 1, 0); `null` for none. */
  decodeTime?: { version: number; time: number } | null;
  runs: RunSpec[];
  /** Replace the traf content (malformed trafs). */
  raw?: Buffer[];
}

const DEFAULT_TRUN = 0x000301;

/** Build a `moof` + `mdat`, with the data offsets of the runs (relative to the moof). */
const fragment = (trafs: TrafSpec[], between: Buffer[] = []): Buffer => {
  const build = (moofSize: number) => {
    let offset = moofSize + between.reduce((t, b) => t + b.length, 0) + 8;
    const trafBoxes = trafs.map((traf) => {
      if (traf.raw) {
        return box("traf", ...traf.raw);
      }
      const flags = traf.tfhdFlags ?? 0x020000;
      const tfhd = fullBox(
        "tfhd",
        0,
        flags,
        u32(traf.trackId),
        ...(flags & 0x01 ? [u64(1_000_000)] : []),
        ...(flags & 0x02 ? [u32(1)] : []),
        ...(flags & 0x08 ? [u32(traf.defaultDuration ?? 960)] : []),
        ...(flags & 0x10 ? [u32(traf.defaultSize ?? 0)] : []),
        ...(flags & 0x20 ? [u32(traf.defaultFlags ?? 0)] : []),
      );
      const decodeTime = traf.decodeTime === undefined ? { version: 1, time: 0 } : traf.decodeTime;
      const tfdt = decodeTime
        ? [
            fullBox(
              "tfdt",
              decodeTime.version,
              0,
              decodeTime.version === 1 ? u64(decodeTime.time) : u32(decodeTime.time),
            ),
          ]
        : [];
      const truns = traf.runs.map((run) => {
        const runFlags = run.flags ?? DEFAULT_TRUN;
        const fields: Buffer[] = [u32(run.samples.length)];
        if (runFlags & 0x01) fields.push(u32(offset));
        if (runFlags & 0x04) fields.push(u32(run.firstSampleFlags ?? 0));
        for (const sample of run.samples) {
          if (runFlags & 0x100) fields.push(u32(sample.duration ?? 960));
          if (runFlags & 0x200) fields.push(u32(sample.data.length));
          if (runFlags & 0x400) fields.push(u32(sample.flags ?? 0));
          if (runFlags & 0x800) fields.push(u32((sample.cto ?? 0) >>> 0));
          offset += sample.data.length;
        }
        return fullBox("trun", run.version ?? 0, runFlags, ...fields);
      });
      return box("traf", tfhd, ...tfdt, ...truns);
    });
    return box("moof", fullBox("mfhd", 0, 0, u32(1)), ...trafBoxes);
  };
  const moof = build(build(0).length);
  const data = trafs.flatMap((t) => t.runs.flatMap((r) => r.samples.map((s) => s.data)));
  return Buffer.concat([moof, ...between, box("mdat", ...data)]);
};

/** Valid Opus packets (CELT 20 ms). */
const opus = (count: number, stereo = false, from = 0): SampleSpec[] =>
  Array.from({ length: count }, (_, i) => ({
    data: Buffer.from([stereo ? 0xfc : 0xf8, from + i, 0x55, 0xaa]),
  }));

/** Samples that are neither Opus nor AAC. */
const unknown = (count: number, size = 6): SampleSpec[] =>
  Array.from({ length: count }, (_, i) => ({ data: Buffer.alloc(size, 0xe3 + (i % 2)) }));

const recovered = (data: Buffer, samples: SampleSpec[]) =>
  samples.every((s) => data.includes(s.data));

describe("recover edge cases", () => {
  test("reads the tfhd defaults and every trun field", () => {
    const samples = opus(6).map((s, i) => ({ ...s, flags: i === 0 ? 0 : 0x10000, cto: -i }));
    const variants: TrafSpec[] = [
      // Defaults in the tfhd (sample description index, duration, size, flags)
      {
        trackId: 1,
        tfhdFlags: 0x02003a,
        defaultDuration: 960,
        defaultSize: 4,
        defaultFlags: 0x10000,
        runs: [{ flags: 0x005, firstSampleFlags: 0, samples: opus(6) }],
      },
      // Every field per sample, version 0 and 1 (signed composition time offsets)
      { trackId: 1, runs: [{ flags: 0xf01, samples }] },
      {
        trackId: 1,
        decodeTime: { version: 0, time: 4800 },
        runs: [{ flags: 0xf01, version: 1, samples }],
      },
      // No tfdt
      { trackId: 1, decodeTime: null, runs: [{ samples: opus(6) }] },
    ];
    for (const [i, traf] of variants.entries()) {
      const chunk = fragment([traf]);
      const { data, report } = recover(chunk);
      assert.equal(report.frames, 6, `variant ${i}`);
      assert.ok(recovered(data, traf.runs[0].samples), `variant ${i}`);
      assert.equal(report.duration, 0.12, `variant ${i}`);
      // The output is a valid input too
      assert.equal(recover(data).report.frames, 6, `variant ${i}`);
    }
  });

  test("reads several trafs, and runs that follow the previous one", () => {
    const chunk = fragment([
      { trackId: 1, runs: [{ samples: opus(4) }, { flags: 0x300, samples: opus(4, false, 4) }] },
      // Not default-base-is-moof, no data offset: its data follows the data of the first traf
      { trackId: 2, tfhdFlags: 0, runs: [{ flags: 0x300, samples: unknown(5) }] },
    ]);
    const { data, report } = recover(chunk);
    assert.equal(report.frames, 8);
    assert.ok(recovered(data, opus(8)));
    assert.deepEqual(report.droppedTracks, [
      { id: 2, frames: 5, reason: "unknown codec (not Opus nor AAC)" },
    ]);
    assert.ok(report.warnings.includes("Dropped track(s): 2 (unknown codec (not Opus nor AAC))"));
    assert.equal(report.droppedFrames, 5);
  });

  test("assumes that absolute base data offsets point to the start of the mdat", () => {
    const chunk = fragment([
      { trackId: 1, tfhdFlags: 0x01, runs: [{ flags: 0x300, samples: opus(5) }] },
    ]);
    const { data, report } = recover(chunk);
    assert.equal(report.frames, 5);
    assert.ok(recovered(data, opus(5)));
    assert.ok(
      report.warnings.includes(
        "Track 1: absolute base data offset, assuming that the samples start the mdat",
      ),
    );
  });

  test("skips the boxes between the moof and its mdat, and between the fragments", () => {
    const free = box("free", Buffer.alloc(10));
    const chunk = Buffer.concat([
      fragment([{ trackId: 1, runs: [{ samples: opus(3) }] }], [free]),
      box("styp", "msdh", u32(0)),
      fragment([
        {
          trackId: 1,
          decodeTime: { version: 1, time: 2880 },
          runs: [{ samples: opus(3, false, 3) }],
        },
      ]),
    ]);
    const { data, report } = recover(chunk);
    assert.equal(report.frames, 6);
    assert.equal(report.fragments, 2);
    assert.equal(report.invalidBytes, 0);
    assert.ok(recovered(data, opus(6)));
  });

  test("ignores a moof that is not followed by its mdat", () => {
    const first = fragment([{ trackId: 1, runs: [{ samples: opus(3) }] }]);
    const moofOnly = first.subarray(0, first.length - (8 + 12));
    const chunk = Buffer.concat([
      moofOnly,
      fragment([{ trackId: 1, runs: [{ samples: opus(4, false, 3) }] }]),
    ]);
    const { report } = recover(chunk);
    assert.equal(report.frames, 4);
    assert.equal(report.invalidBytes, moofOnly.length);
  });

  test("handles invalid boxes after a moof, and a moof at the end of the chunk", () => {
    const valid = fragment([{ trackId: 1, runs: [{ samples: opus(4) }] }]);
    const moof = valid.subarray(0, valid.length - (8 + 16));
    // An invalid box header (size 3) instead of the mdat
    const invalid = recover(Buffer.concat([moof, u32(3), Buffer.from("xxxx"), valid]));
    assert.equal(invalid.report.frames, 4);
    assert.equal(invalid.report.invalidBytes, moof.length + 8);
    // A complete moof at the very end
    const { report } = recover(Buffer.concat([valid, moof]));
    assert.equal(report.frames, 4);
    assert.equal(report.trailingBytes, moof.length);
    assert.equal(report.droppedFrames, 4);
  });

  test("rejects malformed fragments, and resynchronizes on the next valid one", () => {
    const tfhd = fullBox("tfhd", 0, 0x020000, u32(1));
    const trun = fullBox("trun", 0, DEFAULT_TRUN, u32(1), u32(0), u32(960), u32(4));
    const malformed: Buffer[][] = [
      [trun], // no tfhd
      [fullBox("tfdt", 0, 0, u32(0)), tfhd, trun], // tfhd is not the first box
      [fullBox("tfhd", 0, 0x020000, u32(0)), trun], // track ID 0
      [fullBox("tfhd", 0, 0x020001, u32(1), u32(0)), trun], // truncated base data offset
      [tfhd], // no trun
      [tfhd, fullBox("trun", 0, DEFAULT_TRUN)], // truncated trun
      [tfhd, fullBox("trun", 0, 0x301, u32(1_000_000), u32(0))], // too many samples
      [tfhd, fullBox("trun", 0, 0x101, u32(1), u32(0), u32(960))], // no sample size
      [tfhd, fullBox("trun", 0, 0xb01, u32(1), u32(0), u32(960), u32(4))], // truncated cto
      [tfhd, box("bad!", Buffer.alloc(100))], // child box larger than the traf
      [box("tfhd"), trun], // empty tfhd
    ];
    const valid = fragment([{ trackId: 1, runs: [{ samples: opus(4) }] }]);
    for (const [i, raw] of malformed.entries()) {
      const bad = fragment([{ trackId: 1, runs: [], raw }]);
      assert.throws(() => recover(bad), /Nothing to recover/, `malformed ${i}`);
      const { report } = recover(Buffer.concat([bad, valid]));
      assert.equal(report.frames, 4, `malformed ${i}`);
      assert.equal(report.skippedBytes, bad.length, `malformed ${i}`);
    }
    // A moof with only its mfhd, an empty moof, and a moof with an invalid child box
    for (const moof of [
      box("moof", fullBox("mfhd", 0, 0, u32(1))),
      box("moof"),
      box("moof", fullBox("mfhd", 0, 0, u32(1)), u32(3), "traf"),
    ]) {
      assert.throws(
        () => recover(Buffer.concat([moof, box("mdat", Buffer.alloc(8))])),
        /Nothing to recover/,
      );
    }
    // A moof without mfhd
    const noMfhd = Buffer.from(valid);
    noMfhd.write("xxxx", 12, "latin1");
    assert.throws(() => recover(noMfhd), /Nothing to recover/);
  });

  test("forces the codec with the hints", () => {
    const chunk = fragment([{ trackId: 1, runs: [{ samples: opus(5) }] }]);
    const aac = recover(chunk, { hints: { codec: "aac", sampleRate: 48000 } });
    assert.equal(aac.report.tracks[0].codec, "aac");
    assert.ok(aac.report.tracks[0].guessed.includes("codec"));
    const irregular = fragment([
      {
        trackId: 1,
        runs: [{ samples: opus(5).map((s, i) => ({ ...s, duration: 100 + 377 * i })) }],
      },
    ]);
    assert.throws(() => recover(irregular), /Nothing to recover: no track could be identified/);
    assert.equal(recover(irregular, { hints: { codec: "opus" } }).report.tracks[0].codec, "opus");
    assert.throws(() => recover(chunk, { hints: { codec: "mp3" as "aac" } }), /Invalid hint codec/);
  });

  test("writes any AAC sampling rate, object type and channel count from the hints", () => {
    const frames = unknown(6).map((s) => ({
      data: Buffer.from([0x20, ...s.data]),
      duration: 1024,
    }));
    const chunk = fragment([{ trackId: 1, runs: [{ samples: frames }] }]);
    const { data, report } = recover(chunk, {
      // (any data starts like a valid Opus packet: the codec must be forced)
      hints: { codec: "aac", sampleRate: 100_000, audioObjectType: 5, channels: 2 },
    });
    assert.deepEqual(
      [report.tracks[0].codec, report.tracks[0].sampleRate, report.tracks[0].channels],
      ["aac", 100_000, 2],
    );
    assert.deepEqual(report.tracks[0].guessed, [
      "channels",
      "sampleRate",
      "audioObjectType",
      "codec",
    ]);
    // AudioSpecificConfig: object type 5, explicit frequency (index 15, then 24 bits), 2 channels
    const asc = Buffer.from([
      (5 << 3) | 0b111,
      0x80 | (100_000 >> 17),
      (100_000 >> 9) & 0xff,
      (100_000 >> 1) & 0xff,
      ((100_000 & 1) << 7) | (2 << 3),
    ]);
    assert.ok(data.includes(asc));
    // A sample rate above 65535 can not be written in the sample entry: 0
    const entry = data.indexOf("mp4a", 0, "latin1");
    assert.equal(data.readUInt32BE(entry + 4 + 24), 0);
  });

  test("rejects donors without usable tracks", () => {
    const chunk = fragment([{ trackId: 1, runs: [{ samples: opus(5) }] }]);
    const ftyp = box("ftyp", "isom", u32(0x200), "isom");
    // A trak without its mdia box: no track
    const incomplete = Buffer.concat([
      ftyp,
      box("moov", box("trak", fullBox("tkhd", 0, 3, Buffer.alloc(80)))),
    ]);
    assert.throws(
      () => recover(chunk, { header: incomplete }),
      /does not match the tracks of the header \(\)/,
    );
    assert.throws(() => recover(chunk, { header: ftyp }), /does not contain the ftyp and moov/);
  });

  test("checks the tracks of the donor", () => {
    const mono = recover(fragment([{ trackId: 1, runs: [{ samples: opus(5) }] }])).data;
    const stereo = fragment([{ trackId: 1, runs: [{ samples: opus(5, true) }] }]);
    assert.ok(
      recover(stereo, { header: mono }).report.warnings.includes(
        "Track 1: the header is mono, but the chunk has stereo samples",
      ),
    );
    // Two Opus tracks in the donor: track 9 of the chunk could be either of them
    const two = recover(
      fragment([
        { trackId: 1, runs: [{ samples: opus(5) }] },
        { trackId: 2, runs: [{ samples: opus(5, false, 5) }] },
      ]),
    ).data;
    assert.throws(
      () => recover(fragment([{ trackId: 9, runs: [{ samples: opus(5) }] }]), { header: two }),
      /Track 9 of the chunk \(opus\) does not match the tracks of the header \(1: Opus, 2: Opus\)/,
    );
  });

  test("keeps the video samples of a donor's track from the first sync sample", () => {
    // A donor whose track is a video track
    const donor = Buffer.from(
      recover(fragment([{ trackId: 1, runs: [{ samples: opus(5) }] }])).data,
    );
    donor.write("vide", donor.indexOf("soun", 0, "latin1"), "latin1");
    donor.write("avc1", donor.indexOf("Opus", 0, "latin1"), "latin1");
    const frames = unknown(6, 9).map((s, i) => ({ ...s, flags: i < 2 ? 0x01010000 : 0x02000000 }));
    const chunk = fragment([{ trackId: 1, runs: [{ flags: 0x701, samples: frames }] }]);
    const { data, report } = recover(chunk, { header: donor });
    assert.deepEqual([report.tracks[0].type, report.tracks[0].codec], ["video", "avc1"]);
    assert.equal(report.frames, 4);
    assert.equal(report.droppedFrames, 2);
    assert.ok(report.notes.includes("Track 1: dropped 2 sample(s) before the first sync sample"));
    assert.ok(recovered(data, frames.slice(2)));
    // Without any sync sample
    const noSync = fragment([
      { trackId: 1, runs: [{ flags: 0x701, samples: frames.slice(0, 2) }] },
    ]);
    assert.throws(() => recover(noSync, { header: donor }), /no complete sample of a known track/);
  });

  test("logs what it does in debug mode", (t) => {
    const debug = t.mock.method(console, "debug", () => {});
    recover(fragment([{ trackId: 1, runs: [{ samples: opus(5) }] }]), { debug: true });
    assert.match(String(debug.mock.calls[0].arguments[0]), /\[mp4-tools\] recover/);
  });
});

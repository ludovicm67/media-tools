/**
 * Tests of `recover` on synthetic WebM data: codecs that the fixtures do not have (VP9), and
 * the edge cases of the resynchronization, of the codec detection and of the header donors.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, recover } from "../dist/index.js";
import {
  ID,
  concat,
  ebmlHeader,
  el,
  segmentInfoAndTracks,
  simpleBlock,
  str,
  uint,
  type Bytes,
} from "./helpers/ebml.ts";
import { loadFixture } from "./helpers/webm.ts";

const CRC32 = 0xbf;
const Void = 0xec;

/** A valid Opus packet (CELT 20 ms, mono or stereo). */
const opus = (i: number, stereo = false): number[] => [stereo ? 0xfc : 0xf8, i, 0x55, 0xaa, i];

/** An unknown-size Cluster. */
const cluster = (timecode: number, ...children: Bytes[]): Uint8Array =>
  el(ID.Cluster, [uint(ID.Timecode, timecode), ...children], { unknown: true });

/** Opus blocks of a track, every `step` timestamp units from `from`. */
const opusBlocks = (track: number, count: number, step = 20, from = 0, stereo = false) =>
  Array.from({ length: count }, (_, i) => simpleBlock(track, from + i * step, opus(i, stereo)));

/** Write bits (most significant first). */
const bits = (fields: [value: number, count: number][]): number[] => {
  const out: number[] = [];
  let bit = 0;
  for (const [value, count] of fields) {
    for (let i = count - 1; i >= 0; i--) {
      if (bit % 8 === 0) out.push(0);
      out[out.length - 1] |= ((value >> i) & 1) << (7 - (bit % 8));
      bit++;
    }
  }
  return out;
};

/** A VP9 keyframe uncompressed header (VP9 bitstream specification, section 6.2). */
const vp9Keyframe = (profile: number, width: number, height: number, colorSpace = 2) =>
  bits([
    [2, 2], // frame_marker
    [profile & 1, 1],
    [profile >> 1, 1],
    ...(profile === 3 ? ([[0, 1]] as [number, number][]) : []),
    [0, 1], // show_existing_frame
    [0, 1], // frame_type: KEY_FRAME
    [1, 1], // show_frame
    [0, 1], // error_resilient_mode
    [0x49, 8],
    [0x83, 8],
    [0x42, 8],
    ...(profile >= 2 ? ([[0, 1]] as [number, number][]) : []),
    [colorSpace, 3],
    ...((colorSpace !== 7 ? [[0, 1]] : []) as [number, number][]),
    ...((profile === 1 || profile === 3 ? [[0, colorSpace !== 7 ? 3 : 1]] : []) as [
      number,
      number,
    ][]),
    [width - 1, 16],
    [height - 1, 16],
    [0, 8],
  ]);

/** A VP9 interframe (frame_type 1). */
const vp9Interframe = (i: number) => [
  ...bits([
    [2, 2],
    [0, 2],
    [0, 1],
    [1, 1],
    [1, 1],
    [0, 1],
  ]),
  i,
];

/** The tracks and blocks of a recovered file. */
const describe_ = (data: Uint8Array) => {
  const tracks: Record<string, unknown>[] = [];
  const blocks: { track: number; payload: string }[] = [];
  let track: Record<string, unknown> = {};
  for (const [kind, tag] of decode(data).decoded) {
    if (kind === "start" && tag.name === "TrackEntry") track = {};
    if (kind === "end" && tag.name === "TrackEntry") tracks.push(track);
    if (kind !== "tag") continue;
    if (["TrackNumber", "CodecID", "PixelWidth", "PixelHeight", "Channels"].includes(tag.name)) {
      track[tag.name] = tag.value;
    }
    if (tag.name === "SimpleBlock") {
      blocks.push({
        track: tag.track as number,
        payload: Buffer.from(tag.payload as Uint8Array).toString("hex"),
      });
    }
  }
  return { tracks, blocks };
};

const opusTracks = el(ID.Tracks, [
  el(ID.TrackEntry, [uint(ID.TrackNumber, 1), uint(ID.TrackType, 2), str(ID.CodecID, "A_OPUS")]),
]);

const hex = (bytes: Bytes) => Buffer.from(bytes).toString("hex");

describe("recover edge cases", () => {
  test("synthesizes VP9 tracks from their keyframes (profiles 0 to 3)", () => {
    for (const [profile, colorSpace] of [
      [0, 2],
      [1, 2],
      [1, 7],
      [2, 1],
      [3, 2],
    ]) {
      const label = `profile ${profile}, color space ${colorSpace}`;
      const keyframe = vp9Keyframe(profile, 320, 240, colorSpace);
      const chunk = cluster(
        0,
        simpleBlock(1, 0, vp9Interframe(0), 0), // before the keyframe: dropped
        ...opusBlocks(2, 6),
        simpleBlock(1, 33, keyframe),
        simpleBlock(1, 66, vp9Interframe(1), 0),
      );
      const { data, report } = recover(chunk);
      const out = describe_(data);
      assert.deepEqual(
        out.tracks,
        [
          { TrackNumber: 1, CodecID: "V_VP9", PixelWidth: 320, PixelHeight: 240 },
          { TrackNumber: 2, CodecID: "A_OPUS", Channels: 1 },
        ],
        label,
      );
      assert.deepEqual(
        out.blocks.filter((b) => b.track === 1).map((b) => b.payload),
        [hex(keyframe), hex(vp9Interframe(1))],
        label,
      );
      assert.equal(report.droppedFrames, 1, label);
      assert.ok(
        report.notes.includes("Track 1: dropped 1 video frame(s) before the first keyframe"),
      );
    }
  });

  test("ignores frames that are not VP9 keyframes", () => {
    const keyframe = vp9Keyframe(0, 16, 16);
    const broken = [
      keyframe.slice(0, 4), // cut in the sync code
      [keyframe[0] & 0x3f, ...keyframe.slice(1)], // bad frame marker
      [keyframe[0], 0x00, ...keyframe.slice(2)], // bad sync code
      [
        ...bits([
          [2, 2],
          [1, 1],
          [1, 1],
          [1, 1],
        ]),
        0,
        0,
        0,
      ], // profile 3, reserved bit set
      [
        ...bits([
          [2, 2],
          [0, 2],
          [1, 1],
        ]),
        0,
        0,
        0,
      ], // show_existing_frame
    ];
    const chunk = cluster(
      0,
      ...opusBlocks(2, 6),
      ...broken.map((frame, i) => simpleBlock(1, i * 33, frame, 0)),
    );
    const { report } = recover(chunk);
    assert.deepEqual(
      report.tracks.map((t) => t.id),
      [2],
    );
    assert.equal(report.droppedTracks[0].id, 1);
  });

  test("infers a TimecodeScale that is not 1 ms from the Opus durations", () => {
    // 20 ms packets every 200 units: 100 µs units
    const { data, report } = recover(cluster(0, ...opusBlocks(1, 8, 200)));
    assert.equal(report.timecodeScale, 100_000);
    assert.ok(report.tracks[0].inferred.includes("timecodeScale"));
    const scale = decode(data).decoded.find(([, tag]) => tag.name === "TimecodeScale");
    assert.equal(scale?.[1].value, 100_000);
    // Durations that match no scale: not Opus
    const irregular = [0, 20, 27, 100, 101, 180].map((t, i) => simpleBlock(1, t, opus(i)));
    assert.throws(() => recover(cluster(0, ...irregular)), /durations of the packets/);
  });

  test("skips the elements that are not blocks, and stops at another recording", () => {
    const chunk = concat(
      el(ID.Cluster, [el(CRC32, [1, 2, 3, 4]), uint(ID.Timecode, 0), ...opusBlocks(1, 3)], {
        unknown: true,
      }),
      el(Void, [0, 0, 0]),
      ...opusBlocks(1, 3, 20, 60),
      el(ID.Cues, [0, 0]), // top-level: ends the Cluster
      uint(ID.Timecode, 5), // outside of a Cluster: garbage
      cluster(120, ...opusBlocks(1, 3)),
      ebmlHeader(), // another recording
      cluster(0, ...opusBlocks(1, 3)),
    );
    const { data, report } = recover(chunk);
    assert.equal(describe_(data).blocks.length, 9);
    assert.ok(report.invalidBytes > ebmlHeader().length);
    // A skippable element cut by the end of the data
    const cut = concat(
      cluster(0, ...opusBlocks(1, 4)),
      el(
        Void,
        Array.from({ length: 20 }, () => 0),
      ),
    );
    const truncated = recover(cut.subarray(0, cut.length - 5));
    assert.equal(truncated.report.trailingBytes, 22 - 5);
    assert.equal(truncated.report.frames, 4);
  });

  test("resynchronizes on a Cluster with a CRC-32, not on broken Clusters", () => {
    const blocks = opusBlocks(1, 4);
    const broken = [
      el(ID.Cluster, [el(CRC32, [1, 2, 3, 4]), el(CRC32, [1, 2, 3, 4])], { unknown: true }),
      el(ID.Cluster, [el(Void, [0])], { unknown: true }),
      el(
        ID.Cluster,
        [
          el(
            ID.Timecode,
            Array.from({ length: 9 }, () => 0),
          ),
        ],
        { unknown: true },
      ),
    ];
    for (const garbage of broken) {
      const chunk = concat(
        [0x42, 0x42, 0x42],
        garbage,
        Array.from({ length: 20 }, () => 0x42),
        el(ID.Cluster, [el(CRC32, [1, 2, 3, 4]), uint(ID.Timecode, 0), ...blocks], {
          unknown: true,
        }),
      );
      const { report } = recover(chunk);
      assert.equal(report.frames, 4);
      assert.equal(report.clusters, 1);
    }
  });

  test("checks the tracks of the donor", () => {
    const donor = (tracks: Uint8Array) =>
      concat(ebmlHeader(), el(ID.Segment, [tracks], { unknown: true }));
    // Two Opus tracks in the donor: track 5 of the chunk could be either of them
    assert.throws(
      () =>
        recover(cluster(0, ...opusBlocks(5, 6)), { header: donor(segmentInfoAndTracks([1, 2])) }),
      /Track 5 of the chunk \(opus\) does not match the tracks of the header \(1: A_OPUS, 2: A_OPUS\)/,
    );
    // Stereo packets with a mono donor
    const { report } = recover(cluster(0, ...opusBlocks(1, 6, 20, 0, true)), {
      header: loadFixture("chromium-audio-donor.webm"),
    });
    assert.ok(
      report.warnings.includes("Track 1: the header is mono, but the chunk has stereo packets"),
    );
    // A video track of the donor, with frames that are not VP8/VP9: keyframes from the flags
    const av1 = donor(
      el(ID.Tracks, [
        el(ID.TrackEntry, [
          uint(ID.TrackNumber, 1),
          uint(ID.TrackType, 1),
          str(ID.CodecID, "V_AV1"),
        ]),
      ]),
    );
    const frames = cluster(
      0,
      simpleBlock(1, 0, [1, 2, 3], 0),
      simpleBlock(1, 33, [4, 5, 6], 0x80),
      simpleBlock(1, 66, [7, 8, 9], 0),
    );
    const video = recover(frames, { header: av1 });
    assert.deepEqual(
      describe_(video.data).blocks.map((b) => b.payload),
      ["040506", "070809"],
    );
    assert.equal(video.report.tracks[0].codec, "av1");
  });

  test("rejects donors without a usable header", () => {
    const chunk = cluster(0, ...opusBlocks(1, 6));
    const donors = [
      concat(ebmlHeader(), el(ID.Info, [])), // no Segment
      concat(ebmlHeader(), el(ID.Segment, [segmentInfoAndTracks()], { unknown: true })).subarray(
        0,
        60,
      ), // cut in the Info
      concat(ebmlHeader(), el(ID.Segment, [el(ID.Tracks, [[0xff]])], { unknown: true })), // bad Tracks
    ];
    for (const donor of donors) {
      assert.throws(() => recover(chunk, { header: donor }), /header donor/);
    }
  });

  test("keeps an Info element that it can not read as it is", () => {
    // A ChapterTranslate with an unknown size, at the end of the Info
    const info = el(ID.Info, [
      uint(ID.TimecodeScale, 1_000_000),
      el(0x6924, [], { unknown: true }),
    ]);
    const donor = concat(ebmlHeader(), el(ID.Segment, [info, opusTracks], { unknown: true }));
    const { data } = recover(cluster(0, ...opusBlocks(1, 6)), { header: donor });
    assert.ok(Buffer.from(data).includes(Buffer.from(info)));
    // No Duration can be added to it, but the Clusters are indexed
    const names = decode(data).decoded.map(([, tag]) => tag.name);
    assert.ok(!names.includes("Duration"));
    assert.ok(names.includes("CuePoint"));
  });

  test("logs what it does in debug mode", (t) => {
    const debug = t.mock.method(console, "debug", () => {});
    recover(cluster(0, ...opusBlocks(1, 6)), { debug: true });
    assert.match(String(debug.mock.calls[0].arguments[0]), /\[webm-tools\] recover/);
  });
});

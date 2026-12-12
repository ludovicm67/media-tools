import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { decode, fix, fixDuration, WebMDecodeError, type TagObject } from "../dist/index.js";
import {
  blockContent,
  cluster,
  concat,
  ebmlHeader,
  el,
  ID,
  int,
  prng,
  segmentInfoAndTracks,
  simpleBlock,
  str,
  uint,
  webmFile,
} from "./helpers/ebml.ts";
import {
  chainFix,
  completeBlocks,
  loadFixture,
  loadRecording,
  splitAt,
  type BlockInfo,
} from "./helpers/webm.ts";

const FIXTURES = [
  "chromium-audio.webm",
  "chromium-av.webm",
  "firefox-audio.webm",
  "ffmpeg-multicluster.webm",
];
const RECORDINGS = ["chromium-audio", "chromium-av", "firefox-audio"];

/**
 * Maximum error on a duration (in ms): one frame. Opus frame durations are exact (up to the 1 ms
 * jitter of the recordings); the duration of the last frame of a video track is estimated from the
 * time between its last two frames (the fake camera produces frames every 49 to 150 ms); the
 * DiscardPadding of the last frame of the ffmpeg file (13.5 ms) is subtracted from its duration.
 */
const TOLERANCE_MS: Record<string, number> = {
  "chromium-audio": 1,
  "chromium-av": 150,
  "firefox-audio": 1,
  "ffmpeg-multicluster": 14,
};

const toleranceOf = (name: string): number => TOLERANCE_MS[name.replace(/\.webm$/, "")];

/**
 * Check a Duration against the expected end of the media.
 *
 * Without DefaultDuration (which MediaRecorder doesn't write), the duration of a video frame is only
 * known from the next one: when the last frame of the video track is its only frame, the Duration
 * can be the start of that frame (and there is no Duration when it is 0).
 *
 * @param duration The Duration.
 * @param blocks Complete blocks.
 * @param expected Expected end, and timestamp of the latest block.
 * @param tolerance Maximum error.
 */
const checkDuration = (
  duration: number | undefined,
  blocks: BlockInfo[],
  expected: { end: number; lastAbs: number },
  tolerance: number,
): void => {
  const { end, lastAbs } = expected;
  const video = tolerance > TOLERANCE_MS["ffmpeg-multicluster"];
  if (blocks.length === 0) {
    assert.equal(duration, undefined, "no Duration without a complete block");
  } else if (duration === undefined) {
    assert.ok(video && lastAbs === 0, "the output has a Duration");
  } else {
    assert.ok(
      video ? duration >= lastAbs : duration > lastAbs,
      `duration ${duration} > last block ${lastAbs}`,
    );
    assert.ok(
      Math.abs(duration - end) <= tolerance,
      `duration ${duration}, expected ${end} (± ${tolerance})`,
    );
  }
};

interface Structure {
  truncated: boolean;
  ebml: TagObject;
  segment: TagObject;
  /** Direct children of the Segment. */
  children: TagObject[];
  /** Names of the direct children of the first Info element. */
  infoChildren: TagObject[];
  durations: TagObject[];
  clusters: TagObject[];
  cuePoints: Array<{ time: number; track: number; position: number }>;
}

/**
 * Decode data and extract what the tests look at.
 *
 * @param bytes Data.
 * @returns The structure of the data.
 */
const structure = (bytes: Uint8Array): Structure => {
  const { decoded, truncated } = decode(bytes);
  const stack: TagObject[] = [];
  const result: Partial<Structure> & Omit<Structure, "ebml" | "segment"> = {
    truncated,
    children: [],
    infoChildren: [],
    durations: [],
    clusters: [],
    cuePoints: [],
  };
  let cuePoint: { time: number; track: number; position: number } | null = null;
  for (const [kind, tag] of decoded) {
    if (kind === "end") {
      stack.pop();
      if (tag.name === "CuePoint" && cuePoint !== null) {
        result.cuePoints.push(cuePoint);
      }
      continue;
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      result.ebml ??= tag.name === "EBML" ? tag : undefined;
      result.segment ??= tag.name === "Segment" ? tag : undefined;
    } else if (parent === result.segment) {
      result.children.push(tag);
      if (tag.name === "Cluster") {
        result.clusters.push(tag);
      }
    } else if (
      parent.name === "Info" &&
      parent === result.children.find((c) => c.name === "Info")
    ) {
      result.infoChildren.push(tag);
    }
    switch (tag.name) {
      case "Duration":
        result.durations.push(tag);
        break;
      case "CuePoint":
        cuePoint = { time: -1, track: -1, position: -1 };
        break;
      case "CueTime":
        (cuePoint as { time: number }).time = Number(tag.value);
        break;
      case "CueTrack":
        (cuePoint as { track: number }).track = Number(tag.value);
        break;
      case "CueClusterPosition":
        (cuePoint as { position: number }).position = Number(tag.value);
        break;
      default:
        break;
    }
    if (kind === "start") {
      stack.push(tag);
    }
  }
  assert.ok(result.ebml, "has an EBML header");
  assert.ok(result.segment, "has a Segment");
  return result as Structure;
};

/**
 * Get the value of the single Duration element of the data, and check that it is well-formed
 * (an 8-byte float, in the first Info element).
 *
 * @param bytes Data.
 * @returns The duration, or `undefined` if there is no Duration element.
 */
const durationOf = (bytes: Uint8Array): number | undefined => {
  const { durations, infoChildren } = structure(bytes);
  assert.ok(durations.length <= 1, "at most one Duration element");
  const [duration] = durations;
  if (duration === undefined) {
    return undefined;
  }
  assert.ok(infoChildren.includes(duration), "the Duration is in the Info element");
  assert.equal(duration.type, "f");
  assert.equal(duration.dataSize, 8);
  assert.equal(typeof duration.value, "number");
  assert.ok((duration.value as number) > 0, "the Duration is greater than 0");
  return duration.value as number;
};

/**
 * Expected end of the media, computed from the original recording: the timestamp of the last
 * complete block of each track, plus the time until the next block of the same track in the
 * recording (or the time since the previous one, for the last block of the recording).
 *
 * @param blocks Complete blocks of the output.
 * @param originalBlocks Complete blocks of the original recording.
 * @param firstIndex Index, in the original recording, of the first block of the output.
 * @returns The expected end, and the timestamp of the latest block.
 */
const expectedEnd = (
  blocks: BlockInfo[],
  originalBlocks: BlockInfo[],
  firstIndex: number,
): { end: number; lastAbs: number } => {
  const lastIndexByTrack = new Map<number, number>();
  for (const [i, block] of blocks.entries()) {
    lastIndexByTrack.set(block.track, i);
  }
  let end = -Infinity;
  for (const [track, i] of lastIndexByTrack) {
    const originalIndex = firstIndex + i;
    const original = originalBlocks[originalIndex];
    const sameTrack = (b: BlockInfo): boolean => b.track === track;
    const next = originalBlocks.slice(originalIndex + 1).find(sameTrack);
    const previous = originalBlocks.slice(0, originalIndex).findLast(sameTrack);
    const frame = next ? next.abs - original.abs : previous ? original.abs - previous.abs : 0;
    end = Math.max(end, blocks[i].abs + frame);
  }
  return { end, lastAbs: Math.max(...blocks.map((b) => b.abs)) };
};

/**
 * Get the number and type of the tracks.
 *
 * @param bytes Data.
 * @returns Tracks, in order.
 */
const trackTypes = (bytes: Uint8Array): Array<{ number: number; type: number }> => {
  const tracks: Array<{ number: number; type: number }> = [];
  for (const [kind, tag] of decode(bytes).decoded) {
    if (tag.name === "TrackEntry" && kind === "start") {
      tracks.push({ number: -1, type: -1 });
    } else if (tag.name === "TrackNumber") {
      tracks[tracks.length - 1].number = Number(tag.value);
    } else if (tag.name === "TrackType") {
      tracks[tracks.length - 1].type = Number(tag.value);
    }
  }
  return tracks;
};

/**
 * Whether data is cut in the middle of an element (other than the Segment, whose real size can be
 * written).
 *
 * @param bytes Data.
 * @returns `true` if an element is cut.
 */
const isCut = (bytes: Uint8Array): boolean =>
  decode(bytes).lastStartBuffer.length > 0 ||
  structure(bytes).clusters.some((tag) => !tag.unknownSize && tag.end > bytes.length);

/**
 * Check the Cues of data: one CuePoint per Cluster that has a (complete) keyframe of the cue track
 * (the first video track, else the first track; every frame of an audio track counts), with the
 * time of that keyframe and the exact position of the Cluster; the Cues come right before the
 * first Cluster, with fixed-size values; there is no SeekHead.
 *
 * @param data Data.
 * @param expected Whether Cues are expected (if there is a Cluster to index).
 */
const checkCues = (data: Uint8Array, expected: boolean): void => {
  // A trailing incomplete Cues element (of the original data) is kept as is: it is completed in
  // the next output of `fix`
  const last = structure(data).children.at(-1);
  const bytes =
    last?.name === "Cues" && last.end > data.length ? data.subarray(0, last.start) : data;
  const s = structure(bytes);
  const segmentDataStart = s.segment.dataStart ?? -1;
  assert.ok(!s.children.some((tag) => tag.name === "SeekHead"), "no SeekHead");
  const cuesElements = s.children.filter((tag) => tag.name === "Cues");
  if (!expected) {
    assert.deepEqual(cuesElements, [], "no Cues");
    return;
  }
  const tracks = trackTypes(bytes);
  const cueTrack = tracks.find(({ type }) => type === 1) ?? tracks[0];
  const expectedCues = s.clusters.flatMap((tag) => {
    // A Cluster can be decoded on its own
    let timecode = 0;
    let group: { block: TagObject | null; reference: boolean } | null = null;
    const blocks: Array<{ block: TagObject; keyframe: boolean }> = [];
    for (const [kind, child] of decode(bytes.subarray(tag.start, tag.end)).decoded) {
      if (child.name === "Timecode") {
        timecode = Number(child.value);
      } else if (child.name === "SimpleBlock") {
        blocks.push({ block: child, keyframe: child.keyframe === true });
      } else if (child.name === "BlockGroup" && kind === "start") {
        group = { block: null, reference: false };
      } else if (child.name === "BlockGroup" && kind === "end" && group?.block) {
        if (!child.incomplete) {
          blocks.push({ block: group.block, keyframe: !group.reference });
        }
      } else if (child.name === "Block" && group !== null) {
        group.block = child;
      } else if (child.name === "ReferenceBlock" && group !== null) {
        group.reference = true;
      }
    }
    const first = blocks.find(
      ({ block, keyframe }) =>
        block.track === cueTrack.number &&
        typeof block.value === "number" &&
        (keyframe || cueTrack.type !== 1),
    );
    return first === undefined
      ? []
      : [
          {
            time: Math.max(0, timecode + Number(first.block.value)),
            track: cueTrack.number,
            position: tag.start - segmentDataStart,
          },
        ];
  });
  assert.deepEqual(s.cuePoints, expectedCues, "Cues");
  if (expectedCues.length === 0) {
    assert.deepEqual(cuesElements, [], "no Cues without a Cluster to index");
    return;
  }
  assert.equal(cuesElements.length, 1);
  const firstCluster = s.children.findIndex((tag) => tag.name === "Cluster");
  assert.equal(s.children[firstCluster - 1], cuesElements[0], "the Cues are before the Clusters");
  for (const [kind, tag] of decode(bytes).decoded) {
    if (kind === "tag" && ["CueTime", "CueTrack", "CueClusterPosition"].includes(tag.name)) {
      assert.equal(tag.dataSize, 8, `${tag.name} is written on 8 bytes`);
    }
  }
};

/**
 * Check the Duration and the Cues of the outputs of chained `fix` calls over chunks of a recording.
 *
 * @param original The recording.
 * @param chunks Its chunks.
 * @param tolerance Maximum error.
 */
const checkChainDurations = (
  original: Uint8Array,
  chunks: Uint8Array[],
  tolerance: number,
): void => {
  const originalBlocks = completeBlocks(original);
  let seen = 0;
  for (const [index, output] of chainFix(chunks).entries()) {
    const blocks = completeBlocks(output);
    if (index > 0) {
      const expected = blocks.length > 0 ? expectedEnd(blocks, originalBlocks, seen) : null;
      checkDuration(durationOf(output), blocks, expected ?? { end: 0, lastAbs: 0 }, tolerance);
      checkCues(output, true);
    }
    seen += blocks.length;
  }
};

/**
 * Remove the Cues element of data.
 *
 * @param bytes Data.
 * @returns The data without its Cues element.
 */
const withoutCues = (bytes: Uint8Array): Buffer => {
  const cues = structure(bytes).children.find((tag) => tag.name === "Cues");
  return cues === undefined
    ? Buffer.from(bytes)
    : Buffer.concat([bytes.subarray(0, cues.start), bytes.subarray(cues.end)]);
};

/**
 * Remove the Info element of data.
 *
 * @param bytes Data.
 * @returns The data without its Info element.
 */
const withoutInfo = (bytes: Uint8Array): Buffer => {
  const info = structure(bytes).children.find((tag) => tag.name === "Info");
  assert.ok(info);
  return Buffer.concat([bytes.subarray(0, info.start), bytes.subarray(info.end)]);
};

describe("fix() writes the duration of its outputs", () => {
  for (const name of RECORDINGS) {
    const { file, chunks } = loadRecording(name);

    test(`${name}: every output of the chain has a correct Duration`, () => {
      checkChainDurations(file, chunks, toleranceOf(name));
    });

    test(`${name}: only the Info and Cues elements change (the media data is the same)`, () => {
      let prev = chunks[0];
      let prevWithout = chunks[0];
      const originalInfo = structure(file).infoChildren.filter((tag) => tag.name !== "Duration");
      for (const chunk of chunks.slice(1)) {
        const output = fix(prev, chunk);
        const outputWithout = fix(prevWithout, chunk, { duration: false, cues: false });
        // The Cues are added before the first Cluster, the Duration in the Info element
        assert.deepEqual(withoutInfo(withoutCues(output)), withoutInfo(outputWithout));
        assert.deepEqual(
          withoutCues(output),
          Buffer.from(fix(prev, chunk, { cues: false })),
          "the Cues are the only difference with cues: false",
        );
        // The Info element keeps its other children, in the same order
        const infoChildren = structure(output).infoChildren;
        assert.deepEqual(
          infoChildren
            .filter((tag) => tag.name !== "Duration")
            .map((tag) => Buffer.from(output.subarray(tag.start, tag.end))),
          originalInfo.map((tag) => Buffer.from(file.subarray(tag.start, tag.end))),
        );
        assert.equal(structure(outputWithout).durations.length, name === "firefox-audio" ? 1 : 0);
        prev = output;
        prevWithout = outputWithout;
      }
    });
  }

  test("firefox-audio: the Duration written by Firefox (0) is replaced", () => {
    const { chunks } = loadRecording("firefox-audio");
    const [, output] = chainFix(chunks.slice(0, 2));
    const names = (bytes: Uint8Array): string[] =>
      structure(bytes).infoChildren.map((tag) => tag.name);
    assert.deepEqual(names(chunks[0]), ["TimecodeScale", "Duration", "MuxingApp", "WritingApp"]);
    // The Duration is the last child of Info
    assert.deepEqual(names(output), ["TimecodeScale", "MuxingApp", "WritingApp", "Duration"]);
    assert.equal(structure(chunks[0]).durations[0].value, 0, "Firefox writes 0, which is invalid");
    assert.ok((durationOf(output) ?? 0) > 0);
  });

  for (const name of FIXTURES) {
    const file = loadFixture(name);
    const headerLength = decode(file).headerBuffer.length;
    test(`${name}: random multi-chunk splits`, { timeout: 60_000 }, () => {
      const random = prng(0xd0);
      for (let iteration = 0; iteration < 100; iteration += 1) {
        const count = 1 + Math.floor(random() * 20);
        const offsets = new Set<number>();
        for (let i = 0; i < count; i += 1) {
          offsets.add(headerLength + Math.floor(random() * (file.length - headerLength)));
        }
        const chunks = splitAt(
          file,
          [...offsets].sort((a, b) => a - b),
        );
        checkChainDurations(file, chunks, toleranceOf(name));
      }
    });
  }

  test("is idempotent when chaining: each output has a single Duration", () => {
    const { chunks } = loadRecording("chromium-audio");
    const outputs = chainFix(chunks);
    for (const output of outputs.slice(1)) {
      assert.equal(structure(output).durations.length, 1);
      // fix() of an output with an empty next chunk: same header, same Duration
      const again = fix(output, new Uint8Array(0));
      assert.equal(
        durationOf(again),
        completeBlocks(again).length > 0 ? durationOf(output) : undefined,
      );
    }
  });

  test("writes no Duration (a Void element instead) when there is no complete block", () => {
    const header = webmFile([]);
    for (const next of [
      new Uint8Array(0),
      cluster({ timecode: 0, blocks: [] }),
      simpleBlock(1, 0, [1]).subarray(0, 3),
    ]) {
      const output = fix(header, next);
      assert.equal(durationOf(output), undefined);
      const voids = structure(output).infoChildren.filter((tag) => tag.name === "Void");
      assert.equal(voids.length, 1);
      assert.equal(voids[0].end - voids[0].start, 11);
    }
  });

  test("the trailing incomplete block does not count", () => {
    const recording = webmFile([
      { timecode: 0, blocks: [{ timestamp: 0 }, { timestamp: 20 }, { timestamp: 40 }] },
    ]);
    const header = webmFile([]);
    // Cut in the middle of the last block
    const output = fix(header, recording.subarray(header.length, recording.length - 2));
    // TOC byte 0 (the first byte of the payloads of the helper): 10 ms Opus frames
    assert.equal(durationOf(output), 30);
    assert.equal(durationOf(fix(header, recording.subarray(header.length))), 50);
  });

  test("removes the CRC-32 of the Info element (it would be wrong)", () => {
    const info = el(ID.Info, [el(ID.CRC32, [1, 2, 3, 4]), uint(ID.TimecodeScale, 1000000)]);
    const tracks = segmentInfoAndTracks().subarray(
      el(ID.Info, [
        uint(ID.TimecodeScale, 1000000),
        str(ID.MuxingApp, "test"),
        str(ID.WritingApp, "test"),
      ]).length,
    );
    const header = concat(ebmlHeader(), el(ID.Segment, [info, tracks], { unknown: true }));
    const output = fix(header, cluster({ timecode: 0, blocks: [{ timestamp: 0 }] }));
    assert.deepEqual(
      structure(output).infoChildren.map((tag) => tag.name),
      ["TimecodeScale", "Duration"],
    );
    assert.equal(durationOf(output), 10);
  });
});

/**
 * Build a file with a single track.
 *
 * @param trackEntry Children of the TrackEntry (besides TrackNumber 1).
 * @param clusters Content of the clusters (after their Timecode).
 * @param timecodeScale TimecodeScale.
 * @returns Bytes.
 */
const singleTrackFile = (
  trackEntry: Uint8Array[],
  clusters: Array<{ timecode: number; content: Uint8Array[] }>,
  timecodeScale = 1000000,
): Uint8Array =>
  concat(
    ebmlHeader(),
    el(
      ID.Segment,
      [
        el(ID.Info, [uint(ID.TimecodeScale, timecodeScale)]),
        el(ID.Tracks, [
          el(ID.TrackEntry, [uint(ID.TrackNumber, 1), uint(ID.TrackUID, 1), ...trackEntry]),
        ]),
        ...clusters.map(({ timecode, content }) =>
          el(ID.Cluster, [uint(ID.Timecode, timecode), ...content], { unknown: true }),
        ),
      ],
      { unknown: true },
    ),
  );

const VIDEO = [uint(ID.TrackType, 1), str(ID.CodecID, "V_VP8")];
const OPUS = [uint(ID.TrackType, 2), str(ID.CodecID, "A_OPUS")];
/** An Opus packet of one 20 ms frame (TOC: configuration 1, code 0). */
const OPUS_20MS = [0x08, 0xaa];

describe("duration of the last frame", () => {
  const videoBlocks = [0, 40, 100].map((t) => simpleBlock(1, t, [0x10, t]));

  test("video: DefaultDuration, else the time between the last two frames", () => {
    const withDefault = singleTrackFile(
      [...VIDEO, uint(ID.DefaultDuration, 40_000_000)],
      [{ timecode: 0, content: videoBlocks }],
    );
    assert.equal(durationOf(fixDuration(withDefault)), 140);
    const withoutDefault = singleTrackFile(VIDEO, [{ timecode: 0, content: videoBlocks }]);
    assert.equal(durationOf(fixDuration(withoutDefault)), 160);
    // A single frame, without DefaultDuration: its duration is unknown
    const single = singleTrackFile(VIDEO, [{ timecode: 5, content: [simpleBlock(1, 0, [1])] }]);
    assert.equal(durationOf(fixDuration(single)), 5);
  });

  test("BlockDuration, and DiscardPadding (like ffmpeg)", () => {
    const group = (timestamp: number, extra: Uint8Array[]): Uint8Array =>
      el(ID.BlockGroup, [el(ID.Block, blockContent(1, timestamp, OPUS_20MS, 0)), ...extra]);
    const withBlockDuration = singleTrackFile(OPUS, [
      {
        timecode: 0,
        content: [simpleBlock(1, 0, OPUS_20MS), group(20, [uint(ID.BlockDuration, 50)])],
      },
    ]);
    assert.equal(durationOf(fixDuration(withBlockDuration)), 70);
    const withPadding = singleTrackFile(OPUS, [
      {
        timecode: 0,
        content: [simpleBlock(1, 0, OPUS_20MS), group(20, [int(ID.DiscardPadding, 13_500_000, 4)])],
      },
    ]);
    assert.equal(durationOf(fixDuration(withPadding)), 26.5);
  });

  test("Opus: the duration is read from the packet, in TimecodeScale units", () => {
    // TOC 0x0b: configuration 1 (20 ms), code 3, 3 frames: 60 ms
    const packet = [0x0b, 0x03, 0xaa];
    const file = singleTrackFile(
      OPUS,
      [{ timecode: 0, content: [simpleBlock(1, 0, packet), simpleBlock(1, 120, packet)] }],
      500_000,
    );
    assert.equal(durationOf(fixDuration(file)), 240);
  });

  test("several tracks: the end of the track that ends last", () => {
    const file = webmFile(
      [
        {
          timecode: 0,
          blocks: [
            { track: 1, timestamp: 0 },
            { track: 2, timestamp: 10 },
            { track: 1, timestamp: 20 },
            { track: 2, timestamp: 30 },
          ],
        },
      ],
      [1, 2],
    );
    // TOC byte 0: configuration 0 (10 ms)
    assert.equal(durationOf(fixDuration(file)), 40);
  });
});

/**
 * Check the result of `fixDuration` on a complete file.
 *
 * @param input Input.
 * @param output Output.
 * @param cues Whether Cues are expected.
 */
const checkCompleteFile = (input: Uint8Array, output: Uint8Array, cues: boolean): void => {
  const s = structure(output);
  assert.equal(s.truncated, false);
  const segmentDataStart = s.segment.dataStart ?? -1;
  // Known Segment size, which is the real one
  assert.equal(s.segment.unknownSize, undefined);
  assert.equal(s.segment.end, output.length);
  assert.equal(segmentDataStart - s.segment.start, 12);
  // Known Cluster sizes
  assert.ok(s.clusters.length > 0);
  for (const tag of s.clusters) {
    assert.equal(tag.unknownSize, undefined, "the Clusters have a known size");
  }
  // Same media data
  assert.deepEqual(completeBlocks(output), completeBlocks(input));
  assert.deepEqual(
    s.clusters.map((tag) => Buffer.from(output.subarray(tag.dataStart, tag.end))),
    structure(input).clusters.map((tag) => Buffer.from(input.subarray(tag.dataStart, tag.end))),
  );
  checkCues(output, cues);
};

describe("fixDuration()", () => {
  for (const name of FIXTURES) {
    const input = loadFixture(name);
    const key = name.replace(/\.webm$/, "");

    test(`${name}: sets a correct Duration`, () => {
      const output = fixDuration(input);
      const blocks = completeBlocks(input);
      const duration = durationOf(output);
      assert.ok(duration !== undefined);
      checkDuration(duration, blocks, expectedEnd(blocks, blocks, 0), TOLERANCE_MS[key]);
      if (key === "ffmpeg-multicluster") {
        // Same as the Duration written by ffmpeg (3008 ms, which takes the DiscardPadding into account)
        assert.equal(durationOf(input), 3008);
        assert.ok(Math.abs(duration - 3008) <= 1);
      }
    });

    test(`${name}: known sizes and Cues`, () => {
      checkCompleteFile(input, fixDuration(input), true);
      checkCompleteFile(input, fixDuration(input, { cues: false }), false);
    });

    test(`${name}: is idempotent and does not modify its input`, () => {
      const copy = Uint8Array.from(input);
      const output = fixDuration(input);
      assert.deepEqual(input, copy);
      assert.ok(Buffer.isBuffer(output));
      assert.deepEqual(fixDuration(output), output);
      const withoutCues = fixDuration(input, { cues: false });
      assert.deepEqual(fixDuration(withoutCues, { cues: false }), withoutCues);
      // Cues can be added or removed afterwards
      assert.deepEqual(fixDuration(withoutCues), output);
      assert.deepEqual(fixDuration(output, { cues: false }), withoutCues);
    });

    test(
      `${name}: truncated files keep an unknown Segment size, and get Cues`,
      { timeout: 60_000 },
      () => {
        const headerLength = decode(input).headerBuffer.length;
        const tolerance = toleranceOf(name);
        for (let length = headerLength; length < input.length; length += 13) {
          const truncated = input.subarray(0, length);
          const output = fixDuration(truncated);
          const s = structure(output);
          const blocks = completeBlocks(truncated);
          assert.deepEqual(completeBlocks(output), blocks, `length ${length}`);
          if (isCut(truncated)) {
            assert.equal(s.segment.unknownSize, true, `length ${length}: unknown Segment size`);
            checkCues(output, true);
            assert.ok(isCut(output), `length ${length}: the output is cut at the same place`);
            assert.deepEqual(
              decode(output).lastStartBuffer,
              decode(truncated).lastStartBuffer,
              `length ${length}: same trailing incomplete element`,
            );
          } else if (s.clusters.length > 0) {
            checkCompleteFile(truncated, output, true);
          } else {
            assert.equal(s.segment.end, output.length, `length ${length}: known Segment size`);
          }
          const expected = blocks.length > 0 ? expectedEnd(blocks, completeBlocks(input), 0) : null;
          checkDuration(durationOf(output), blocks, expected ?? { end: 0, lastAbs: 0 }, tolerance);
          assert.deepEqual(fixDuration(output), output, "idempotent");
        }
      },
    );
  }

  for (const name of RECORDINGS) {
    test(`${name}: the outputs of fix() can be fixed too, with the same Duration`, () => {
      const { chunks } = loadRecording(name);
      for (const output of chainFix(chunks).slice(1)) {
        const fixed = fixDuration(output);
        assert.equal(durationOf(fixed), durationOf(output));
        assert.deepEqual(completeBlocks(fixed), completeBlocks(output));
      }
    });
  }

  test("drops the existing SeekHead and Cues, and keeps the other elements", () => {
    const input = loadFixture("ffmpeg-multicluster.webm");
    const output = fixDuration(input);
    const names = (bytes: Uint8Array): string[] => structure(bytes).children.map((tag) => tag.name);
    assert.deepEqual(names(input), [
      "SeekHead",
      "Void",
      "Info",
      "Tracks",
      "Tags",
      ...structure(input).clusters.map(() => "Cluster"),
      "Cues",
    ]);
    assert.deepEqual(names(output), [
      "Void",
      "Info",
      "Tracks",
      "Tags",
      "Cues",
      ...structure(input).clusters.map(() => "Cluster"),
    ]);
  });

  test("Cues of a video track: the first keyframe of each Cluster (BlockGroups too)", () => {
    const group = (timestamp: number, reference: boolean): Uint8Array =>
      el(ID.BlockGroup, [
        el(ID.Block, blockContent(1, timestamp, [0x10, timestamp], 0)),
        ...(reference ? [int(ID.ReferenceBlock, -40, 1)] : []),
      ]);
    const input = singleTrackFile(VIDEO, [
      { timecode: 0, content: [group(0, false), group(40, true)] },
      // No keyframe at the start of this Cluster
      {
        timecode: 80,
        content: [group(0, true), simpleBlock(1, 40, [1], 0), simpleBlock(1, 80, [2])],
      },
      // No keyframe at all: no CuePoint
      { timecode: 200, content: [group(0, true), simpleBlock(1, 40, [3], 0)] },
    ]);
    const output = fixDuration(input);
    const { cuePoints, clusters, segment } = structure(output);
    const dataStart = segment.dataStart ?? 0;
    assert.deepEqual(cuePoints, [
      { time: 0, track: 1, position: clusters[0].start - dataStart },
      { time: 160, track: 1, position: clusters[1].start - dataStart },
    ]);
    assert.equal(durationOf(output), 280);
  });

  test("Clusters whose size field is too short to be written keep an unknown size", () => {
    const input = concat(
      ebmlHeader(),
      el(
        ID.Segment,
        [
          segmentInfoAndTracks(),
          // 1-byte unknown size: a size above 126 can't be written in place
          el(
            ID.Cluster,
            [uint(ID.Timecode, 0), simpleBlock(1, 0, [8, ...Array.from({ length: 130 }, () => 0)])],
            {
              unknown: true,
              sizeLength: 1,
            },
          ),
          cluster({ timecode: 20, blocks: [{ timestamp: 0, payload: [8, 1] }] }),
        ],
        { unknown: true },
      ),
    );
    const output = fixDuration(input);
    const { clusters, cuePoints, segment } = structure(output);
    assert.equal(clusters[0].unknownSize, true);
    assert.equal(clusters[1].unknownSize, undefined);
    assert.equal(segment.end, output.length);
    assert.equal(cuePoints.length, 2);
    assert.deepEqual(completeBlocks(output), completeBlocks(input));
    assert.deepEqual(fixDuration(output), output);
  });

  test("files without Cluster or without block", () => {
    const header = webmFile([]);
    for (const input of [header, webmFile([{ timecode: 0, blocks: [] }])]) {
      const output = fixDuration(input);
      assert.equal(durationOf(output), undefined);
      const s = structure(output);
      assert.equal(s.segment.end, output.length, "known Segment size");
      assert.equal(s.cuePoints.length, 0);
      assert.deepEqual(fixDuration(output), output);
    }
  });

  test("keeps the data after the Segment", () => {
    const input = webmFile([{ timecode: 0, blocks: [{ timestamp: 0 }] }]);
    const other = webmFile([{ timecode: 500, blocks: [{ timestamp: 0 }] }]);
    const output = fixDuration(concat(input, other));
    assert.deepEqual(output, Buffer.concat([fixDuration(input), Buffer.from(other)]));
    // Only the blocks of the first Segment count
    assert.equal(durationOf(fixDuration(input)), 10);
  });

  test("throws when there is no complete header", () => {
    const input = loadFixture("chromium-audio.webm");
    const tracksEnd = decode(input).headerBuffer.length;
    for (const length of [0, 1, 20, tracksEnd - 1]) {
      assert.throws(
        () => fixDuration(input.subarray(0, length)),
        /The file doesn't contain a complete WebM header/,
      );
    }
    assert.throws(() => fixDuration(new Uint8Array(10)), WebMDecodeError);
  });

  test(
    "malformed input: an Error with a known cause, or an output that decodes",
    { timeout: 60_000 },
    () => {
      const random = prng(7);
      for (const name of FIXTURES) {
        const input = loadFixture(name);
        for (let iteration = 0; iteration < 300; iteration += 1) {
          const mutated = Uint8Array.from(input);
          const count = 1 + Math.floor(random() * 4);
          for (let i = 0; i < count; i += 1) {
            mutated[Math.floor(random() * mutated.length)] = Math.floor(random() * 256);
          }
          const length = Math.floor(random() * (mutated.length + 1));
          for (const bytes of [mutated, mutated.subarray(0, length)]) {
            let output: Uint8Array;
            try {
              output = fixDuration(bytes);
            } catch (error) {
              assert.ok(
                error instanceof WebMDecodeError || /complete WebM header/.test(String(error)),
                String(error),
              );
              continue;
            }
            decode(output);
            assert.deepEqual(fixDuration(output), output, `${name}: idempotent`);
          }
        }
      }
    },
  );
});

const isInstalled = (command: string, ...args: string[]): boolean =>
  spawnSync(command, args, { stdio: "ignore" }).status === 0;
const hasFfprobe = isInstalled("ffprobe", "-version");
const hasMkvinfo = isInstalled("mkvinfo", "--version");

describe("Duration and Cues with external tools (when they are installed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "webm-tools-duration-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const files = FIXTURES.flatMap((name) => {
    const input = loadFixture(name);
    const outputs: Array<{ kind: string; bytes: Uint8Array }> = [
      { kind: "fixDuration", bytes: fixDuration(input) },
      { kind: "fixDuration-nocues", bytes: fixDuration(input, { cues: false }) },
    ];
    if (RECORDINGS.includes(name.replace(/\.webm$/, ""))) {
      const { chunks } = loadRecording(name.replace(/\.webm$/, ""));
      outputs.push(
        ...chainFix(chunks)
          .slice(1)
          .map((bytes, i) => ({ kind: `fix-${i + 1}`, bytes })),
      );
    }
    return outputs.map(({ kind, bytes }) => {
      const path = join(dir, `${name}-${kind}.webm`);
      writeFileSync(path, bytes);
      return { path, bytes, cues: kind !== "fixDuration-nocues" };
    });
  });

  const ffprobe = (...args: string[]): string => {
    const result = spawnSync("ffprobe", ["-v", "error", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  test("ffprobe reads the Duration", { skip: !hasFfprobe && "ffprobe is not installed" }, () => {
    for (const { path, bytes } of files) {
      const duration = durationOf(bytes);
      if (duration === undefined) {
        continue;
      }
      const probed = Number(ffprobe("-show_entries", "format=duration", "-of", "csv=p=0", path));
      assert.ok(Math.abs(probed - duration / 1000) < 0.001, `${path}: ${probed} s, ${duration} ms`);
    }
  });

  test(
    "ffprobe seeks in the files with Cues",
    { skip: !hasFfprobe && "ffprobe is not installed" },
    () => {
      for (const { path, bytes, cues } of files.filter((file) => file.cues)) {
        assert.ok(cues);
        const { cuePoints } = structure(bytes);
        if (cuePoints.length < 2) {
          continue;
        }
        const target = cuePoints[Math.floor(cuePoints.length / 2)].time / 1000 + 0.05;
        const pts = Number(
          ffprobe(
            "-read_intervals",
            `${target}%+#1`,
            "-show_entries",
            "packet=pts_time",
            "-of",
            "csv=p=0",
            path,
          ).split("\n")[0],
        );
        // The first packet is in the Cluster that contains the target (ffmpeg subtracts the
        // CodecDelay from the timestamps)
        assert.ok(pts <= target && pts > target - 1, `${path}: seek to ${target} s, got ${pts} s`);
      }
    },
  );

  test(
    "mkvinfo reads the Duration and the Cues",
    { skip: !hasMkvinfo && "mkvinfo is not installed" },
    () => {
      for (const { path, bytes, cues } of files) {
        const result = spawnSync("mkvinfo", ["-a", path], { encoding: "utf8" });
        assert.doesNotMatch(result.stdout, /Error|Warning/, path);
        const duration = durationOf(bytes);
        if (duration !== undefined) {
          const match = /Duration: (\d+):(\d+):([\d.]+)/.exec(result.stdout);
          assert.ok(match, `${path}: mkvinfo shows the Duration`);
          const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
          assert.ok(Math.abs(seconds - duration / 1000) < 0.001, path);
        }
        const cuePoints = result.stdout.split("\n").filter((line) => line.includes("Cue point"));
        assert.equal(cuePoints.length, cues ? structure(bytes).cuePoints.length : 0, path);
        if (cues) {
          const positions = [...result.stdout.matchAll(/Cue cluster position: (\d+)/g)].map((m) =>
            Number(m[1]),
          );
          assert.deepEqual(
            positions,
            structure(bytes).cuePoints.map(({ position }) => position),
          );
        }
      }
    },
  );
});

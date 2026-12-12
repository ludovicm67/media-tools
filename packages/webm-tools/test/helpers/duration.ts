/**
 * Helpers to check the Duration and the Cues of WebM data in tests (they use the built package).
 */
import assert from "node:assert/strict";
import { decode, type TagObject } from "../../dist/index.js";
import { completeBlocks } from "./webm.ts";

/** Longest Opus frame, in ms. */
const MAX_AUDIO_FRAME_MS = 60;
/** Longest time between two frames of the fake camera of the recordings, in ms. */
const MAX_VIDEO_FRAME_MS = 150;

export interface Structure {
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
export const structure = (bytes: Uint8Array): Structure => {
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
export const durationOf = (bytes: Uint8Array): number | undefined => {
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
 * Get the number and type of the tracks.
 *
 * @param bytes Data.
 * @returns Tracks, in order.
 */
export const trackTypes = (bytes: Uint8Array): Array<{ number: number; type: number }> => {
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
export const isCut = (bytes: Uint8Array): boolean =>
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
export const checkCues = (data: Uint8Array, expected: boolean): void => {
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
 * Check that the Duration of data (with a millisecond TimecodeScale) is the end of its media: after
 * the start of its latest complete block, by at most one frame. Without DefaultDuration, the
 * duration of a video frame is only known from the next one: the Duration of a video track can be
 * the start of its last frame (and there is no Duration when it is 0).
 *
 * @param data Data.
 * @param label Label for the assertion messages.
 * @returns The Duration.
 */
export const checkOwnDuration = (data: Uint8Array, label = "output"): number | undefined => {
  const blocks = completeBlocks(data);
  const duration = durationOf(data);
  if (blocks.length === 0) {
    assert.equal(duration, undefined, `${label}: no Duration without a complete block`);
    return duration;
  }
  const video = trackTypes(data).some(({ type }) => type === 1);
  const lastAbs = Math.max(...blocks.map((block) => block.abs));
  if (duration === undefined) {
    assert.ok(video && lastAbs === 0, `${label}: has a Duration`);
    return duration;
  }
  const frame = duration - lastAbs;
  const maxFrame = video ? MAX_VIDEO_FRAME_MS : MAX_AUDIO_FRAME_MS;
  assert.ok(
    (video ? frame >= 0 : frame > 0) && frame <= maxFrame,
    `${label}: Duration ${duration}, latest block at ${lastAbs} (+ at most ${maxFrame})`,
  );
  return duration;
};

import { Buffer } from "@ludovicm67/media-tools-utils";
import type { EBMLEvent, TagObject } from "./decoder.js";
import { element, ID, isComplete, sizeBytes, uintElement } from "./layout.js";

/**
 * Find the track that the Cues refer to: the first video track, or else the first track.
 *
 * @param events Decoding events.
 * @returns Track number and whether it is a video track, or `null` if there is no track.
 */
export const getCueTrack = (events: EBMLEvent[]): { track: number; video: boolean } | null => {
  let first: number | null = null;
  let trackNumber: number | null = null;
  let trackType: number | null = null;
  for (const [kind, tag] of events) {
    if (tag.name === "Cluster") {
      break;
    }
    if (tag.name === "TrackNumber" && typeof tag.value === "number") {
      trackNumber = tag.value;
    } else if (tag.name === "TrackType" && typeof tag.value === "number") {
      trackType = tag.value;
    } else if (tag.name === "TrackEntry") {
      if (kind === "end" && trackNumber !== null) {
        if (trackType === 1) {
          return { track: trackNumber, video: true };
        }
        first ??= trackNumber;
      }
      trackNumber = null;
      trackType = null;
    }
  }
  return first === null ? null : { track: first, video: false };
};

/**
 * Find, for each Cluster, the time of its first keyframe of the cue track.
 *
 * @param events Decoding events.
 * @param cueTrack Cue track.
 * @param length Length of the data.
 * @returns Cue time of the Clusters that have one.
 */
export const getClusterCueTimes = (
  events: EBMLEvent[],
  cueTrack: { track: number; video: boolean },
  length: number,
): Map<TagObject, number> => {
  const times = new Map<TagObject, number>();
  const stack: TagObject[] = [];
  let cluster: TagObject | null = null;
  let timecode = 0;
  let group: { block: TagObject | null; reference: boolean } | null = null;

  const consider = (block: TagObject, keyframe: boolean): void => {
    if (
      cluster !== null &&
      !times.has(cluster) &&
      block.track === cueTrack.track &&
      typeof block.value === "number" &&
      (keyframe || !cueTrack.video)
    ) {
      times.set(cluster, Math.max(0, timecode + block.value));
    }
  };

  for (const [kind, tag] of events) {
    const parent = stack[stack.length - 1];
    if (kind === "start") {
      if (tag.name === "Cluster") {
        cluster = tag;
        timecode = 0;
      } else if (tag.name === "BlockGroup" && parent === cluster) {
        group = { block: null, reference: false };
      }
      stack.push(tag);
      continue;
    }
    if (kind === "end") {
      stack.pop();
      if (tag.name === "BlockGroup" && group !== null) {
        if (group.block !== null && isComplete(tag, length)) {
          consider(group.block, !group.reference);
        }
        group = null;
      } else if (tag === cluster) {
        cluster = null;
      }
      continue;
    }
    if (parent === cluster && cluster !== null) {
      if (tag.name === "Timecode" && typeof tag.value === "number") {
        timecode = tag.value;
      } else if (tag.name === "SimpleBlock") {
        consider(tag, tag.keyframe === true);
      }
    } else if (group !== null && parent?.name === "BlockGroup") {
      if (tag.name === "Block") {
        group.block ??= tag;
      } else if (tag.name === "ReferenceBlock") {
        group.reference = true;
      }
    }
  }
  return times;
};

/**
 * Size of a CuePoint written by `buildCues`: CueTime, CueTrack and CueClusterPosition are written
 * on 8 bytes, so that the size of the Cues doesn't depend on the positions it contains.
 */
const CUE_POINT_SIZE = 2 + (2 + 8) + 2 + (2 + 8) + (2 + 8);

/**
 * Build a Cues element to put before the first Cluster (in front of the media data: an output of
 * `fix` ends with an incomplete element, after which nothing can be added).
 *
 * @param events Decoding events of the data (with the final timestamps).
 * @param length Length of the data.
 * @param segmentDataStart Offset of the Segment data in the output.
 * @param clusterOffset Offset of each Cluster in the output, if the Cues were not inserted.
 * @returns The Cues element, or `null` if there is no Cluster to index. It must be inserted before
 * the first Cluster.
 */
export const buildCues = (
  events: EBMLEvent[],
  length: number,
  segmentDataStart: number,
  clusterOffset: (cluster: TagObject) => number | undefined,
): Buffer | null => {
  const cueTrack = getCueTrack(events);
  if (cueTrack === null) {
    return null;
  }
  const points = [...getClusterCueTimes(events, cueTrack, length)].flatMap(([cluster, time]) => {
    const offset = clusterOffset(cluster);
    return offset === undefined ? [] : [{ time, offset }];
  });
  if (points.length === 0) {
    return null;
  }
  const contentSize = points.length * CUE_POINT_SIZE;
  const cuesSize = 4 + sizeBytes(contentSize).length + contentSize;
  return element(
    ID.Cues,
    points.map(({ time, offset }) =>
      element(ID.CuePoint, [
        uintElement(ID.CueTime, time, 8),
        element(ID.CueTrackPositions, [
          uintElement(ID.CueTrack, cueTrack.track, 8),
          uintElement(ID.CueClusterPosition, offset + cuesSize - segmentDataStart, 8),
        ]),
      ]),
    ),
  );
};

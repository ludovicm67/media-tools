import { Buffer } from "@ludovicm67/media-tools-utils";
import { parse, type EBMLEvent, type TagObject } from "./decoder.js";
import {
  buildHeader,
  element,
  getSegmentLayout,
  ID,
  isComplete,
  sizeBytes,
  uintElement,
  writeDurationElement,
  writeSizeInPlace,
} from "./layout.js";
import { getMediaTiming } from "./timestamps.js";
import { toBuffer } from "./utils.js";

export interface FixDurationOptions {
  /**
   * Add a Cues element (an index of the Clusters, to seek without reading the whole file) at the end
   * of the Segment, and a SeekHead pointing to it. Only done for complete files. Default: `true`.
   */
  cues?: boolean;
}

/** Segment children that are written again (SeekHead, Cues) or would be wrong (CRC-32). */
const DROPPED_ELEMENTS = new Set(["SeekHead", "Cues", "CRC-32"]);

/** Segment children that the SeekHead points to, when they are in the header. */
const INDEXED_ELEMENTS = new Set(["Info", "Tracks", "Chapters", "Attachments", "Tags"]);

/** Size of a Seek element with a 4-byte ID and an 8-byte position. */
const SEEK_SIZE = 2 + 1 + (2 + 1 + 4) + (2 + 1 + 8);

/**
 * Build a SeekHead with fixed-size entries (so that its size doesn't depend on the positions).
 *
 * @param entries Element IDs (4 bytes) and their positions, relative to the Segment data.
 * @returns Bytes.
 */
const buildSeekHead = (entries: Array<{ id: number; position: number }>): Buffer =>
  element(
    ID.SeekHead,
    entries.map(({ id, position }) =>
      element(ID.Seek, [uintElement(ID.SeekID, id, 4), uintElement(ID.SeekPosition, position, 8)]),
    ),
  );

/**
 * Find the track that the Cues refer to: the first video track, or else the first track.
 *
 * @param events Decoding events.
 * @returns Track number and whether it is a video track, or `null` if there is no track.
 */
const getCueTrack = (events: EBMLEvent[]): { track: number; video: boolean } | null => {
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
const getClusterCueTimes = (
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
 * Set the duration of a whole WebM recording (for example all the chunks of a `MediaRecorder`,
 * concatenated: `new Blob(chunks)`), so that players know it (instead of `Infinity`) and can seek.
 *
 * - `Info > Duration` is written (or replaced), from the end of the last complete frame.
 * - If the file is complete (it doesn't end in the middle of an element), the Segment and the
 *   Clusters get a known size and, unless the `cues` option is `false`, a Cues element (one
 *   CuePoint per Cluster) is added at the end, with a SeekHead pointing to it at the beginning.
 * - The existing SeekHead and Cues are removed (they would be wrong), the media data (Clusters and
 *   their blocks) is kept as is.
 *
 * The timestamps are not changed. Applying it again gives the same result.
 *
 * @param file The whole WebM file.
 * @param options Options.
 * @returns The fixed file (a new Buffer, the input is not modified).
 * @throws {Error} If the file doesn't contain a complete header (EBML header, Segment and Tracks),
 * or a `WebMDecodeError` if the data is invalid.
 */
export const fixDuration = (file: Uint8Array, options?: FixDurationOptions): Buffer => {
  const { cues: withCues = true } = options ?? {};
  const buffer = toBuffer(file);
  const parsed = parse(buffer);
  const { length } = buffer;
  const { segment, headerChildren, bodyChildren } = getSegmentLayout(parsed);
  const header = buildHeader(parsed, true, "The file");
  const { segmentDataStart } = header;
  // `buildHeader` checked that there is a Segment
  const segmentTag = segment as TagObject;
  // The Segment is complete if nothing in it is cut: the data ends after the Segment, or on an
  // element boundary in an unknown-size element (a known-size Segment that ends before its declared
  // size is fine: its real size is written)
  const { openAtEnd } = parsed;
  const complete = openAtEnd.includes(segmentTag)
    ? parsed.carryStart >= length && openAtEnd.every((tag) => tag === segmentTag || tag.unknownSize)
    : isComplete(segmentTag, length);
  const segmentEnd = Math.min(segmentTag.end, length);

  // Media data: everything after the header (from the first Cluster, or from the first incomplete
  // element) is copied, but the complete SeekHead and Cues; in a complete Segment, the Clusters get
  // a known size
  const firstIncomplete = headerChildren.find((tag) => !isComplete(tag, length));
  const headerEnd = Math.max(
    ...headerChildren.map((tag) => (isComplete(tag, length) ? tag.end : 0)),
  );
  let cursor = bodyChildren[0]?.start ?? firstIncomplete?.start ?? headerEnd;
  const bodyParts: Buffer[] = [];
  const clusters: Array<{ tag: TagObject; offset: number }> = [];
  let bodyLength = 0;
  const copy = (end: number, bytes = buffer.subarray(cursor, end)): void => {
    bodyParts.push(bytes);
    bodyLength += bytes.length;
    cursor = end;
  };
  for (const tag of bodyChildren) {
    const end = Math.min(tag.end, length);
    if (DROPPED_ELEMENTS.has(tag.name) && isComplete(tag, length)) {
      copy(tag.start);
      cursor = end;
    } else if (tag.name === "Cluster") {
      copy(tag.start);
      clusters.push({ tag, offset: bodyLength });
      let bytes = buffer.subarray(tag.start, end);
      if (tag.unknownSize && complete) {
        bytes = Buffer.from(bytes);
        const dataStart = (tag.dataStart ?? 0) - tag.start;
        writeSizeInPlace(bytes, { start: 0, dataStart }, 4, bytes.length - dataStart);
      }
      copy(end, bytes);
    }
  }
  copy(segmentEnd);

  // Index of the Clusters, at the end of the Segment
  let cuesBytes: Buffer | null = null;
  let seekHead: Buffer | null = null;
  const cueTrack = complete && withCues ? getCueTrack(parsed.events) : null;
  if (cueTrack !== null) {
    const times = getClusterCueTimes(parsed.events, cueTrack, length);
    const indexed = header.elements.filter(({ name }) => INDEXED_ELEMENTS.has(name));
    // The SeekHead comes first: it shifts everything after it
    const seekHeadLength = buildSeekHead([]).length + SEEK_SIZE * (indexed.length + 1);
    const headerLength = header.bytes.length - segmentDataStart + seekHeadLength;
    const cuePoints = clusters.flatMap(({ tag, offset }) => {
      const time = times.get(tag);
      return time === undefined
        ? []
        : [
            element(ID.CuePoint, [
              uintElement(ID.CueTime, time),
              element(ID.CueTrackPositions, [
                uintElement(ID.CueTrack, cueTrack.track),
                uintElement(ID.CueClusterPosition, headerLength + offset),
              ]),
            ]),
          ];
    });
    if (cuePoints.length > 0) {
      cuesBytes = element(ID.Cues, cuePoints);
      seekHead = buildSeekHead([
        ...indexed.map(({ id, offset }) => ({
          id,
          position: offset - segmentDataStart + seekHeadLength,
        })),
        { id: ID.Cues, position: headerLength + bodyLength },
      ]);
    }
  }

  const output = Buffer.concat([
    header.bytes.subarray(0, segmentDataStart),
    ...(seekHead === null ? [] : [seekHead]),
    header.bytes.subarray(segmentDataStart),
    ...bodyParts,
    ...(cuesBytes === null ? [] : [cuesBytes]),
    buffer.subarray(segmentEnd),
  ]);
  const shift = seekHead?.length ?? 0;
  if (header.durationOffset !== null) {
    // Only the blocks of the Segment count (the data after it is copied as is)
    const events = parsed.events.filter(([, tag]) => tag.start < segmentEnd);
    writeDurationElement(output, header.durationOffset + shift, getMediaTiming(events).end);
  }
  if (complete) {
    const segmentSize = output.length - (length - segmentEnd) - segmentDataStart;
    output.set(sizeBytes(segmentSize, 8), segmentDataStart - 8);
  }
  return output;
};

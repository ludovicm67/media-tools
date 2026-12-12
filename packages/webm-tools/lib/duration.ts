import { Buffer } from "@ludovicm67/media-tools-utils";
import { parse, type TagObject } from "./decoder.js";
import { buildCues } from "./cues.js";
import {
  buildHeader,
  DROPPED_ELEMENTS,
  getSegmentLayout,
  isComplete,
  sizeBytes,
  writeDurationElement,
  writeSizeInPlace,
} from "./layout.js";
import { getMediaTiming } from "./timestamps.js";
import { toBuffer } from "./utils.js";

export interface FixDurationOptions {
  /**
   * Add a Cues element (an index of the Clusters: one CuePoint per Cluster) before the first
   * Cluster, so that players can seek. Default: `true`.
   */
  cues?: boolean;
}

/**
 * Set the duration of a whole WebM recording (for example all the chunks of a `MediaRecorder`,
 * concatenated: `new Blob(chunks)`), so that players know it (instead of `Infinity`) and can seek.
 *
 * - `Info > Duration` is written (or replaced), from the end of the last complete frame.
 * - Unless the `cues` option is `false`, a Cues element (one CuePoint per Cluster) is added before
 *   the first Cluster.
 * - If the file is complete (it doesn't end in the middle of an element), the Segment and the
 *   Clusters get a known size.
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

  // Index of the Clusters, before the first one
  const headerLength = header.bytes.length;
  const offsets = new Map(clusters.map(({ tag, offset }) => [tag, headerLength + offset]));
  const cues = withCues
    ? buildCues(parsed.events, length, segmentDataStart, (tag) => offsets.get(tag))
    : null;

  const output = Buffer.concat([
    header.bytes,
    ...(cues === null ? [] : [cues]),
    ...bodyParts,
    buffer.subarray(segmentEnd),
  ]);
  if (header.durationOffset !== null) {
    // Only the blocks of the Segment count (the data after it is copied as is)
    const events = parsed.events.filter(([, tag]) => tag.start < segmentEnd);
    writeDurationElement(output, header.durationOffset, getMediaTiming(events).end);
  }
  if (complete) {
    const segmentSize = output.length - (length - segmentEnd) - segmentDataStart;
    output.set(sizeBytes(segmentSize, 8), segmentDataStart - 8);
  }
  return output;
};

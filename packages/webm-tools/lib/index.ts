import { Buffer } from "@ludovicm67/media-tools-utils";
import { displayDecodedElements } from "./tools.js";
import { parse, type ParseResult, type TagObject } from "./decoder.js";
import { getTrackHistory, rewriteTimestamps } from "./timestamps.js";
import { toBuffer } from "./utils.js";

export interface LibOptions {
  /** Whether to enable debug mode or not. */
  debug?: boolean;
}

/** Segment ID followed by an 8-byte "unknown" size. */
const SEGMENT_UNKNOWN_SIZE_HEADER = [
  0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

/** Cluster ID followed by an 8-byte "unknown" size, then a Timecode element (8-byte value: 0). */
const CLUSTER_START = [
  0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xe7, 0x88, 0, 0, 0, 0, 0,
  0, 0, 0,
];

/** Segment children that are not copied in the header of the fixed chunk (their content would be wrong). */
const DROPPED_HEADER_ELEMENTS = new Set(["SeekHead", "Cues", "CRC-32"]);

/**
 * Build the header (EBML header, Segment with an unknown size, Info, Tracks…) of a chunk.
 *
 * @internal
 * @param parsed Parse result of the chunk.
 * @returns The header bytes.
 * @throws {Error} If the chunk doesn't contain a complete header.
 */
export const buildHeader = (parsed: ParseResult): Buffer => {
  const { buffer, events } = parsed;
  const stack: TagObject[] = [];
  let ebml: TagObject | null = null;
  let segment: TagObject | null = null;
  const segmentChildren: TagObject[] = [];

  for (const [kind, tag] of events) {
    if (kind === "end") {
      stack.pop();
      continue;
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      if (tag.name === "EBML" && ebml === null) {
        ebml = tag;
      } else if (tag.name === "Segment" && segment === null && ebml !== null) {
        segment = tag;
      }
    } else if (parent === segment) {
      if (tag.name === "Cluster") {
        break;
      }
      segmentChildren.push(tag);
    }
    if (kind === "start") {
      stack.push(tag);
    }
  }

  const isComplete = (tag: TagObject): boolean => !tag.incomplete && tag.end <= buffer.length;
  const children = segmentChildren.filter(
    (tag) => isComplete(tag) && !DROPPED_HEADER_ELEMENTS.has(tag.name),
  );
  if (
    ebml === null ||
    !isComplete(ebml) ||
    segment === null ||
    !children.some((tag) => tag.name === "Tracks")
  ) {
    throw new Error(
      "The previous chunk doesn't contain a complete WebM header (EBML header, Segment and Tracks)",
    );
  }

  return Buffer.concat([
    buffer.subarray(ebml.start, ebml.end),
    Buffer.from(SEGMENT_UNKNOWN_SIZE_HEADER),
    ...children.map((tag) => buffer.subarray(tag.start, tag.end)),
  ]);
};

/**
 * Fix a chunk of a WebM recording (for example a `MediaRecorder` chunk) using the previous one,
 * so that it can be played on its own.
 *
 * The output is made of:
 * - the header (EBML header, Segment, Info, Tracks…) of `prevChunk`;
 * - the trailing incomplete element of `prevChunk`, if any (it is completed by the first bytes of
 *   `brokenChunk`), in a new Cluster if it belongs to a Cluster;
 * - `brokenChunk`.
 *
 * Timestamps are rebased so that the output starts at 0.
 * This function can be chained: `prev = fix(prev, next)`, starting with the first chunk;
 * no frame is lost or duplicated.
 *
 * @param prevChunk The previous chunk: the first chunk of the recording, or the previous output of `fix`.
 * @param brokenChunk The next chunk of the recording.
 * @param options Options.
 * @returns The fixed chunk.
 * @throws {Error} If `prevChunk` doesn't contain a complete header, or if the data is invalid.
 */
export const fix = (
  prevChunk: Uint8Array,
  brokenChunk: Uint8Array,
  options?: LibOptions,
): Buffer => {
  const { debug } = options || {};
  const prev = toBuffer(prevChunk);
  const next = toBuffer(brokenChunk);

  const parsedPrev = parse(prev);
  if (debug) {
    console.info("\nDecoded previous chunk:");
    displayDecodedElements(parsedPrev.events);
    console.log("");
  }

  const header = buildHeader(parsedPrev);
  const carry = prev.subarray(parsedPrev.carryStart);

  // The trailing blocks of the previous chunk (or the first ones of the next chunk) may belong to
  // a Cluster that started in the previous chunk: they need a new Cluster to live in.
  const { lastCluster, lastClusterTimecode, openAtEnd } = parsedPrev;
  const inOpenCluster =
    lastCluster !== null &&
    lastClusterTimecode !== null &&
    openAtEnd.includes(lastCluster) &&
    parsedPrev.carryStart > lastCluster.start;
  // All 4-byte IDs (first byte 0x10 to 0x1f) are top-level elements (Cluster, Cues, Tags…):
  // anything else that comes next belongs to the open Cluster.
  const firstByte = carry.length > 0 ? carry[0] : next[0];
  const needsCluster =
    inOpenCluster && firstByte !== undefined && (firstByte < 0x10 || firstByte > 0x1f);

  const output = Buffer.concat([
    header,
    ...(needsCluster ? [Buffer.from(CLUSTER_START)] : []),
    carry,
    next,
  ]);

  const parsedOutput = parse(output);
  rewriteTimestamps(output, parsedOutput.events, {
    unreliableFirstClusterTimecode: needsCluster,
    history: {
      ...getTrackHistory(parsedPrev.events),
      clusterTimecode: Number(lastClusterTimecode?.value ?? 0),
    },
  });
  if (debug) {
    console.info("\nDecoded fixed chunk:");
    displayDecodedElements(parsedOutput.events);
    console.log("");
  }

  return output;
};

/**
 * Display information of a WebM file.
 *
 * @param fileBuffer Content of the file to display.
 */
export const display = (fileBuffer: Uint8Array): void => {
  displayDecodedElements(parse(fileBuffer).events);
};

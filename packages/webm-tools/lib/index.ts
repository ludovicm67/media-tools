import { Buffer } from "@ludovicm67/media-tools-utils";
import { displayDecodedElements } from "./tools.js";
import { parse } from "./decoder.js";
import { getMediaTiming, getTrackHistory, rewriteTimestamps } from "./timestamps.js";
import {
  buildHeader,
  DROPPED_ELEMENTS,
  getSegmentLayout,
  isComplete,
  writeDurationElement,
} from "./layout.js";
import { buildCues } from "./cues.js";
import { toBuffer } from "./utils.js";

export interface LibOptions {
  /** Whether to enable debug mode or not. */
  debug?: boolean;
}

export interface FixOptions extends LibOptions {
  /**
   * Write the duration of the output in its header (`Info > Duration`), so that players know it
   * (instead of `Infinity`) and can seek. Default: `true`.
   */
  duration?: boolean;
  /**
   * Add a Cues element (an index of the Clusters) before the first Cluster of the output, so that
   * players can seek in it (Chromium needs it when the blocks are not flagged as keyframes, like in
   * Firefox recordings). Default: `true`.
   */
  cues?: boolean;
}

/** Cluster ID followed by an 8-byte "unknown" size, then a Timecode element (8-byte value: 0). */
const CLUSTER_START = [
  0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xe7, 0x88, 0, 0, 0, 0, 0,
  0, 0, 0,
];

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
  options?: FixOptions,
): Buffer => {
  const { debug, duration = true, cues = true } = options || {};
  const prev = toBuffer(prevChunk);
  const next = toBuffer(brokenChunk);

  const parsedPrev = parse(prev);
  if (debug) {
    console.info("\nDecoded previous chunk:");
    displayDecodedElements(parsedPrev.events);
    console.log("");
  }

  const header = buildHeader(parsedPrev, duration);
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
    header.bytes,
    ...(needsCluster ? [Buffer.from(CLUSTER_START)] : []),
    carry,
    next,
  ]);

  const parsedOutput = parse(output);
  const history = getTrackHistory(parsedPrev.events);
  rewriteTimestamps(output, parsedOutput.events, {
    unreliableFirstClusterTimecode: needsCluster,
    history: { ...history, clusterTimecode: Number(lastClusterTimecode?.value ?? 0) },
  });
  if (header.durationOffset !== null) {
    // The timestamps start at 0: the duration is the end of the last complete frame
    const { end } = getMediaTiming(parsedOutput.events, history.durations);
    writeDurationElement(output, header.durationOffset, end);
  }
  // The SeekHead and Cues of the data are removed (their content is wrong), and the index of the
  // Clusters goes before the first one (the output can end with an incomplete element, after which
  // nothing can be added)
  const mediaStart = header.bytes.length;
  const { headerChildren, bodyChildren } = getSegmentLayout(parsedOutput);
  const removed = [...headerChildren, ...bodyChildren].filter(
    (tag) =>
      tag.start >= mediaStart && DROPPED_ELEMENTS.has(tag.name) && isComplete(tag, output.length),
  );
  const shiftOf = (offset: number): number =>
    removed.reduce((sum, tag) => (tag.start < offset ? sum + tag.end - tag.start : sum), 0);
  const cuesElement = cues
    ? buildCues(
        parsedOutput.events,
        output.length,
        header.segmentDataStart,
        (tag) => tag.start - shiftOf(tag.start),
      )
    : null;
  if (debug) {
    console.info("\nDecoded fixed chunk:");
    displayDecodedElements(parsedOutput.events);
    console.log("");
  }

  if (cuesElement === null && removed.length === 0) {
    return output;
  }
  const parts: Uint8Array[] = [output.subarray(0, mediaStart)];
  if (cuesElement !== null) {
    parts.push(cuesElement);
  }
  let cursor = mediaStart;
  for (const tag of removed) {
    parts.push(output.subarray(cursor, tag.start));
    cursor = tag.end;
  }
  parts.push(output.subarray(cursor));
  return Buffer.concat(parts);
};

/**
 * Display information of a WebM file.
 *
 * @param fileBuffer Content of the file to display.
 */
export const display = (fileBuffer: Uint8Array): void => {
  displayDecodedElements(parse(fileBuffer).events);
};

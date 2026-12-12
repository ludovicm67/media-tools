import { Buffer } from "@ludovicm67/media-tools-utils";
import { parse, type ParseResult, type TagObject } from "./decoder.js";
import type { LibOptions } from "./index.js";
import { fixDuration } from "./duration.js";
import { buildHeader } from "./layout.js";
import { rewriteTimestamps } from "./timestamps.js";
import { readVint, toBuffer } from "./utils.js";

export interface MergeOptions extends LibOptions {
  /**
   * Called with a message when some data is dropped (the incomplete trailing element of the last
   * fixed output, that no later output completes). Nothing is reported by default.
   */
  onWarning?: (message: string) => void;
}

/** EBML header ID: every standalone WebM file starts with it. */
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];

/** Cluster ID followed by an 8-byte "unknown" size. */
const CLUSTER_UNKNOWN_SIZE_HEADER = [
  0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

/**
 * The beginning of the Cluster that `fix` creates to hold the blocks of a Cluster that started in
 * the previous chunk: Cluster ID, 8-byte "unknown" size, then a Timecode element (8-byte value: 0,
 * as it is the first Cluster of the output).
 */
const FIX_CLUSTER_START = [...CLUSTER_UNKNOWN_SIZE_HEADER, 0xe7, 0x88, 0, 0, 0, 0, 0, 0, 0, 0];

/** Segment children that are not copied: their content (positions in the file) would be wrong. */
const DROPPED_ELEMENTS = new Set(["SeekHead", "Cues", "CRC-32"]);

const SIMPLE_BLOCK_ID = 0xa3;
const BLOCK_GROUP_ID = 0xa0;
const BLOCK_ID = 0xa1;

const startsWithEbmlHeader = (data: Uint8Array): boolean =>
  data.length >= EBML_MAGIC.length && EBML_MAGIC.every((byte, i) => data[i] === byte);

/**
 * Read the relative timestamp of a SimpleBlock, or of the Block of a BlockGroup, from its first
 * bytes (the element can be incomplete).
 *
 * @param buffer Data.
 * @param start Offset of the SimpleBlock or BlockGroup element.
 * @returns The relative timestamp, or `undefined` if it can't be read.
 */
const readBlockTimestamp = (buffer: Uint8Array, start: number): number | undefined => {
  try {
    let position = start + 1;
    if (buffer[start] === BLOCK_GROUP_ID) {
      const groupSize = readVint(buffer, position);
      if (groupSize === null || buffer[position + groupSize.length] !== BLOCK_ID) {
        return undefined;
      }
      position += groupSize.length + 1;
    } else if (buffer[start] !== SIMPLE_BLOCK_ID) {
      return undefined;
    }
    const size = readVint(buffer, position);
    const track = size === null ? null : readVint(buffer, position + size.length);
    if (size === null || track === null) {
      return undefined;
    }
    position += size.length + track.length;
    if (position + 2 > buffer.length) {
      return undefined;
    }
    const value = (buffer[position] << 8) | buffer[position + 1];
    return value >= 0x8000 ? value - 0x10000 : value;
  } catch {
    return undefined; // Invalid variable-length integer
  }
};

interface ClusterInfo {
  /** Value of the Timecode of the Cluster in the output. */
  timecode: number | null;
  /** Number of complete blocks. */
  blocks: number;
  /** Offset and relative timestamp of the first complete block (SimpleBlock or BlockGroup). */
  firstBlock: { start: number; timestamp: number } | null;
}

interface OutputInfo {
  /** The media part of the output (see `analyzeOutput`). */
  parts: Uint8Array[];
  /** The Clusters of the media part. */
  clusters: ClusterInfo[];
  /** Whether the output starts with a Cluster created by `fix`. */
  startsWithFixCluster: boolean;
  /** Index of the Cluster that contains the trailing incomplete element, or -1. */
  tailCluster: number;
  /** Relative timestamp of the trailing incomplete element, if it is a block and it can be read. */
  tailTimestamp: number | undefined;
  /** Offset of the first block of the Cluster created by `fix` if it is the carried element. */
  carriedBlockStart: number;
}

/**
 * Analyze an output of `fix`.
 *
 * Its media part is made of the Segment children that come after the header and before the
 * trailing incomplete element: a Cluster that contains the trailing incomplete element is cut
 * before it, and gets an unknown size if it had a known size.
 *
 * @param parsed Parse result of the output.
 * @returns Information about the output.
 */
const analyzeOutput = (parsed: ParseResult): OutputInfo => {
  const { buffer, carryStart, headerEnd } = parsed;
  const parts: Uint8Array[] = [];
  const clusters: ClusterInfo[] = [];
  const stack: TagObject[] = [];
  let segment: TagObject | null = null;
  let cluster: ClusterInfo | null = null;
  let tailCluster = -1;

  for (const [kind, tag] of parsed.events) {
    if (kind === "end") {
      if (stack.pop()?.name === "Cluster") {
        cluster = null;
      }
      continue;
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined && segment === null && tag.name === "Segment") {
      segment = tag;
    } else if (
      parent !== undefined &&
      parent === segment &&
      tag.start >= headerEnd &&
      tag.start < carryStart &&
      !DROPPED_ELEMENTS.has(tag.name)
    ) {
      if (!tag.incomplete && tag.end <= carryStart) {
        parts.push(buffer.subarray(tag.start, tag.end));
      } else if (tag.name === "Cluster" && tag.dataStart !== undefined) {
        tailCluster = clusters.length;
        parts.push(
          tag.unknownSize
            ? buffer.subarray(tag.start, carryStart)
            : Buffer.concat([
                Buffer.from(CLUSTER_UNKNOWN_SIZE_HEADER),
                buffer.subarray(tag.dataStart, carryStart),
              ]),
        );
      }
      if (tag.name === "Cluster") {
        cluster = { timecode: null, blocks: 0, firstBlock: null };
        clusters.push(cluster);
      }
    } else if (cluster !== null && tag.start < carryStart) {
      if (tag.name === "Timecode" && parent?.name === "Cluster") {
        cluster.timecode ??= typeof tag.value === "number" ? tag.value : null;
      }
      const isBlock =
        (tag.name === "SimpleBlock" && parent?.name === "Cluster") ||
        (tag.name === "Block" && parent?.name === "BlockGroup");
      if (isBlock && typeof tag.value === "number") {
        cluster.blocks += 1;
        cluster.firstBlock ??= {
          start: tag.name === "Block" ? parent.start : tag.start,
          timestamp: tag.value,
        };
      }
    }
    if (kind === "start") {
      stack.push(tag);
    }
  }

  const startsWithFixCluster =
    clusters.length > 0 &&
    parsed.firstClusterStart === headerEnd &&
    FIX_CLUSTER_START.every((byte, i) => buffer[headerEnd + i] === byte);
  return {
    parts,
    clusters,
    startsWithFixCluster,
    tailCluster,
    tailTimestamp:
      tailCluster >= 0 && carryStart < buffer.length
        ? readBlockTimestamp(buffer, carryStart)
        : undefined,
    carriedBlockStart: startsWithFixCluster ? headerEnd + FIX_CLUSTER_START.length : -1,
  };
};

/** What is known about the previous output, to place the next one. */
interface PreviousOutput {
  info: OutputInfo;
  index: number;
  /**
   * How much `fix` shifted the relative timestamps of the blocks of the Cluster it created at the
   * beginning of the output, if known.
   */
  fixClusterShift: number | undefined;
}

/**
 * Find the position of the Cluster that `fix` created at the beginning of an output.
 *
 * This Cluster holds the blocks of a Cluster that started in the previous output: the trailing
 * incomplete element of the previous output is its first block. Its relative timestamp was not
 * rewritten in the previous output (only complete elements are), but `fix` shifted it in this
 * output: comparing both gives the shift, and the exact position of this output.
 *
 * @param info The output.
 * @param previous The previous output.
 * @returns The shift that `fix` applied to the relative timestamps of the blocks of this Cluster,
 *          and its Timecode in the time base of the previous output, when they can be known.
 */
const placeFixCluster = (
  info: OutputInfo,
  previous: PreviousOutput,
): { timecode?: number; shift?: number } => {
  const prev = previous.info;
  const carried = info.startsWithFixCluster ? info.clusters[0].firstBlock : null;
  if (
    carried === null ||
    carried.start !== info.carriedBlockStart ||
    prev.tailTimestamp === undefined
  ) {
    return {};
  }
  const shift = prev.tailTimestamp - carried.timestamp;

  const tail = prev.clusters[prev.tailCluster];
  const firstWithBlocks = prev.clusters.findIndex((cluster) => cluster.blocks > 0);
  if (
    tail === undefined ||
    tail.timecode === null ||
    // `fix` can't compute the Timecode of a Cluster without complete blocks (it is only reliable
    // in the first chunk, as recorded)
    (tail.blocks === 0 && previous.index > 0) ||
    // The time base of the previous output is only known once one of its blocks is placed
    firstWithBlocks === -1 ||
    firstWithBlocks > prev.tailCluster
  ) {
    return { shift };
  }

  // The relative timestamps of the first Cluster with blocks of an output of `fix` are shifted
  let tailShift: number | undefined = 0;
  if (firstWithBlocks === prev.tailCluster) {
    if (prev.startsWithFixCluster) {
      tailShift = prev.tailCluster === 0 ? previous.fixClusterShift : undefined;
    } else if (previous.index > 0) {
      tailShift = undefined; // An output of `fix` that starts with a Cluster: the shift is lost
    }
    // else: the first chunk, as recorded
  }
  if (tailShift === undefined) {
    return { shift };
  }
  return { timecode: tail.timecode - tailShift + shift, shift };
};

/**
 * Merge the chunks of a single WebM recording into one complete file.
 *
 * The chunks can be:
 * - the consecutive raw chunks of a recording (as emitted by `MediaRecorder`): their concatenation
 *   is already the complete recording, so they are concatenated (and validated);
 * - the outputs of `fix` (or of `createFixer` in `@ludovicm67/media-tools`), in order, starting
 *   with the first raw chunk: the header of each output is dropped (only the first one is kept),
 *   and so is the incomplete trailing element of each output (it is complete in the next output);
 *   then the timestamps are rewritten so that the outputs follow each other. The merged file gets
 *   the Duration of the whole recording, Cues and known sizes (see `fixDuration`).
 *
 * Every frame of the recording is in the merged file exactly once. When merging fixed outputs,
 * the position of each output is exact when a chunk boundary falls inside a Cluster (the usual
 * case), as the first block of the output is also at the end of the previous output. Otherwise it
 * is estimated from the frame durations, as `fix` does: exact for Opus audio, approximate (less
 * than a frame) for video tracks whose frames have irregular durations. Empty chunks are ignored.
 *
 * @param chunks The chunks, in order.
 * @param options Options.
 * @returns The merged file.
 * @throws {Error} If there is no data, if the first chunk doesn't start with a complete header, if
 *         raw chunks and fixed outputs are mixed, or if a fixed output belongs to another
 *         recording; and a `WebMDecodeError` if the data is invalid.
 */
export const merge = (chunks: readonly Uint8Array[], options?: MergeOptions): Buffer => {
  const { debug, onWarning } = options || {};
  const inputs = chunks.map(toBuffer).filter((chunk) => chunk.length > 0);
  if (inputs.length === 0) {
    throw new Error("No data to merge");
  }
  // The first chunk can be shorter than the EBML header ID (raw chunks can be cut anywhere)
  if (!startsWithEbmlHeader(Buffer.concat(inputs.slice(0, EBML_MAGIC.length)))) {
    throw new Error("The first chunk must start with the EBML header of the recording");
  }

  const standalone = inputs.slice(1).map(startsWithEbmlHeader);
  if (standalone.every((isStandalone) => !isStandalone)) {
    // Raw chunks: their concatenation is the recording
    const data = Buffer.concat(inputs);
    buildHeader(parse(data), false); // Throws if the data is invalid or if the header is incomplete
    if (debug) {
      console.debug(`[webm-tools] merge: concatenated ${inputs.length} raw chunk(s)`);
    }
    return data;
  }
  const rawIndex = standalone.indexOf(false);
  if (rawIndex !== -1) {
    throw new Error(
      `Chunk ${rawIndex + 2} is a raw chunk, but other chunks are standalone files (outputs of \`fix\`): merge either the raw chunks or the fixed outputs of a recording`,
    );
  }

  // Fixed outputs
  let header: Buffer | null = null;
  const parts: Uint8Array[] = [];
  const newTimeBaseClusters = new Map<number, number | undefined>();
  let clusterCount = 0;
  let previous: PreviousOutput | null = null;
  for (const [index, input] of inputs.entries()) {
    const parsed = parse(input);
    // The Duration of the outputs of `fix` differ: it is replaced with a placeholder
    const currentHeader = buildHeader(parsed, true).bytes;
    if (header !== null && !header.equals(currentHeader)) {
      throw new Error(
        `Chunk ${index + 1} does not belong to the same recording as the first chunk (different header)`,
      );
    }
    header ??= currentHeader;

    const info = analyzeOutput(parsed);
    const placed: { timecode?: number; shift?: number } =
      previous === null ? {} : placeFixCluster(info, previous);
    if (index > 0 && info.clusters.length > 0) {
      newTimeBaseClusters.set(clusterCount, placed.timecode);
    }
    clusterCount += info.clusters.length;
    parts.push(...info.parts);
    previous = { info, index, fixClusterShift: placed.shift };

    const dropped = input.length - parsed.carryStart;
    if (index === inputs.length - 1 && dropped > 0) {
      onWarning?.(`dropping ${dropped} bytes of an incomplete trailing element`);
    }
    if (debug) {
      console.debug(
        `[webm-tools] merge: chunk ${index + 1}: ${info.clusters.length} Cluster(s), ${
          index === 0
            ? "first chunk"
            : placed.timecode !== undefined
              ? "exact position"
              : "estimated position"
        }, ${dropped} trailing byte(s)`,
      );
    }
  }

  const output = Buffer.concat([header as Buffer, ...parts]);
  rewriteTimestamps(output, parse(output).events, { newTimeBaseClusters });
  // The Duration of the merged file (the header has a placeholder) and the index of its Clusters
  return fixDuration(output);
};

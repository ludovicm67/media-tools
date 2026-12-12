import type { EBMLEvent, TagObject } from "./decoder.js";
import { readVint, writeSigned, writeUnsigned } from "./utils.js";

const INT16_MIN = -32768;
const INT16_MAX = 32767;

export interface RewriteTimestampsOptions {
  /**
   * The Timecode of the first Cluster is not in the same time base as the following Clusters
   * (this is the case for the Cluster that `fix()` creates to hold the carried-over blocks).
   * The Timecode of the next Cluster is then estimated from the frame durations.
   */
  unreliableFirstClusterTimecode?: boolean;
  /** What is known about the data that came before, used when a Cluster Timecode has to be estimated. */
  history?: TrackHistory;
  /**
   * Clusters where a new time base starts (this is the case when files are concatenated by
   * `merge()`), by index among the Clusters: the following Clusters keep their distance to the
   * first Cluster with blocks from there on, whose Timecode is either the given value, if any
   * (the Timecode of this Cluster in the time base of the previous Clusters), or estimated from
   * the frame durations.
   */
  newTimeBaseClusters?: ReadonlyMap<number, number | undefined>;
}

export interface TrackHistory {
  /** Absolute timestamp of the last block of each track. */
  lastAbs: Map<number, number>;
  /** Expected time between the last block of each track and the next one. */
  durations: Map<number, number>;
  /**
   * Timecode, in the same time base as `lastAbs`, of the Cluster that the first blocks belong to
   * (when the first Cluster of the data has an unreliable Timecode).
   */
  clusterTimecode?: number;
}

interface BlockRef {
  tag: TagObject;
  track: number;
  rel: number;
}

interface ClusterRef {
  timecode: TagObject | null;
  blocks: BlockRef[];
}

/**
 * Whether a leaf is a block whose timestamp can be rewritten: a SimpleBlock in a Cluster, or a
 * Block in a complete BlockGroup in a Cluster, with a valid header.
 *
 * @param tag Leaf element.
 * @param stack Open master elements.
 * @returns `true` for a block that can be rewritten.
 */
const isRewritableBlock = (tag: TagObject, stack: TagObject[]): boolean => {
  const parent = stack[stack.length - 1];
  const isSimpleBlock = tag.name === "SimpleBlock" && parent?.name === "Cluster";
  const isBlock =
    tag.name === "Block" &&
    parent?.name === "BlockGroup" &&
    !parent.incomplete &&
    stack[stack.length - 2]?.name === "Cluster";
  return (
    (isSimpleBlock || isBlock) &&
    typeof tag.value === "number" &&
    typeof tag.track === "number" &&
    tag.data !== undefined
  );
};

/**
 * Group the Timecode and blocks of each Cluster.
 *
 * @param events Decoding events.
 * @returns Clusters, in order.
 */
const collectClusters = (events: EBMLEvent[]): ClusterRef[] => {
  const clusters: ClusterRef[] = [];
  const stack: TagObject[] = [];
  let cluster: ClusterRef | null = null;
  for (const [kind, tag] of events) {
    if (kind === "start") {
      if (tag.name === "Cluster") {
        cluster = { timecode: null, blocks: [] };
        clusters.push(cluster);
      }
      stack.push(tag);
    } else if (kind === "end") {
      stack.pop();
      if (tag.name === "Cluster") {
        cluster = null;
      }
    } else if (cluster !== null) {
      if (tag.name === "Timecode" && stack[stack.length - 1]?.name === "Cluster") {
        cluster.timecode ??= tag;
      } else if (isRewritableBlock(tag, stack)) {
        cluster.blocks.push({ tag, track: tag.track as number, rel: tag.value as number });
      }
    }
  }
  return clusters;
};

interface TrackInfo {
  /** Audio tracks: their frames usually have a constant duration. */
  audio: Set<number>;
  /** Opus tracks: the duration of each frame can be read from the frame itself. */
  opus: Set<number>;
  /** Nanoseconds per timestamp unit. */
  timecodeScale: number;
}

/**
 * Get information about the tracks from the header.
 *
 * @param events Decoding events.
 * @returns Track information.
 */
const getTrackInfo = (events: EBMLEvent[]): TrackInfo => {
  const info: TrackInfo = { audio: new Set(), opus: new Set(), timecodeScale: 1_000_000 };
  let trackNumber: number | null = null;
  let trackType: number | null = null;
  let codecId: string | null = null;
  for (const [kind, tag] of events) {
    switch (tag.name) {
      case "TrackEntry":
        if (kind === "end" && trackNumber !== null) {
          if (trackType === 2) {
            info.audio.add(trackNumber);
          }
          if (codecId === "A_OPUS") {
            info.opus.add(trackNumber);
          }
        }
        trackNumber = null;
        trackType = null;
        codecId = null;
        break;
      case "TrackNumber":
        trackNumber = typeof tag.value === "number" ? tag.value : null;
        break;
      case "TrackType":
        trackType = typeof tag.value === "number" ? tag.value : null;
        break;
      case "CodecID":
        codecId = typeof tag.value === "string" ? tag.value : null;
        break;
      case "TimecodeScale":
        if (typeof tag.value === "number" && tag.value > 0) {
          info.timecodeScale = tag.value;
        }
        break;
      case "Cluster":
        return info;
      default:
        break;
    }
  }
  return info;
};

/** Opus frame sizes, in units of 2.5 ms, per configuration number (RFC 6716, section 3.1). */
const OPUS_FRAME_SIZES = [
  4, 8, 16, 24, 4, 8, 16, 24, 4, 8, 16, 24, 4, 8, 4, 8, 1, 2, 4, 8, 1, 2, 4, 8, 1, 2, 4, 8, 1, 2, 4,
  8,
];

/**
 * Get the duration of a block, when it can be known from its content (unlaced Opus packet).
 *
 * @param block Block.
 * @param tracks Track information.
 * @returns Duration in timestamp units, or `undefined`.
 */
const getBlockDuration = (block: BlockRef, tracks: TrackInfo): number | undefined => {
  const { tag, track } = block;
  const payload = tag.payload;
  const data = tag.data;
  if (!tracks.opus.has(track) || !payload || payload.length === 0 || !data) {
    return undefined;
  }
  const flags = data[data.length - payload.length - 1];
  if ((flags & 0x06) !== 0) {
    return undefined; // laced
  }
  const toc = payload[0];
  const code = toc & 0x03;
  let frames = code === 0 ? 1 : code === 3 ? (payload[1] ?? 0) & 0x3f : 2;
  if (frames === 0) {
    frames = 1;
  }
  const nanoseconds = OPUS_FRAME_SIZES[toc >> 3] * frames * 2_500_000;
  const duration = Math.round(nanoseconds / tracks.timecodeScale);
  return duration > 0 ? duration : undefined;
};

/**
 * Write a Timecode value in its element, using the existing field size.
 *
 * @param buf Buffer to modify.
 * @param timecode Timecode element.
 * @param newTimecode Value to write.
 */
const writeTimecode = (buf: Uint8Array, timecode: TagObject | null, newTimecode: number): void => {
  if (timecode === null) {
    return;
  }
  const size = timecode.dataSize ?? 0;
  const dataStart = timecode.dataStart ?? 0;
  if (size <= 0) {
    // A zero-length unsigned integer is 0 and can't be changed in place
    return;
  }
  const fieldSize = Math.min(size, 6);
  // Zero the bytes that are not needed (fields larger than 6 bytes)
  buf.fill(0, dataStart, dataStart + size - fieldSize);
  const value = Math.min(newTimecode, 2 ** (fieldSize * 8) - 1);
  writeUnsigned(buf, dataStart + size - fieldSize, fieldSize, value);
  timecode.value = value;
};

/**
 * Get the timestamp and the expected duration of the last block of each track.
 *
 * @param events Decoding events.
 * @returns History of the tracks.
 */
export const getTrackHistory = (events: EBMLEvent[]): TrackHistory => {
  const tracks = getTrackInfo(events);
  const durations = new Map<number, number>();
  const lastAbs = new Map<number, number>();
  for (const { timecode, blocks } of collectClusters(events)) {
    const clusterTimecode = typeof timecode?.value === "number" ? timecode.value : 0;
    for (const block of blocks) {
      const abs = clusterTimecode + block.rel;
      const previous = lastAbs.get(block.track);
      const duration =
        getBlockDuration(block, tracks) ??
        (previous !== undefined && abs > previous ? abs - previous : undefined);
      if (duration !== undefined) {
        durations.set(block.track, duration);
      }
      lastAbs.set(block.track, abs);
    }
  }
  return { lastAbs, durations };
};

/**
 * Check that the first blocks of an unreliable Cluster follow the history when placed at
 * `history.clusterTimecode` (each one less than two frames after the previous block of its track).
 *
 * @param blocks Blocks of the Cluster.
 * @param history History.
 * @returns `true` if the history can be used to place the blocks.
 */
const historyMatches = (blocks: BlockRef[], history: TrackHistory): boolean => {
  if (history.clusterTimecode === undefined) {
    return false;
  }
  const checked = new Set<number>();
  for (const { track, rel } of blocks) {
    const previous = history.lastAbs.get(track);
    const duration = history.durations.get(track);
    if (checked.has(track) || previous === undefined || duration === undefined) {
      continue;
    }
    const gap = history.clusterTimecode + rel - previous;
    if (gap <= 0 || gap > 2 * duration) {
      return false;
    }
    checked.add(track);
  }
  return checked.size > 0;
};

/**
 * Rebase the timestamps of the Clusters and blocks of decoded data so that the first block is at 0.
 *
 * - The first Cluster with blocks gets Timecode 0, and the relative timestamps of its blocks are
 *   shifted so that its earliest block is at 0.
 * - Each following Cluster keeps the same distance to the previous one as in the original data.
 *   When that distance is unknown (unreliable original Timecode), the Timecode is estimated from
 *   the frame durations (of the track with the shortest frames, usually audio), while making sure
 *   the timestamps of every track keep increasing.
 *
 * Only complete elements are modified: the bytes of a trailing incomplete element stay untouched.
 *
 * @param buf Buffer that was decoded (modified in place).
 * @param events Decoding events of `buf` (their values are updated).
 * @param options Options.
 */
export const rewriteTimestamps = (
  buf: Uint8Array,
  events: EBMLEvent[],
  options: RewriteTimestampsOptions = {},
): void => {
  const unreliableFirst = options.unreliableFirstClusterTimecode ?? false;
  const tracks = getTrackInfo(events);
  const lastAbsByTrack = new Map<number, number>();
  const durationByTrack = new Map<number, number>(options.history?.durations ?? []);

  let started = false; // has a block been seen?
  let offset = 0; // new absolute time = original absolute time - offset
  let offsetReliable = false;
  let lastClusterTimecode = 0;
  let lastAbs = 0;
  let newTimeBase = false; // has a new time base started since the last Cluster with blocks?

  for (const [index, { timecode, blocks }] of collectClusters(events).entries()) {
    const raw = typeof timecode?.value === "number" ? timecode.value : null;
    const reliable = raw !== null && !(index === 0 && unreliableFirst);
    const minRel = blocks.reduce((min, b) => Math.min(min, b.rel), Infinity);
    let newTimecode: number;
    let shift = 0;
    const startsTimeBase = options.newTimeBaseClusters?.has(index) ?? false;
    // Timecode of this Cluster in the previous time base, if known
    const anchor = startsTimeBase ? options.newTimeBaseClusters?.get(index) : undefined;
    newTimeBase ||= startsTimeBase;

    if (blocks.length === 0) {
      newTimecode =
        started &&
        offsetReliable &&
        reliable &&
        !newTimeBase &&
        raw !== null &&
        raw - offset >= lastClusterTimecode
          ? raw - offset
          : lastClusterTimecode;
    } else if (!started) {
      started = true;
      newTimecode = 0;
      shift = minRel;
      // Place the previous blocks in the new time base, if their relation to this Cluster is known
      const { history } = options;
      if (history !== undefined && !reliable && historyMatches(blocks, history)) {
        const origin = (history.clusterTimecode ?? 0) + shift;
        for (const [track, abs] of history.lastAbs) {
          lastAbsByTrack.set(track, abs - origin);
        }
      }
      if (reliable && raw !== null) {
        offset = raw + shift;
        offsetReliable = true;
      }
    } else if (
      newTimeBase &&
      anchor !== undefined &&
      offsetReliable &&
      reliable &&
      raw !== null &&
      anchor - offset >= lastClusterTimecode
    ) {
      newTimecode = anchor - offset;
      offset = raw - newTimecode;
    } else if (
      offsetReliable &&
      reliable &&
      !newTimeBase &&
      raw !== null &&
      raw - offset >= lastClusterTimecode
    ) {
      newTimecode = raw - offset;
    } else {
      // Estimate: the first block of each track comes one frame after the previous one
      const firstRelByTrack = new Map<number, number>();
      const clusterDurationByTrack = new Map<number, number>();
      for (const { track, rel } of blocks) {
        const firstRel = firstRelByTrack.get(track);
        if (firstRel === undefined) {
          firstRelByTrack.set(track, rel);
        } else if (rel > firstRel && !clusterDurationByTrack.has(track)) {
          clusterDurationByTrack.set(track, rel - firstRel);
        }
      }
      // Prefer audio tracks, then the track with the shortest frames
      let estimate: number | null = null;
      let estimateRank = Infinity;
      let lowerBound = lastClusterTimecode;
      for (const [track, rel] of firstRelByTrack) {
        const previous = lastAbsByTrack.get(track);
        if (previous === undefined) {
          continue;
        }
        lowerBound = Math.max(lowerBound, previous + 1 - rel);
        const duration = durationByTrack.get(track) ?? clusterDurationByTrack.get(track);
        const rank = (tracks.audio.has(track) ? 0 : 2 ** 32) + (duration ?? 0);
        if (duration !== undefined && rank < estimateRank) {
          estimate = previous + duration - rel;
          estimateRank = rank;
        }
      }
      newTimecode = Math.max(estimate ?? lastAbs + 1 - minRel, lowerBound, 0);
      if (reliable && raw !== null) {
        offset = raw - newTimecode;
        offsetReliable = true;
      }
    }

    lastClusterTimecode = newTimecode;
    writeTimecode(buf, timecode, newTimecode);
    if (blocks.length > 0) {
      newTimeBase = false;
    }

    for (const block of blocks) {
      const rel = Math.min(Math.max(block.rel - shift, INT16_MIN), INT16_MAX);
      if (rel !== block.rel) {
        const data = block.tag.data as Uint8Array;
        const trackNumberLength = readVint(data, 0)?.length ?? 0;
        writeSigned(buf, (block.tag.dataStart ?? 0) + trackNumberLength, 2, rel);
        block.tag.value = rel;
      }
      const abs = newTimecode + rel;
      const previous = lastAbsByTrack.get(block.track);
      // Expected time between this frame and the next one of the same track
      const duration =
        getBlockDuration(block, tracks) ??
        (previous !== undefined && abs > previous ? abs - previous : undefined);
      if (duration !== undefined) {
        durationByTrack.set(block.track, duration);
      }
      lastAbsByTrack.set(block.track, abs);
      lastAbs = Math.max(lastAbs, abs);
    }
  }
};

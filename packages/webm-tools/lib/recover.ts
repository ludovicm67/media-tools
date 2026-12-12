/**
 * Recover the frames of a WebM chunk whose header is missing (for example a chunk of a
 * `MediaRecorder` recording whose first chunk was lost).
 */
import { Buffer } from "@ludovicm67/media-tools-utils";
import { parse, type TagObject } from "./decoder.js";
import { readOpusPacket } from "./opus.js";
import { fixDuration } from "./duration.js";
import { rewriteTimestamps } from "./timestamps.js";
import { readElementId, readSigned, readUnsigned, readVint, toBuffer } from "./utils.js";

// Element IDs (with their length-marker bits, like in the schema)
const ID = {
  EBML: 0x1a45dfa3,
  EBMLVersion: 0x4286,
  EBMLReadVersion: 0x42f7,
  EBMLMaxIDLength: 0x42f2,
  EBMLMaxSizeLength: 0x42f3,
  DocType: 0x4282,
  DocTypeVersion: 0x4287,
  DocTypeReadVersion: 0x4285,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Duration: 0x4489,
  MuxingApp: 0x4d80,
  WritingApp: 0x5741,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackUID: 0x73c5,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  CodecDelay: 0x56aa,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  Position: 0xa7,
  PrevSize: 0xab,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  SilentTracks: 0x5854,
  EncryptedBlock: 0xaf,
  Void: 0xec,
  CRC32: 0xbf,
  Cues: 0x1c53bb6b,
  Tags: 0x1254c367,
  Chapters: 0x1043a770,
  Attachments: 0x1941a469,
} as const;

/** Top-level elements (children of Segment) that can be skipped over when their size is known. */
const SKIPPABLE_TOP_LEVEL = new Set<number>([
  ID.SeekHead,
  ID.Info,
  ID.Tracks,
  ID.Cues,
  ID.Tags,
  ID.Chapters,
  ID.Attachments,
]);
/** Children of a Cluster that are not blocks and are ignored. */
const SKIPPABLE_IN_CLUSTER = new Set<number>([
  ID.Position,
  ID.PrevSize,
  ID.SilentTracks,
  ID.EncryptedBlock,
  ID.Void,
  ID.CRC32,
]);

const DEFAULT_TIMECODE_SCALE = 1_000_000;
const DEFAULT_SAMPLING_FREQUENCY = 48000;
const MUXING_APP = "@ludovicm67/webm-tools recover";
/** Number of elements following a resynchronization candidate that must be valid. */
const CHAIN_LENGTH = 3;

/** Values to use in a synthesized header, for what can not be read from the data. */
export interface RecoverHints {
  /**
   * Number of channels of the Opus tracks. Default: 2 if a packet is coded in stereo
   * (TOC stereo flag), 1 otherwise.
   */
  channels?: number;
  /** Pre-skip of the synthesized OpusHead (CodecPrivate), in 48 kHz samples. Default: 0. */
  preSkip?: number;
  /** SamplingFrequency of the audio tracks (informative for Opus). Default: 48000. */
  sampleRate?: number;
  /**
   * TimecodeScale, in nanoseconds. Default: inferred from the Opus packet durations and the
   * block timestamps, or 1000000 (what browsers write).
   */
  timecodeScale?: number;
  /** Drop the video tracks, keeping only the audio. Default: false. */
  dropVideo?: boolean;
}

export interface RecoverOptions {
  /** Values to use in a synthesized header. */
  hints?: RecoverHints;
  /**
   * A "header donor": the first chunk (or any data starting with the header) of another
   * recording made with the same browser and settings. Its EBML header, Info and Tracks are
   * used instead of synthesized ones (the track numbers and codecs must match the chunk).
   */
  header?: Uint8Array;
  /** Log what is done using `console.debug`. */
  debug?: boolean;
}

/** A track of the recovered file. */
export interface RecoveredTrack {
  /** Track number. */
  id: number;
  type: "audio" | "video";
  /** "opus", "vp8", "vp9", or the CodecID of the donor's track (lower case, without prefix). */
  codec: string;
  channels?: number;
  sampleRate?: number;
  width?: number;
  height?: number;
  /** Number of recovered frames (blocks). */
  frames: number;
  /** Header fields that were read from the data of the chunk. */
  inferred: string[];
  /** Header fields that were guessed (defaults) or taken from the hints. */
  guessed: string[];
}

/** A track of the chunk that is not in the output. */
export interface DroppedTrack {
  id: number;
  reason: string;
  /** Number of blocks of the track in the chunk. */
  frames: number;
}

/** What `recover` did, and how much it had to guess. */
export interface RecoverReport {
  /** Where the header comes from: found in the chunk, taken from the donor, or synthesized. */
  header: "data" | "donor" | "synthesized";
  tracks: RecoveredTrack[];
  droppedTracks: DroppedTrack[];
  /** Bytes before the first usable Cluster or block (resynchronization). */
  skippedBytes: number;
  /** Bytes after the first usable Cluster or block that could not be read (garbage). */
  invalidBytes: number;
  /** Bytes of the incomplete element at the end of the chunk (dropped). */
  trailingBytes: number;
  /** Number of Clusters in the output. */
  clusters: number;
  /** Number of recovered frames (complete blocks present in the chunk). */
  frames: number;
  /**
   * Number of frames that were dropped: the incomplete block at the end of the chunk, video
   * frames before the first keyframe, blocks of dropped tracks.
   */
  droppedFrames: number;
  /** Duration of the recovered audio, in seconds, from the Opus packets (0 if unknown). */
  duration: number;
  /** TimecodeScale of the output, in nanoseconds. */
  timecodeScale: number;
  /** How likely the output is to play correctly. */
  confidence: "high" | "medium" | "low";
  /** What was done (informative). */
  notes: string[];
  /** What may go wrong. */
  warnings: string[];
}

export interface RecoverResult {
  /** The recovered file: EBML header, Segment (unknown size), Info, Tracks, Clusters. */
  data: Buffer;
  report: RecoverReport;
}

interface BlockRef {
  /** Offset of the element (its ID) in the buffer. */
  start: number;
  end: number;
  /** Offset of the track number in the buffer. */
  bodyStart: number;
  track: number;
  /** Length of the track number vint. */
  trackLength: number;
  timecode: number;
  laced: boolean;
  keyframe: boolean;
  /** Frame data (if not laced). */
  payload: Uint8Array;
  group: boolean;
}

interface ClusterRef {
  /** Timecode of the Cluster, `null` for the synthetic Cluster of the leading blocks. */
  timecode: number | null;
  blocks: BlockRef[];
}

interface WalkResult {
  clusters: ClusterRef[];
  invalidBytes: number;
  trailingBytes: number;
  /** Whether the trailing incomplete element is a block. */
  trailingBlock: boolean;
}

/** Read an element header, or `undefined` if invalid / truncated. */
const readHeader = (
  buf: Uint8Array,
  pos: number,
): { id: number; dataStart: number; size: number | null; truncated: boolean } | "invalid" => {
  try {
    const id = readElementId(buf, pos);
    if (id === null) {
      return { id: -1, dataStart: buf.length, size: null, truncated: true };
    }
    const size = readVint(buf, pos + id.length);
    if (size === null) {
      return { id: id.id, dataStart: buf.length, size: null, truncated: true };
    }
    return {
      id: id.id,
      dataStart: pos + id.length + size.length,
      size: size.unknown ? null : size.value,
      truncated: false,
    };
  } catch {
    return "invalid";
  }
};

/** Parse the body of a SimpleBlock or Block (`buf[start:end]`), `undefined` if invalid. */
const readBlockBody = (
  buf: Uint8Array,
  start: number,
  end: number,
  simple: boolean,
): Omit<BlockRef, "start" | "end" | "group"> | undefined => {
  let track;
  try {
    track = readVint(buf, start);
  } catch {
    return undefined;
  }
  if (!track || track.unknown || track.value === 0 || track.length > 2) {
    return undefined;
  }
  const flagsOffset = start + track.length + 2;
  if (flagsOffset >= end) {
    return undefined;
  }
  const flags = buf[flagsOffset];
  // Reserved bits must be zero (SimpleBlock: 0x70; Block: everything but invisible and lacing)
  if ((simple && (flags & 0x70) !== 0) || (!simple && (flags & 0xf1) !== 0)) {
    return undefined;
  }
  return {
    bodyStart: start,
    track: track.value,
    trackLength: track.length,
    timecode: readSigned(buf.subarray(start + track.length, flagsOffset)) as number,
    laced: (flags & 0x06) !== 0,
    keyframe: simple && (flags & 0x80) !== 0,
    payload: buf.subarray(flagsOffset + 1, end),
  };
};

/** Read the block element at `pos` (SimpleBlock or BlockGroup with a Block), if valid and complete. */
const readBlockAt = (buf: Uint8Array, pos: number): BlockRef | undefined => {
  const header = readHeader(buf, pos);
  if (header === "invalid" || header.truncated || header.size === null) {
    return undefined;
  }
  const end = header.dataStart + header.size;
  if (end > buf.length) {
    return undefined;
  }
  if (header.id === ID.SimpleBlock) {
    const body = readBlockBody(buf, header.dataStart, end, true);
    return body && { ...body, start: pos, end, group: false };
  }
  if (header.id === ID.BlockGroup) {
    // The Block must be one of the children
    let child = header.dataStart;
    while (child < end) {
      const childHeader = readHeader(buf, child);
      if (childHeader === "invalid" || childHeader.truncated || childHeader.size === null) {
        return undefined;
      }
      const childEnd = childHeader.dataStart + childHeader.size;
      if (childEnd > end) {
        return undefined;
      }
      if (childHeader.id === ID.Block) {
        const body = readBlockBody(buf, childHeader.dataStart, childEnd, false);
        return body && { ...body, start: pos, end, group: true };
      }
      child = childEnd;
    }
  }
  return undefined;
};

/** Whether a Cluster starts at `pos`: ID, size, then a Timecode (possibly after a CRC-32). */
const isClusterAt = (buf: Uint8Array, pos: number): boolean => {
  const header = readHeader(buf, pos);
  if (header === "invalid" || header.truncated || header.id !== ID.Cluster) {
    return false;
  }
  let child = header.dataStart;
  for (let i = 0; i < 2; i++) {
    const childHeader = readHeader(buf, child);
    if (childHeader === "invalid" || childHeader.truncated || childHeader.size === null) {
      return false;
    }
    if (childHeader.id === ID.Timecode) {
      return childHeader.size >= 1 && childHeader.size <= 8;
    }
    if (childHeader.id !== ID.CRC32 || childHeader.size !== 4) {
      return false;
    }
    child = childHeader.dataStart + 4;
  }
  return false;
};

/**
 * Whether the elements following `pos` (in a Cluster) are valid, up to `CHAIN_LENGTH` elements
 * or the end of the data (where an element may be truncated).
 */
const isValidChain = (buf: Uint8Array, pos: number, length = CHAIN_LENGTH): boolean => {
  for (let count = 0; count < length; count++) {
    if (pos === buf.length) {
      return true;
    }
    const header = readHeader(buf, pos);
    if (header === "invalid") {
      return false;
    }
    if (header.truncated) {
      return true;
    }
    if (header.id === ID.Cluster) {
      return isClusterAt(buf, pos) || buf.length - pos < 32;
    }
    if (header.id === ID.EBML) {
      return true; // Another recording starts
    }
    if (header.size === null) {
      return false; // Only Clusters (and Segments) have unknown sizes here
    }
    const end = header.dataStart + header.size;
    if (header.id === ID.SimpleBlock || header.id === ID.BlockGroup) {
      if (end > buf.length) {
        // Truncated at the end of the data: check what can be checked
        if (buf.length - header.dataStart < 4) {
          return true; // Not even the block header (track number, timecode and flags)
        }
        return readBlockBody(buf, header.dataStart, buf.length, header.id === ID.SimpleBlock)
          ? true
          : header.id === ID.BlockGroup;
      }
      if (!readBlockAt(buf, pos)) {
        return false;
      }
    } else if (
      !SKIPPABLE_IN_CLUSTER.has(header.id) &&
      !SKIPPABLE_TOP_LEVEL.has(header.id) &&
      header.id !== ID.Timecode
    ) {
      return false;
    }
    if (end > buf.length) {
      return true;
    }
    pos = end;
  }
  return true;
};

/** Find the next resynchronization point at or after `from`: a Cluster, or a block if allowed. */
const findResyncPoint = (buf: Uint8Array, from: number, allowBlocks: boolean): number => {
  for (let pos = from; pos < buf.length; pos++) {
    const byte = buf[pos];
    if (byte === 0x1f && isClusterAt(buf, pos)) {
      const header = readHeader(buf, pos);
      if (header !== "invalid" && isValidChain(buf, header.dataStart)) {
        return pos;
      }
    }
    if (allowBlocks && (byte === ID.SimpleBlock || byte === ID.BlockGroup)) {
      const block = readBlockAt(buf, pos);
      if (block && isValidChain(buf, block.end)) {
        return pos;
      }
    }
  }
  return -1;
};

/** Walk the Clusters and blocks from a resynchronization point. */
const walk = (buf: Uint8Array, start: number): WalkResult => {
  const clusters: ClusterRef[] = [];
  let current: ClusterRef | null = null;
  let clusterEnd = Infinity;
  let invalidBytes = 0;
  let trailingBytes = 0;
  let trailingBlock = false;
  let pos = start;

  const resync = () => {
    const next = findResyncPoint(buf, pos + 1, false);
    const end = next === -1 ? buf.length : next;
    invalidBytes += end - pos;
    pos = end;
    current = null;
  };

  while (pos < buf.length) {
    if (current !== null && pos >= clusterEnd) {
      current = null;
      clusterEnd = Infinity;
    }
    const header = readHeader(buf, pos);
    if (header === "invalid") {
      resync();
      continue;
    }
    if (header.truncated) {
      trailingBytes = buf.length - pos;
      trailingBlock = header.id === ID.SimpleBlock || header.id === ID.BlockGroup;
      break;
    }
    const { id, dataStart, size } = header;
    const end = size === null ? Infinity : dataStart + size;

    if (id === ID.Cluster) {
      if (!isClusterAt(buf, pos)) {
        if (buf.length - dataStart < 16) {
          // The data ends in the header of the Cluster.
          trailingBytes = buf.length - pos;
          break;
        }
        resync();
        continue;
      }
      current = { timecode: null, blocks: [] };
      clusters.push(current);
      clusterEnd = end;
      pos = dataStart;
      continue;
    }
    if (id === ID.SimpleBlock || id === ID.BlockGroup || id === ID.Timecode) {
      if (end > buf.length) {
        trailingBytes = buf.length - pos;
        trailingBlock = id !== ID.Timecode;
        break;
      }
      if (id === ID.Timecode) {
        if (current === null || size === null || size > 8) {
          resync();
          continue;
        }
        if (current.timecode === null && current.blocks.length === 0) {
          current.timecode = Number(readUnsigned(buf.subarray(dataStart, end)));
        }
        pos = end;
        continue;
      }
      // The next element must be valid too: otherwise the end of this block is probably garbage.
      const block = readBlockAt(buf, pos);
      if (!block || !isValidChain(buf, block.end, 1)) {
        resync();
        continue;
      }
      if (current === null) {
        if (clusters.length > 0 || pos !== start) {
          // A block outside of a Cluster (after a garbage range): its timing is unknown.
          resync();
          continue;
        }
        // The leading blocks of the chunk belong to a Cluster that started before it.
        current = { timecode: null, blocks: [] };
        clusters.push(current);
      }
      current.blocks.push(block);
      pos = end;
      continue;
    }
    if (SKIPPABLE_IN_CLUSTER.has(id) || SKIPPABLE_TOP_LEVEL.has(id)) {
      if (end > buf.length) {
        trailingBytes = buf.length - pos;
        break;
      }
      if (SKIPPABLE_TOP_LEVEL.has(id)) {
        current = null;
      }
      pos = end;
      continue;
    }
    if (id === ID.EBML || id === ID.Segment) {
      // Another recording starts: stop here.
      invalidBytes += buf.length - pos;
      break;
    }
    resync();
  }
  return { clusters, invalidBytes, trailingBytes, trailingBlock };
};

// ---------------------------------------------------------------------------
// Codec detection
// ---------------------------------------------------------------------------

/** Read the frame size of a VP8 keyframe (RFC 6386, section 9.1). */
const readVp8Keyframe = (frame: Uint8Array): { width: number; height: number } | undefined => {
  if (frame.length < 10 || (frame[0] & 0x01) !== 0) {
    return undefined; // interframe
  }
  if (frame[3] !== 0x9d || frame[4] !== 0x01 || frame[5] !== 0x2a) {
    return undefined;
  }
  const width = (frame[6] | (frame[7] << 8)) & 0x3fff;
  const height = (frame[8] | (frame[9] << 8)) & 0x3fff;
  return width > 0 && height > 0 ? { width, height } : undefined;
};

/** Read the frame size of a VP9 keyframe (VP9 bitstream specification, section 6.2). */
const readVp9Keyframe = (frame: Uint8Array): { width: number; height: number } | undefined => {
  let bit = 0;
  const read = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = frame[bit >> 3];
      if (byte === undefined) {
        throw new RangeError("end of frame");
      }
      value = (value << 1) | ((byte >> (7 - (bit & 7))) & 1);
      bit++;
    }
    return value;
  };
  try {
    if (read(2) !== 2) {
      return undefined; // frame_marker
    }
    const profile = read(1) | (read(1) << 1);
    if (profile === 3 && read(1) !== 0) {
      return undefined;
    }
    if (read(1) === 1 || read(1) !== 0) {
      return undefined; // show_existing_frame, or frame_type is not KEY_FRAME
    }
    read(2); // show_frame, error_resilient_mode
    if (read(8) !== 0x49 || read(8) !== 0x83 || read(8) !== 0x42) {
      return undefined; // sync code
    }
    if (profile >= 2) {
      read(1); // ten_or_twelve_bit
    }
    const colorSpace = read(3);
    if (colorSpace !== 7) {
      read(1); // color_range
      if (profile === 1 || profile === 3) {
        read(3); // subsampling_x, subsampling_y, reserved_zero
      }
    } else if (profile === 1 || profile === 3) {
      read(1);
    }
    return { width: read(16) + 1, height: read(16) + 1 };
  } catch {
    return undefined;
  }
};

interface TrackAnalysis {
  id: number;
  blocks: BlockRef[];
  kind: "opus" | "vp8" | "vp9" | "unknown";
  channels?: number;
  width?: number;
  height?: number;
  /** Nanoseconds per timestamp unit, when the Opus packet durations match the timestamps. */
  timecodeScale?: number;
  /** Whether the Opus packet durations could not be checked against the timestamps. */
  unchecked?: boolean;
  reason?: string;
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/** Whether all the frames look like VP8 interframes (frame tag, RFC 6386, section 9.1). */
const looksLikeVp8Interframes = (frames: Uint8Array[]): boolean =>
  frames.length > 0 &&
  frames.every((frame) => {
    if (frame.length < 3) {
      return false;
    }
    const tag = frame[0] | (frame[1] << 8) | (frame[2] << 16);
    const version = (tag >> 1) & 7;
    const firstPartitionSize = tag >> 5;
    return (tag & 1) === 1 && version <= 3 && firstPartitionSize < frame.length;
  });

/**
 * Find out what a track is from its frames.
 *
 * @param id Track number.
 * @param clusters Clusters.
 * @param expectedScale TimecodeScale of the header or of the hints, if known.
 */
const analyzeTrack = (
  id: number,
  clusters: ClusterRef[],
  expectedScale: number | undefined,
): TrackAnalysis => {
  const blocks = clusters.flatMap((cluster) => cluster.blocks.filter((b) => b.track === id));
  const analysis: TrackAnalysis = { id, blocks, kind: "unknown" };
  const unlaced = blocks.filter((block) => !block.laced);
  for (const block of unlaced) {
    const vp8 = readVp8Keyframe(block.payload);
    if (vp8) {
      return { ...analysis, kind: "vp8", ...vp8 };
    }
    const vp9 = readVp9Keyframe(block.payload);
    if (vp9) {
      return { ...analysis, kind: "vp9", ...vp9 };
    }
  }
  const notOpus = (why: string): TrackAnalysis => ({
    ...analysis,
    reason: looksLikeVp8Interframes(unlaced.map((b) => b.payload))
      ? "probably VP8 video, without a keyframe in the chunk"
      : `unknown codec (${why})`,
  });

  // Opus: every packet must be valid, and the durations must match the timestamps.
  const infos = unlaced.map((block) => readOpusPacket(block.payload));
  if (unlaced.length === 0 || infos.some((info) => info === undefined)) {
    return notOpus("not Opus, no VP8/VP9 keyframe");
  }
  const samples = new Map(unlaced.map((block, i) => [block, infos[i]?.samples ?? 0]));
  // Pairs of consecutive frames whose distance is known: in the same Cluster, or in Clusters
  // with known Timecodes (the leading blocks are in a Cluster whose Timecode is unknown).
  const pairs: { samples: number; delta: number }[] = [];
  let previous: { abs: number; samples: number; cluster: ClusterRef } | undefined;
  for (const cluster of clusters) {
    for (const block of cluster.blocks) {
      if (block.track !== id || block.laced) {
        continue;
      }
      const abs = (cluster.timecode ?? 0) + block.timecode;
      if (previous && (previous.cluster === cluster || cluster.timecode !== null)) {
        if (previous.cluster.timecode !== null || previous.cluster === cluster) {
          pairs.push({ samples: previous.samples, delta: abs - previous.abs });
        }
      }
      previous = { abs, samples: samples.get(block) ?? 0, cluster };
    }
  }
  const nanoseconds = (pair: { samples: number }) => (pair.samples * 1e9) / 48000;
  let timecodeScale: number | undefined;
  if (pairs.length > 0) {
    const target = expectedScale ?? DEFAULT_TIMECODE_SCALE;
    const matches = pairs.filter(
      (pair) => Math.abs(pair.delta - nanoseconds(pair) / target) <= 1,
    ).length;
    const estimates = pairs.filter((p) => p.delta > 0).map((p) => nanoseconds(p) / p.delta);
    const estimate = estimates.length > 0 ? median(estimates) : 0;
    if (matches >= pairs.length * 0.75) {
      timecodeScale = target;
    } else if (
      expectedScale === undefined &&
      pairs.length >= 4 &&
      estimates.length === pairs.length &&
      estimates.every((value) => Math.abs(value / estimate - 1) < 0.02)
    ) {
      timecodeScale = Math.round(estimate);
    } else {
      return notOpus("the durations of the packets do not match the timestamps");
    }
  }
  return {
    ...analysis,
    kind: "opus",
    channels: infos.some((info) => info?.stereo) ? 2 : 1,
    ...(timecodeScale !== undefined ? { timecodeScale } : { unchecked: true }),
  };
};

// ---------------------------------------------------------------------------
// EBML writing
// ---------------------------------------------------------------------------

const idBytes = (id: number): number[] => {
  const bytes: number[] = [];
  for (let value = id; value > 0; value = Math.floor(value / 256)) {
    bytes.unshift(value % 256);
  }
  return bytes;
};

const sizeBytes = (size: number): number[] => {
  for (let length = 1; length <= 8; length++) {
    if (size < 2 ** (7 * length) - 1) {
      const bytes: number[] = [];
      let value = size;
      for (let i = 0; i < length; i++) {
        bytes.unshift(value % 256);
        value = Math.floor(value / 256);
      }
      bytes[0] |= 0x80 >> (length - 1);
      return bytes;
    }
  }
  throw new RangeError(`Element too large: ${size} bytes`);
};

const element = (id: number, ...content: Uint8Array[]): Buffer => {
  const data = Buffer.concat(content);
  return Buffer.concat([Buffer.from([...idBytes(id), ...sizeBytes(data.length)]), data]);
};

const uintElement = (id: number, value: number): Buffer => {
  const bytes: number[] = [];
  for (let rest = value; bytes.length === 0 || rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return element(id, Buffer.from(bytes));
};

const floatElement = (id: number, value: number): Buffer => {
  const data = Buffer.alloc(8);
  data.writeDoubleBE(value, 0);
  return element(id, data);
};

const stringElement = (id: number, value: string): Buffer =>
  element(id, Buffer.from(value, "utf8"));

/** Cluster with an unknown size, followed by a Timecode with an 8-byte value. */
const clusterStart = (timecode: number): Buffer => {
  const data = Buffer.from([
    0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xe7, 0x88, 0, 0, 0, 0,
    0, 0, 0, 0,
  ]);
  data.writeBigUInt64BE(BigInt(Math.max(0, Math.round(timecode))), 14);
  return data;
};

const SEGMENT_UNKNOWN_SIZE = [
  0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

const opusHead = (channels: number, preSkip: number): Buffer => {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1;
  head[9] = channels;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48000, 12);
  return head;
};

// ---------------------------------------------------------------------------
// Existing headers (in the chunk or in the donor)
// ---------------------------------------------------------------------------

interface HeaderTrack {
  number: number;
  type: number | undefined;
  codecId: string | undefined;
  channels?: number;
  sampleRate?: number;
  width?: number;
  height?: number;
  /** Bytes of the TrackEntry element. */
  bytes: Buffer;
}

interface ExistingHeader {
  /** Offset of the EBML header in the data it was found in. */
  start: number;
  /** End of the header (offset of the first element after Tracks and the other header elements). */
  end: number;
  ebml: Buffer;
  info: Buffer | null;
  tracks: HeaderTrack[];
  timecodeScale: number;
}

/**
 * Rebuild an Info element without its Duration: the duration of the recording is not the one of
 * the recovered chunk (and WebKit does not play a file whose Duration is 0, as Firefox writes).
 */
const withoutDuration = (buf: Uint8Array, dataStart: number, end: number): Buffer => {
  const kept: Uint8Array[] = [];
  for (let pos = dataStart; pos < end;) {
    const child = readHeader(buf, pos);
    if (child === "invalid" || child.truncated || child.size === null) {
      return element(ID.Info, buf.subarray(dataStart, end)); // keep it as is
    }
    const childEnd = child.dataStart + child.size;
    if (child.id !== ID.Duration) {
      kept.push(buf.subarray(pos, childEnd));
    }
    pos = childEnd;
  }
  return element(ID.Info, ...kept);
};

/** Find a complete WebM header (EBML header, Segment, Info, Tracks) in the data. */
const findHeader = (buf: Uint8Array, from = 0): ExistingHeader | undefined => {
  for (let start = from; start + 4 <= buf.length; start++) {
    if (buf[start] !== 0x1a || buf[start + 1] !== 0x45) {
      continue;
    }
    const ebml = readHeader(buf, start);
    if (ebml === "invalid" || ebml.truncated || ebml.id !== ID.EBML || ebml.size === null) {
      continue;
    }
    const ebmlEnd = ebml.dataStart + ebml.size;
    const segment = readHeader(buf, ebmlEnd);
    if (segment === "invalid" || segment.truncated || segment.id !== ID.Segment) {
      continue;
    }
    let pos = segment.dataStart;
    let info: Buffer | null = null;
    let tracksElement: Buffer | null = null;
    while (pos < buf.length) {
      const child = readHeader(buf, pos);
      if (
        child === "invalid" ||
        child.truncated ||
        child.size === null ||
        child.id === ID.Cluster
      ) {
        break;
      }
      const end = child.dataStart + child.size;
      if (end > buf.length) {
        break;
      }
      if (child.id === ID.Info) {
        info = withoutDuration(buf, child.dataStart, end);
      } else if (child.id === ID.Tracks) {
        tracksElement = toBuffer(buf.subarray(pos, end));
      }
      pos = end;
    }
    if (tracksElement === null) {
      continue;
    }
    const ebmlBytes = toBuffer(buf.subarray(start, ebmlEnd));
    let tracks: HeaderTrack[];
    let timecodeScale = DEFAULT_TIMECODE_SCALE;
    try {
      ({ tracks, timecodeScale } = describeHeader(
        Buffer.concat([
          ebmlBytes,
          Buffer.from(SEGMENT_UNKNOWN_SIZE),
          info ?? Buffer.alloc(0),
          tracksElement,
        ]),
      ));
    } catch {
      continue;
    }
    return { start, end: pos, ebml: ebmlBytes, info, tracks, timecodeScale };
  }
  return undefined;
};

/** Read the tracks and the TimecodeScale of a header. */
const describeHeader = (header: Buffer): { tracks: HeaderTrack[]; timecodeScale: number } => {
  const { events, buffer } = parse(header);
  const tracks: HeaderTrack[] = [];
  let timecodeScale = DEFAULT_TIMECODE_SCALE;
  let entry: TagObject | null = null;
  let track: Partial<HeaderTrack> = {};
  const value = (tag: TagObject) => (typeof tag.value === "number" ? tag.value : undefined);
  for (const [kind, tag] of events) {
    if (tag.name === "TrackEntry") {
      if (kind === "start") {
        entry = tag;
        track = {};
      } else if (entry !== null && typeof track.number === "number" && !tag.incomplete) {
        tracks.push({
          ...track,
          number: track.number,
          type: track.type,
          codecId: track.codecId,
          bytes: toBuffer(buffer.subarray(entry.start, entry.end)),
        });
        entry = null;
      }
      continue;
    }
    if (kind !== "tag") {
      continue;
    }
    switch (tag.name) {
      case "TimecodeScale":
        timecodeScale = value(tag) || DEFAULT_TIMECODE_SCALE;
        break;
      case "TrackNumber":
        track.number = value(tag);
        break;
      case "TrackType":
        track.type = value(tag);
        break;
      case "CodecID":
        track.codecId = typeof tag.value === "string" ? tag.value : undefined;
        break;
      case "Channels":
        track.channels = value(tag);
        break;
      case "SamplingFrequency":
        track.sampleRate = value(tag);
        break;
      case "PixelWidth":
        track.width = value(tag);
        break;
      case "PixelHeight":
        track.height = value(tag);
        break;
      default:
        break;
    }
  }
  return { tracks, timecodeScale };
};

const CODEC_IDS: Record<TrackAnalysis["kind"], string> = {
  opus: "A_OPUS",
  vp8: "V_VP8",
  vp9: "V_VP9",
  unknown: "",
};

const codecName = (codecId: string | undefined): string =>
  (codecId ?? "unknown").replace(/^[AV]_/, "").toLowerCase();

const validateHints = (hints: RecoverHints): void => {
  const check = (name: keyof RecoverHints, min: number, max: number, integer = true) => {
    const value = hints[name];
    if (
      value !== undefined &&
      (typeof value !== "number" ||
        (integer && !Number.isInteger(value)) ||
        !(value >= min && value <= max))
    ) {
      throw new RangeError(
        `Invalid hint ${name}: ${value} (expected a number in [${min}, ${max}])`,
      );
    }
  };
  check("channels", 1, 2);
  check("preSkip", 0, 0xffff);
  check("sampleRate", 1, 1e6, false);
  check("timecodeScale", 1, 1e9);
};

/**
 * Recover the frames of a WebM chunk without the first chunk of the recording (which holds the
 * EBML header and the Tracks), so that what can be saved plays on its own.
 *
 * - The chunk is resynchronized on the first valid Cluster or block. Candidates are validated by
 *   their structure (IDs, sizes, track number, reserved flags) and by the elements that follow.
 *   If the chunk starts with a block whose ID byte is missing (Chromium ends each chunk with the
 *   first byte of the next SimpleBlock), that block is restored.
 * - The leading blocks of a Cluster that started before the chunk go in a new Cluster; the
 *   Clusters are rewritten with an unknown size, other elements (Cues, Tags…) are dropped.
 * - Each track is identified from its frames: Opus (valid packets whose durations match the
 *   timestamps, channel count from the TOC stereo flag), VP8 or VP9 (frame size read from a
 *   keyframe; frames before the first keyframe are dropped). Other tracks are dropped.
 * - The header is, in order of preference: the one found in the chunk, the one of the `header`
 *   donor (its tracks must match), or a synthesized one (EBML header with DocType webm, Info,
 *   Tracks with one TrackEntry per recovered track).
 * - Timestamps are rebased so that the output starts at 0.
 * - Like the outputs of `fix`, the output has a Duration and Cues (see `fixDuration`); as it is
 *   complete, the Segment and the Clusters have a known size.
 *
 * @param chunk The chunk to recover.
 * @param options Options.
 * @returns The recovered file and a report of what was inferred, guessed and dropped.
 * @throws {Error} If nothing can be recovered (no valid Cluster or block, no track that can be
 *   identified), or if the donor has no header or its tracks do not match the chunk.
 */
export const recover = (chunk: Uint8Array, options: RecoverOptions = {}): RecoverResult => {
  const hints = options.hints ?? {};
  validateHints(hints);
  const notes: string[] = [];
  const warnings: string[] = [];

  // Header found in the chunk, or donor.
  let buf = toBuffer(chunk);
  const ownHeader = findHeader(buf);
  let header: ExistingHeader | undefined = ownHeader;
  let source: RecoverReport["header"] = ownHeader ? "data" : "synthesized";
  if (!header && options.header) {
    header = findHeader(toBuffer(options.header));
    if (!header) {
      throw new Error(
        "The header donor does not contain a complete WebM header (EBML header, Segment and Tracks)",
      );
    }
    source = "donor";
  }

  // Resynchronize.
  let offsetShift = 0; // 1 when a missing SimpleBlock ID was restored
  let start: number;
  if (ownHeader) {
    start = findResyncPoint(buf, ownHeader.end, false);
    if (start === -1) {
      start = findResyncPoint(buf, ownHeader.end, true);
    }
  } else {
    start = findResyncPoint(buf, 0, true);
    if (start !== 0 && buf.length > 0 && buf[0] !== ID.SimpleBlock && buf[0] !== 0x1f) {
      const restored = Buffer.concat([Buffer.from([ID.SimpleBlock]), buf]);
      const block = readBlockAt(restored, 0);
      if (block && block.end < restored.length && isValidChain(restored, block.end)) {
        buf = restored;
        start = 0;
        offsetShift = 1;
        notes.push("Restored the missing ID byte of the first SimpleBlock");
      }
    }
  }
  if (start === -1) {
    throw new Error("Nothing to recover: no valid Cluster or block found in the chunk");
  }
  const skippedBytes = Math.max(0, start - offsetShift);
  if (skippedBytes > 0) {
    notes.push(`Skipped ${skippedBytes} bytes before the first usable Cluster or block`);
  }

  const { clusters, invalidBytes, trailingBytes, trailingBlock } = walk(buf, start);
  let droppedFrames = trailingBlock ? 1 : 0;
  if (trailingBytes > 0) {
    notes.push(`Dropped the incomplete element at the end of the chunk (${trailingBytes} bytes)`);
  }
  if (invalidBytes > 0) {
    warnings.push(`Ignored ${invalidBytes} bytes that could not be read`);
  }

  // Identify the tracks.
  const expectedScale = hints.timecodeScale ?? header?.timecodeScale;
  const trackNumbers = [...new Set(clusters.flatMap((c) => c.blocks.map((b) => b.track)))].sort(
    (a, b) => a - b,
  );
  const droppedTracks: DroppedTrack[] = [];
  const kept = new Map<number, TrackAnalysis>();
  for (const id of trackNumbers) {
    const analysis = analyzeTrack(id, clusters, expectedScale);
    const headerTrack = header?.tracks.find((t) => t.number === id);
    const isVideo = analysis.kind === "vp8" || analysis.kind === "vp9" || headerTrack?.type === 1;
    if (isVideo && hints.dropVideo) {
      droppedTracks.push({ id, frames: analysis.blocks.length, reason: "dropVideo hint" });
    } else if (headerTrack || analysis.kind !== "unknown" || header?.tracks.length === 1) {
      kept.set(id, analysis);
    } else {
      droppedTracks.push({ id, frames: analysis.blocks.length, reason: analysis.reason ?? "" });
    }
  }

  // MediaRecorder records at most one audio track: a frame or two of another track (whose
  // durations can not be checked against the timestamps) may look like Opus packets by chance.
  if (!header && [...kept.values()].some((a) => a.kind === "opus" && !a.unchecked)) {
    for (const [id, analysis] of kept) {
      if (analysis.kind === "opus" && analysis.unchecked) {
        kept.delete(id);
        droppedTracks.push({
          id,
          frames: analysis.blocks.length,
          reason: "unknown codec (too few frames to identify it)",
        });
      }
    }
  }

  // Match the tracks with the header (donor or found in the chunk).
  const renumber = new Map<number, number>();
  if (header) {
    const unmatched = [...kept.keys()].filter((id) => !header.tracks.some((t) => t.number === id));
    const free = header.tracks.filter((t) => !kept.has(t.number));
    for (const id of unmatched) {
      const analysis = kept.get(id) as TrackAnalysis;
      const candidates = free.filter(
        (t) => analysis.kind === "unknown" || t.codecId === CODEC_IDS[analysis.kind],
      );
      if (candidates.length !== 1 || unmatched.length > 1) {
        throw new Error(
          `Track ${id} of the chunk (${analysis.kind}) does not match the tracks of the header (${header.tracks
            .map((t) => `${t.number}: ${t.codecId}`)
            .join(", ")})`,
        );
      }
      renumber.set(id, candidates[0].number);
      notes.push(`Renumbered track ${id} to the header's track ${candidates[0].number}`);
    }
    for (const [id, analysis] of kept) {
      const headerTrack = header.tracks.find((t) => t.number === (renumber.get(id) ?? id));
      if (analysis.kind !== "unknown" && headerTrack?.codecId !== CODEC_IDS[analysis.kind]) {
        throw new Error(
          `Track ${id} of the chunk looks like ${analysis.kind}, but it is ${headerTrack?.codecId} in the header`,
        );
      }
      if (analysis.kind === "opus" && headerTrack?.channels === 1 && analysis.channels === 2) {
        warnings.push(`Track ${id}: the header is mono, but the chunk has stereo packets`);
      }
    }
  }

  // How to find the keyframes of the video tracks.
  const keyframes = new Map<number, "vp8" | "vp9" | "flag">();
  for (const [id, analysis] of kept) {
    const codecId = header?.tracks.find((t) => t.number === (renumber.get(id) ?? id))?.codecId;
    if (analysis.kind === "vp8" || codecId === "V_VP8") {
      keyframes.set(id, "vp8");
    } else if (analysis.kind === "vp9" || codecId === "V_VP9") {
      keyframes.set(id, "vp9");
    } else if (codecId?.startsWith("V_")) {
      keyframes.set(id, "flag");
    }
  }

  // Select the blocks.
  const outputClusters: { timecode: number | null; blocks: Buffer[] }[] = [];
  const framesByTrack = new Map<number, number>();
  const waitingForKeyframe = new Set(keyframes.keys());
  for (const cluster of clusters) {
    const blocks: Buffer[] = [];
    for (const block of cluster.blocks) {
      if (!kept.has(block.track)) {
        droppedFrames++;
        continue;
      }
      if (waitingForKeyframe.has(block.track)) {
        const kind = keyframes.get(block.track);
        const isKeyframe =
          kind === "flag"
            ? block.keyframe
            : !block.laced &&
              (kind === "vp8" ? readVp8Keyframe(block.payload) : readVp9Keyframe(block.payload)) !==
                undefined;
        if (!isKeyframe) {
          droppedFrames++;
          continue;
        }
        waitingForKeyframe.delete(block.track);
      }
      const newNumber = renumber.get(block.track);
      let bytes = toBuffer(buf.subarray(block.start, block.end));
      if (newNumber !== undefined) {
        const body = Buffer.concat([
          Buffer.from(sizeBytes(newNumber)),
          buf.subarray(block.bodyStart + block.trackLength, block.end),
        ]);
        // The other children of a BlockGroup (BlockDuration, ReferenceBlock…) are dropped.
        bytes = block.group
          ? element(ID.BlockGroup, element(ID.Block, body))
          : element(ID.SimpleBlock, body);
      }
      blocks.push(bytes);
      framesByTrack.set(block.track, (framesByTrack.get(block.track) ?? 0) + 1);
    }
    if (blocks.length > 0) {
      outputClusters.push({ timecode: cluster.timecode, blocks });
    }
  }
  for (const [id, analysis] of kept) {
    const written = framesByTrack.get(id) ?? 0;
    if (written === 0) {
      kept.delete(id);
      droppedTracks.push({
        id,
        frames: analysis.blocks.length,
        reason: keyframes.has(id) ? "no keyframe in the chunk" : "no complete frame",
      });
    } else if (written < analysis.blocks.length) {
      notes.push(
        `Track ${id}: dropped ${analysis.blocks.length - written} video frame(s) before the first keyframe`,
      );
    }
  }
  droppedTracks.sort((a, b) => a.id - b.id);
  if (droppedTracks.length > 0) {
    warnings.push(
      `Dropped track(s): ${droppedTracks.map((t) => `${t.id} (${t.reason})`).join(", ")}`,
    );
  }
  if (kept.size === 0) {
    throw new Error(
      `Nothing to recover: no frame of a track that can be identified (${
        droppedTracks.map((t) => `track ${t.id}: ${t.reason}`).join("; ") || "no frame"
      })`,
    );
  }

  // Header.
  const outputTracks: RecoveredTrack[] = [];
  let timecodeScale: number;
  let headerBytes: Buffer;
  if (header) {
    timecodeScale = header.timecodeScale;
    const tracks = header.tracks.filter((t) =>
      [...kept.keys()].some((id) => (renumber.get(id) ?? id) === t.number),
    );
    headerBytes = Buffer.concat([
      header.ebml,
      Buffer.from(SEGMENT_UNKNOWN_SIZE),
      header.info ?? element(ID.Info, uintElement(ID.TimecodeScale, timecodeScale)),
      element(ID.Tracks, ...tracks.map((t) => t.bytes)),
    ]);
    for (const t of tracks) {
      const id = [...kept.keys()].find((k) => (renumber.get(k) ?? k) === t.number) as number;
      outputTracks.push({
        id: t.number,
        type: t.type === 1 ? "video" : "audio",
        codec: codecName(t.codecId),
        ...(t.channels !== undefined ? { channels: t.channels } : {}),
        ...(t.sampleRate !== undefined ? { sampleRate: t.sampleRate } : {}),
        ...(t.width !== undefined ? { width: t.width } : {}),
        ...(t.height !== undefined ? { height: t.height } : {}),
        frames: framesByTrack.get(id) ?? 0,
        inferred: [],
        guessed: [],
      });
    }
    notes.push(
      source === "donor"
        ? "Used the header of the donor"
        : "The chunk contains the header of the recording",
    );
  } else {
    const inferredScale = [...kept.values()].find((a) => a.timecodeScale)?.timecodeScale;
    timecodeScale = hints.timecodeScale ?? inferredScale ?? DEFAULT_TIMECODE_SCALE;
    const scaleIsGuess = hints.timecodeScale !== undefined || inferredScale === undefined;
    if (hints.timecodeScale === undefined && inferredScale === undefined) {
      warnings.push(
        `TimecodeScale guessed (${timecodeScale} ns): not enough frames to check the Opus durations against the timestamps`,
      );
    }
    const entries: Buffer[] = [];
    for (const [id, analysis] of kept) {
      const inferred: string[] = ["codec"];
      const guessed: string[] = [];
      (scaleIsGuess ? guessed : inferred).push("timecodeScale");
      if (analysis.kind === "opus") {
        const channels = hints.channels ?? analysis.channels ?? 1;
        (hints.channels === undefined ? inferred : guessed).push("channels");
        guessed.push("preSkip", "sampleRate");
        const sampleRate = hints.sampleRate ?? DEFAULT_SAMPLING_FREQUENCY;
        const preSkip = hints.preSkip ?? 0;
        entries.push(
          element(
            ID.TrackEntry,
            uintElement(ID.TrackNumber, id),
            uintElement(ID.TrackUID, id),
            uintElement(ID.TrackType, 2),
            stringElement(ID.CodecID, "A_OPUS"),
            element(ID.CodecPrivate, opusHead(channels, preSkip)),
            ...(preSkip > 0
              ? [uintElement(ID.CodecDelay, Math.round((preSkip * 1e9) / 48000))]
              : []),
            element(
              ID.Audio,
              floatElement(ID.SamplingFrequency, sampleRate),
              uintElement(ID.Channels, channels),
            ),
          ),
        );
        outputTracks.push({
          id,
          type: "audio",
          codec: "opus",
          channels,
          sampleRate,
          frames: framesByTrack.get(id) ?? 0,
          inferred,
          guessed,
        });
      } else {
        inferred.push("width", "height");
        entries.push(
          element(
            ID.TrackEntry,
            uintElement(ID.TrackNumber, id),
            uintElement(ID.TrackUID, id),
            uintElement(ID.TrackType, 1),
            stringElement(ID.CodecID, CODEC_IDS[analysis.kind]),
            element(
              ID.Video,
              uintElement(ID.PixelWidth, analysis.width ?? 0),
              uintElement(ID.PixelHeight, analysis.height ?? 0),
            ),
          ),
        );
        outputTracks.push({
          id,
          type: "video",
          codec: analysis.kind,
          ...(analysis.width !== undefined ? { width: analysis.width } : {}),
          ...(analysis.height !== undefined ? { height: analysis.height } : {}),
          frames: framesByTrack.get(id) ?? 0,
          inferred,
          guessed,
        });
      }
      if (analysis.unchecked) {
        warnings.push(`Track ${id}: the Opus packets could not be checked against the timestamps`);
      }
    }
    headerBytes = Buffer.concat([
      element(
        ID.EBML,
        uintElement(ID.EBMLVersion, 1),
        uintElement(ID.EBMLReadVersion, 1),
        uintElement(ID.EBMLMaxIDLength, 4),
        uintElement(ID.EBMLMaxSizeLength, 8),
        stringElement(ID.DocType, "webm"),
        uintElement(ID.DocTypeVersion, 4),
        uintElement(ID.DocTypeReadVersion, 2),
      ),
      Buffer.from(SEGMENT_UNKNOWN_SIZE),
      element(
        ID.Info,
        uintElement(ID.TimecodeScale, timecodeScale),
        stringElement(ID.MuxingApp, MUXING_APP),
        stringElement(ID.WritingApp, MUXING_APP),
      ),
      element(ID.Tracks, ...entries),
    ]);
    notes.push(
      `Synthesized the header: ${outputTracks.map((t) => `track ${t.id} ${t.codec}`).join(", ")}`,
    );
  }

  // Write the Clusters (unknown sizes), then rebase the timestamps.
  const output = Buffer.concat([
    headerBytes,
    ...outputClusters.flatMap((cluster) => [
      clusterStart(cluster.timecode ?? 0),
      ...cluster.blocks,
    ]),
  ]);
  rewriteTimestamps(output, parse(output).events, {
    unreliableFirstClusterTimecode: outputClusters[0]?.timecode === null,
  });
  // Like the outputs of `fix`: a Duration and Cues, so that players can seek (and known sizes, as
  // the file is complete)
  const data = fixDuration(output);

  const frames = [...framesByTrack.values()].reduce((a, b) => a + b, 0);
  const duration = Math.max(
    0,
    ...[...kept.values()]
      .filter((a) => a.kind === "opus")
      .map(
        (a) =>
          a.blocks.reduce((total, b) => total + (readOpusPacket(b.payload)?.samples ?? 0), 0) /
          48000,
      ),
  );
  let confidence: RecoverReport["confidence"] = warnings.length > 0 ? "medium" : "high";
  if (frames < 3) {
    confidence = "low";
  }
  if (options.debug) {
    console.debug("[webm-tools] recover:", [...notes, ...warnings].join("; "));
  }

  return {
    data,
    report: {
      header: source,
      tracks: outputTracks,
      droppedTracks,
      skippedBytes,
      invalidBytes,
      trailingBytes,
      clusters: outputClusters.length,
      frames,
      droppedFrames,
      duration,
      timecodeScale,
      confidence,
      notes,
      warnings,
    },
  };
};

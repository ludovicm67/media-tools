/**
 * Recover the media of a fragmented MP4 chunk whose init segment (`ftyp` + `moov`) is missing
 * (for example a chunk of a `MediaRecorder` recording whose first chunk was lost).
 */
import { Buffer } from "@ludovicm67/media-tools-utils";
import { readBoxHeader, readUint32, scanBoxes, type ScannedBox } from "./base.js";
import { readOpusPacket } from "./opus.js";

// tfhd flags
const TFHD_BASE_DATA_OFFSET = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x000002;
const TFHD_DEFAULT_DURATION = 0x000008;
const TFHD_DEFAULT_SIZE = 0x000010;
const TFHD_DEFAULT_FLAGS = 0x000020;
const TFHD_DEFAULT_BASE_IS_MOOF = 0x020000;
// trun flags
const TRUN_DATA_OFFSET = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS = 0x000004;
const TRUN_DURATION = 0x000100;
const TRUN_SIZE = 0x000200;
const TRUN_FLAGS = 0x000400;
const TRUN_CTO = 0x000800;
/** sample_is_non_sync_sample, in sample flags. */
const NON_SYNC_SAMPLE = 0x00010000;

const DEFAULT_AAC_SAMPLE_RATE = 48000;
const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/** Values to use in a synthesized `moov`, for what can not be read from the data. */
export interface RecoverHints {
  /** Codec of the audio track. Default: detected from the samples. */
  codec?: "opus" | "aac";
  /**
   * Number of channels. Default: read from the samples (Opus TOC stereo flag; first syntactic
   * element of AAC frames: SCE for mono, CPE for stereo).
   */
  channels?: number;
  /**
   * AAC sampling rate (it can not be read from raw AAC frames). Default: 48000. Ignored for Opus
   * (always 48000).
   */
  sampleRate?: number;
  /** AAC audio object type (2: AAC-LC). Default: 2. */
  audioObjectType?: number;
  /** Pre-skip of the synthesized `dOps` box (Opus), in 48 kHz samples. Default: 0. */
  preSkip?: number;
}

export interface RecoverOptions {
  /** Values to use in a synthesized `moov`. */
  hints?: RecoverHints;
  /**
   * A "header donor": the first chunk (or any data containing the `ftyp` and `moov` boxes) of
   * another recording made with the same browser and settings. Its `ftyp` and `moov` are used
   * instead of synthesized ones; the track IDs of the chunk must match its tracks (a single
   * track is renumbered if needed).
   */
  header?: Uint8Array;
  /** Log what is done using `console.debug`. */
  debug?: boolean;
}

/** A track of the recovered file. */
export interface RecoveredTrack {
  /** track_ID. */
  id: number;
  type: "audio" | "video";
  /** "opus", "aac", or the sample entry type of the header ("avc1", …). */
  codec: string;
  channels?: number;
  sampleRate?: number;
  /** Timescale of the track (units per second of the sample durations). */
  timescale?: number;
  /** Number of recovered samples. */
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
  /** Number of samples of the track in the chunk. */
  frames: number;
}

/** What `recover` did, and how much it had to guess. */
export interface RecoverReport {
  /** Where the init segment comes from: found in the chunk, taken from the donor, or synthesized. */
  header: "data" | "donor" | "synthesized";
  tracks: RecoveredTrack[];
  droppedTracks: DroppedTrack[];
  /** Bytes before the first usable `moof` box (resynchronization). */
  skippedBytes: number;
  /** Bytes after the first usable `moof` box that could not be read (garbage, invalid boxes). */
  invalidBytes: number;
  /** Bytes of the incomplete box at the end of the chunk (complete samples of a truncated `mdat` are kept). */
  trailingBytes: number;
  /** Number of fragments (`moof` + `mdat`) in the output. */
  fragments: number;
  /** Number of recovered samples (complete samples present in the chunk). */
  frames: number;
  /**
   * Number of samples that were dropped: samples cut by the end of the chunk, video samples
   * before the first sync sample, samples of dropped tracks.
   */
  droppedFrames: number;
  /** Duration of the recovered audio, in seconds (from the sample durations of the first audio track). */
  duration: number;
  /** How likely the output is to play correctly. */
  confidence: "high" | "medium" | "low";
  /** What was done (informative). */
  notes: string[];
  /** What may go wrong. */
  warnings: string[];
}

export interface RecoverResult {
  /** The recovered file: `ftyp`, `moov`, then the rebuilt fragments. */
  data: Buffer;
  report: RecoverReport;
}

interface Sample {
  /** Offset of the data in the chunk. */
  offset: number;
  size: number;
  duration: number;
  flags: number | undefined;
  cto: number | undefined;
}

interface Run {
  version: number;
  flags: number;
  firstSampleFlags: number | undefined;
  samples: Sample[];
}

interface Traf {
  trackId: number;
  tfhdFlags: number;
  sampleDescriptionIndex: number | undefined;
  defaultFlags: number | undefined;
  baseMediaDecodeTime: number | undefined;
  runs: Run[];
}

interface Fragment {
  /** Offset of the `moof` box in the chunk. */
  start: number;
  trafs: Traf[];
}

const fourcc = (data: Uint8Array, offset: number): string =>
  String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);

const toBuffer = (bytes: Uint8Array): Buffer =>
  bytes instanceof Buffer
    ? bytes
    : Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);

/** The complete children of `data[start:end]`, or `undefined` if they do not fill it exactly. */
const children = (data: Uint8Array, start: number, end: number): ScannedBox[] | undefined => {
  const { boxes, restStart, error } = scanBoxes(data, start, end);
  return error || restStart !== end ? undefined : boxes;
};

/** A cursor to read the fields of a box, `undefined` past its end. */
const reader = (data: Uint8Array, start: number, end: number) => {
  let pos = start;
  return {
    u8: (): number | undefined => (pos + 1 <= end ? data[pos++] : undefined),
    u24: (): number | undefined => {
      if (pos + 3 > end) return undefined;
      const value = (data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2];
      pos += 3;
      return value;
    },
    u32: (): number | undefined => {
      if (pos + 4 > end) return undefined;
      const value = readUint32(data, pos);
      pos += 4;
      return value;
    },
    u64: (): number | undefined => {
      if (pos + 8 > end) return undefined;
      const value = readUint32(data, pos) * 0x100000000 + readUint32(data, pos + 4);
      pos += 8;
      return value;
    },
  };
};

/** Parse a `traf` box, `undefined` if invalid. */
const parseTraf = (
  data: Uint8Array,
  box: ScannedBox,
):
  | (Omit<Traf, "runs"> & {
      defaultDuration: number | undefined;
      defaultSize: number | undefined;
      baseDataOffset: boolean;
      runs: {
        version: number;
        flags: number;
        dataOffset: number | undefined;
        firstSampleFlags: number | undefined;
        entries: Omit<Sample, "offset">[];
      }[];
    })
  | undefined => {
  const boxes = children(data, box.start + box.headerSize, box.end);
  if (!boxes) {
    return undefined;
  }
  const tfhd = boxes.find((b) => b.type === "tfhd");
  if (!tfhd || tfhd !== boxes[0]) {
    return undefined;
  }
  const r = reader(data, tfhd.start + tfhd.headerSize, tfhd.end);
  r.u8(); // version
  const tfhdFlags = r.u24() as number;
  const trackId = r.u32();
  if (trackId === undefined || trackId === 0) {
    return undefined;
  }
  const baseDataOffset = (tfhdFlags & TFHD_BASE_DATA_OFFSET) !== 0;
  if (baseDataOffset && r.u64() === undefined) return undefined;
  const sampleDescriptionIndex = tfhdFlags & TFHD_SAMPLE_DESCRIPTION_INDEX ? r.u32() : undefined;
  const defaultDuration = tfhdFlags & TFHD_DEFAULT_DURATION ? r.u32() : undefined;
  const defaultSize = tfhdFlags & TFHD_DEFAULT_SIZE ? r.u32() : undefined;
  const defaultFlags = tfhdFlags & TFHD_DEFAULT_FLAGS ? r.u32() : undefined;

  let baseMediaDecodeTime: number | undefined;
  const tfdt = boxes.find((b) => b.type === "tfdt");
  if (tfdt) {
    const t = reader(data, tfdt.start + tfdt.headerSize, tfdt.end);
    const version = t.u8();
    t.u24();
    baseMediaDecodeTime = version === 1 ? t.u64() : t.u32();
  }

  const runs = [];
  for (const trun of boxes.filter((b) => b.type === "trun")) {
    const t = reader(data, trun.start + trun.headerSize, trun.end);
    const version = t.u8() as number;
    const flags = t.u24();
    const count = t.u32();
    if (flags === undefined || count === undefined) {
      return undefined;
    }
    const dataOffset = flags & TRUN_DATA_OFFSET ? t.u32() : undefined;
    const firstSampleFlags = flags & TRUN_FIRST_SAMPLE_FLAGS ? t.u32() : undefined;
    const entrySize =
      4 * [TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_CTO].filter((f) => flags & f).length;
    if (entrySize * count > trun.end - trun.start) {
      return undefined; // Also protects against huge sample counts
    }
    const entries: Omit<Sample, "offset">[] = [];
    for (let i = 0; i < count; i++) {
      const duration = flags & TRUN_DURATION ? t.u32() : defaultDuration;
      const size = flags & TRUN_SIZE ? t.u32() : defaultSize;
      const sampleFlags =
        flags & TRUN_FLAGS
          ? t.u32()
          : i === 0 && firstSampleFlags !== undefined
            ? firstSampleFlags
            : defaultFlags;
      let cto: number | undefined;
      if (flags & TRUN_CTO) {
        const raw = t.u32();
        cto = raw === undefined ? undefined : version === 1 ? raw | 0 : raw;
        if (raw === undefined) return undefined;
      }
      if (duration === undefined || size === undefined) {
        return undefined;
      }
      entries.push({ duration, size, flags: sampleFlags, cto });
    }
    runs.push({
      version,
      flags,
      dataOffset: dataOffset === undefined ? undefined : dataOffset | 0,
      firstSampleFlags,
      entries,
    });
  }
  if (runs.length === 0) {
    return undefined;
  }
  return {
    trackId,
    tfhdFlags,
    sampleDescriptionIndex,
    defaultDuration,
    defaultSize,
    defaultFlags,
    baseDataOffset,
    baseMediaDecodeTime,
    runs,
  };
};

interface ParsedMoof {
  start: number;
  end: number;
  trafs: NonNullable<ReturnType<typeof parseTraf>>[];
}

/** Parse the `moof` box at `pos` (complete, with a `mfhd` and valid `traf`s), if valid. */
const parseMoofAt = (data: Uint8Array, pos: number): ParsedMoof | undefined => {
  let header;
  try {
    header = readBoxHeader(data, pos);
  } catch {
    return undefined;
  }
  if (!header || header.type !== "moof" || pos + header.size > data.length) {
    return undefined;
  }
  const end = pos + header.size;
  const boxes = children(data, pos + header.headerSize, end);
  if (!boxes || boxes[0]?.type !== "mfhd") {
    return undefined;
  }
  const trafs = [];
  for (const box of boxes.filter((b) => b.type === "traf")) {
    const traf = parseTraf(data, box);
    if (!traf) {
      return undefined;
    }
    trafs.push(traf);
  }
  return trafs.length > 0 ? { start: pos, end, trafs } : undefined;
};

/** Find the next valid `moof` box at or after `from`. */
const findMoof = (data: Uint8Array, from: number): ParsedMoof | undefined => {
  for (let i = Math.max(from, 0); i + 16 <= data.length; i++) {
    // "moof" at i + 4 and "mfhd" at i + 12
    if (
      data[i + 4] === 0x6d &&
      data[i + 5] === 0x6f &&
      data[i + 6] === 0x6f &&
      data[i + 7] === 0x66 &&
      fourcc(data, i + 12) === "mfhd"
    ) {
      const moof = parseMoofAt(data, i);
      if (moof) {
        return moof;
      }
    }
  }
  return undefined;
};

interface WalkResult {
  fragments: Fragment[];
  /** Offset of the first valid `moof` box. */
  firstMoof: number;
  invalidBytes: number;
  trailingBytes: number;
  /** Samples cut by the end of the chunk. */
  cutSamples: number;
  warnings: string[];
}

type BoxAt = { type: string; size: number; headerSize: number } | "invalid" | "truncated";

/** Read the box header at `pos`: "truncated" if the box does not fit in the data. */
const boxAt = (data: Uint8Array, pos: number): BoxAt => {
  try {
    const header = readBoxHeader(data, pos);
    if (!header || pos + header.size > data.length) {
      return "truncated";
    }
    return header;
  } catch {
    return "invalid";
  }
};

/** Read the fragments of the chunk, from its first valid `moof`. */
const walk = (data: Uint8Array, from: number): WalkResult => {
  const result: WalkResult = {
    fragments: [],
    firstMoof: -1,
    invalidBytes: 0,
    trailingBytes: 0,
    cutSamples: 0,
    warnings: [],
  };
  const first = findMoof(data, from);
  if (!first) {
    return result;
  }
  result.firstMoof = first.start;
  let pos = first.start;
  while (pos < data.length) {
    const moof = parseMoofAt(data, pos);
    if (moof) {
      // The mdat follows the moof (other boxes may come in between).
      let next = moof.end;
      for (;;) {
        let header = next < data.length ? boxAt(data, next) : "truncated";
        if (header === "truncated" && findMoof(data, next + 1)) {
          header = "invalid"; // A box that "extends" over the next moof: garbage
        }
        if (header === "truncated" && next + 8 <= data.length) {
          // Truncated mdat: its complete samples can still be used.
          let partial;
          try {
            partial = readBoxHeader(data, next);
          } catch {
            partial = null;
          }
          if (partial?.type === "mdat") {
            const mdat = { dataStart: next + partial.headerSize, end: data.length };
            result.fragments.push(resolveSamples(moof, mdat, result));
          } else {
            result.cutSamples += countSamples(moof);
          }
          result.trailingBytes = data.length - next;
          pos = data.length;
          break;
        }
        if (header === "truncated" || header === "invalid" || header.type === "moof") {
          // No mdat for this moof.
          if (header === "truncated") {
            result.cutSamples += countSamples(moof);
            result.trailingBytes = data.length - moof.start;
          } else {
            result.invalidBytes += next - moof.start;
          }
          pos = header === "truncated" ? data.length : next;
          break;
        }
        if (header.type === "mdat") {
          const mdat = { dataStart: next + header.headerSize, end: next + header.size };
          result.fragments.push(resolveSamples(moof, mdat, result));
          pos = next + header.size;
          break;
        }
        next += header.size;
      }
      continue;
    }
    const header = boxAt(data, pos);
    const later = header === "truncated" ? findMoof(data, pos + 1) : undefined;
    if (header === "truncated" && !later) {
      result.trailingBytes = data.length - pos;
      break;
    }
    if (
      header !== "invalid" &&
      header !== "truncated" &&
      header.type !== "mdat" &&
      header.type !== "moof"
    ) {
      pos += header.size; // styp, sidx, free, prft, emsg…
      continue;
    }
    // Garbage, or a mdat without its moof: resynchronize on the next moof.
    const next = later ?? findMoof(data, pos + 1);
    const end = next ? next.start : data.length;
    result.invalidBytes += end - pos;
    pos = end;
  }
  return result;
};

const countSamples = (moof: ParsedMoof): number =>
  moof.trafs.reduce((t, traf) => t + traf.runs.reduce((n, run) => n + run.entries.length, 0), 0);

/** Locate the samples of a fragment in the chunk. */
const resolveSamples = (
  moof: ParsedMoof,
  mdat: { dataStart: number; end: number },
  result: WalkResult,
): Fragment => {
  const trafs: Traf[] = [];
  let previousEnd = moof.start;
  moof.trafs.forEach((traf, index) => {
    let base: number;
    if (traf.baseDataOffset) {
      // Absolute offset in a file we do not have: assume the data starts the mdat (or follows).
      base = index === 0 ? mdat.dataStart : previousEnd;
      result.warnings.push(
        `Track ${traf.trackId}: absolute base data offset, assuming that the samples start the mdat`,
      );
    } else {
      base = traf.tfhdFlags & TFHD_DEFAULT_BASE_IS_MOOF || index === 0 ? moof.start : previousEnd;
    }
    let cursor = base;
    const runs: Run[] = [];
    traf.runs.forEach((run, runIndex) => {
      if (run.dataOffset !== undefined && !(traf.baseDataOffset && runIndex === 0)) {
        cursor = base + run.dataOffset;
      }
      const samples: Sample[] = [];
      for (const entry of run.entries) {
        const offset = cursor;
        cursor += entry.size;
        if (offset < mdat.dataStart || offset + entry.size > mdat.end) {
          result.cutSamples++;
          continue;
        }
        samples.push({ ...entry, offset });
      }
      runs.push({
        version: run.version,
        flags: run.flags,
        firstSampleFlags: run.firstSampleFlags,
        samples,
      });
    });
    previousEnd = cursor;
    trafs.push({
      trackId: traf.trackId,
      tfhdFlags: traf.tfhdFlags,
      sampleDescriptionIndex: traf.sampleDescriptionIndex,
      defaultFlags: traf.defaultFlags,
      baseMediaDecodeTime: traf.baseMediaDecodeTime,
      runs,
    });
  });
  return { start: moof.start, trafs };
};

// ---------------------------------------------------------------------------
// Init segments (in the chunk or in the donor)
// ---------------------------------------------------------------------------

interface HeaderTrack {
  id: number;
  handler: string;
  timescale: number;
  /** Type of the first sample entry ("Opus", "mp4a", "avc1"…). */
  entry: string;
  channels?: number;
  sampleRate?: number;
  /** media_time of the first edit, if any. */
  mediaTime?: number;
}

interface InitSegment {
  /** Offset of the ftyp in the data it was found in. */
  start: number;
  ftyp: Buffer;
  moov: Buffer;
  /** End of the moov in the data it was found in. */
  end: number;
  tracks: HeaderTrack[];
}

/** Read the tracks of a `moov` box. */
const describeMoov = (moov: Uint8Array): HeaderTrack[] => {
  const tracks: HeaderTrack[] = [];
  const find = (start: number, end: number, path: string[]): ScannedBox | undefined => {
    let box: ScannedBox | undefined;
    for (const type of path) {
      box = children(moov, start, end)?.find((b) => b.type === type);
      if (!box) return undefined;
      start = box.start + box.headerSize;
      end = box.end;
    }
    return box;
  };
  for (const trak of children(moov, 8, moov.length)?.filter((b) => b.type === "trak") ?? []) {
    const inner = [trak.start + trak.headerSize, trak.end] as const;
    const tkhd = find(...inner, ["tkhd"]);
    const mdhd = find(...inner, ["mdia", "mdhd"]);
    const hdlr = find(...inner, ["mdia", "hdlr"]);
    const stsd = find(...inner, ["mdia", "minf", "stbl", "stsd"]);
    if (!tkhd || !mdhd || !hdlr || !stsd) {
      continue;
    }
    const tkhdVersion = moov[tkhd.start + 8];
    const id = readUint32(moov, tkhd.start + (tkhdVersion === 1 ? 28 : 20));
    const mdhdVersion = moov[mdhd.start + 8];
    const timescale = readUint32(moov, mdhd.start + (mdhdVersion === 1 ? 28 : 20));
    const handler = fourcc(moov, hdlr.start + 16);
    const entryStart = stsd.start + 16;
    const entry = entryStart + 8 <= stsd.end ? fourcc(moov, entryStart + 4) : "";
    const track: HeaderTrack = { id, handler, timescale, entry };
    if (handler === "soun" && entryStart + 36 <= stsd.end) {
      track.channels = (moov[entryStart + 24] << 8) | moov[entryStart + 25];
      track.sampleRate = readUint32(moov, entryStart + 32) / 65536;
    }
    const elst = find(...inner, ["edts", "elst"]);
    if (elst && elst.end - elst.start >= 28) {
      const version = moov[elst.start + 8];
      if (readUint32(moov, elst.start + 12) > 0) {
        const raw =
          version === 1
            ? readUint32(moov, elst.start + 24) * 0x100000000 + readUint32(moov, elst.start + 28)
            : readUint32(moov, elst.start + 20);
        track.mediaTime = version === 1 ? raw : raw | 0;
      }
    }
    tracks.push(track);
  }
  return tracks;
};

/** Find the `ftyp` and `moov` boxes in the data. */
const findInitSegment = (data: Uint8Array): InitSegment | undefined => {
  for (let i = 0; i + 8 <= data.length; i++) {
    if (fourcc(data, i + 4) !== "ftyp") {
      continue;
    }
    const { boxes } = scanBoxes(data, i);
    const ftyp = boxes[0];
    const moov = boxes.find((b) => b.type === "moov");
    if (ftyp?.type !== "ftyp" || !moov) {
      continue;
    }
    const moovBytes = toBuffer(data.subarray(moov.start, moov.end));
    return {
      start: ftyp.start,
      ftyp: toBuffer(data.subarray(ftyp.start, ftyp.end)),
      moov: moovBytes,
      end: moov.end,
      tracks: describeMoov(moovBytes),
    };
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// Codec detection
// ---------------------------------------------------------------------------

interface TrackAnalysis {
  id: number;
  samples: Sample[];
  kind: "opus" | "aac" | "unknown";
  channels?: number;
  /** Opus: timescale deduced from the sample durations (48000 * duration / packet duration). */
  timescale?: number;
  /** AAC: the most frequent sample duration (1024 samples, in the unknown timescale). */
  frameDuration?: number;
  reason?: string;
}

const mostFrequent = (values: number[]): number | undefined => {
  const counts = new Map<number, number>();
  values.forEach((v) => counts.set(v, (counts.get(v) ?? 0) + 1));
  let best: number | undefined;
  for (const [value, count] of counts) {
    if (best === undefined || count > (counts.get(best) ?? 0)) best = value;
  }
  return best;
};

const analyzeTrack = (
  data: Uint8Array,
  id: number,
  samples: Sample[],
  hints: RecoverHints,
  /** Samples whose duration is reliable (muxers estimate the duration of the last sample of a run). */
  timed: Set<Sample>,
): TrackAnalysis => {
  const analysis: TrackAnalysis = { id, samples, kind: "unknown" };
  if (samples.length === 0) {
    return { ...analysis, reason: "no complete sample" };
  }
  const bytes = samples.map((s) => data.subarray(s.offset, s.offset + s.size));

  // Opus: valid packets, durations proportional to the packet durations (timescale 48000 * r).
  if (hints.codec !== "aac") {
    const infos = bytes.map((b) => readOpusPacket(b));
    if (infos.every((info) => info !== undefined)) {
      const ratios = samples
        .map((s, i) => s.duration / (infos[i]?.samples ?? 1))
        .filter((_, i) => timed.has(samples[i]));
      // Without reliable durations, assume the usual timescale of Opus tracks (48000).
      const ratio = mostFrequent(ratios) ?? 1;
      const matching = ratios.filter((r) => Math.abs(r / ratio - 1) < 0.01).length;
      if (hints.codec === "opus" || (matching >= ratios.length * 0.75 && ratio > 0)) {
        return {
          ...analysis,
          kind: "opus",
          channels: infos.some((info) => info?.stereo) ? 2 : 1,
          timescale: Math.round(48000 * ratio),
        };
      }
    }
  }
  // AAC: raw_data_block starting with a SCE (mono) or CPE (stereo), constant durations.
  const elements = bytes.map((b) => (b.length > 0 ? b[0] >> 5 : -1));
  const sce = elements.filter((e) => e === 0).length;
  const cpe = elements.filter((e) => e === 1).length;
  const duration = mostFrequent(samples.map((s) => s.duration)) ?? 0;
  const constant = samples.filter((s) => s.duration === duration).length;
  if (
    hints.codec === "aac" ||
    (sce + cpe >= samples.length * 0.9 && constant >= samples.length * 0.75 && duration > 0)
  ) {
    return { ...analysis, kind: "aac", channels: cpe > sce ? 2 : 1, frameDuration: duration };
  }
  return { ...analysis, reason: "unknown codec (not Opus nor AAC)" };
};

// ---------------------------------------------------------------------------
// Box writing
// ---------------------------------------------------------------------------

const box = (type: string, ...content: Uint8Array[]): Buffer => {
  const data = Buffer.concat(content);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + data.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, data]);
};

const fullBox = (type: string, version: number, flags: number, ...content: Uint8Array[]): Buffer =>
  box(
    type,
    Buffer.from([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]),
    ...content,
  );

const u16 = (value: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(value & 0xffff, 0);
  return b;
};
const u32 = (value: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value >>> 0, 0);
  return b;
};
const u64 = (value: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(value))), 0);
  return b;
};
const zeros = (length: number): Buffer => Buffer.alloc(length);
const MATRIX = Buffer.concat([
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x40000000),
]);

/** AudioSampleEntry fields (ISO/IEC 14496-12, section 12.2.3). */
const audioSampleEntry = (type: string, channels: number, sampleRate: number, ...extra: Buffer[]) =>
  box(
    type,
    zeros(6),
    u16(1), // data_reference_index
    zeros(8),
    u16(channels),
    u16(16), // samplesize
    zeros(4),
    u32(sampleRate <= 0xffff ? sampleRate * 65536 : 0),
    ...extra,
  );

/** AudioSpecificConfig (ISO/IEC 14496-3, section 1.6.2.1). */
const audioSpecificConfig = (objectType: number, sampleRate: number, channels: number): Buffer => {
  const index = AAC_SAMPLE_RATES.indexOf(sampleRate);
  const bits: [number, number][] = [
    [objectType, 5],
    [index === -1 ? 15 : index, 4],
    ...(index === -1 ? ([[sampleRate, 24]] as [number, number][]) : []),
    [channels, 4],
    [0, 3], // frameLengthFlag, dependsOnCoreCoder, extensionFlag
  ];
  const total = bits.reduce((sum, [, count]) => sum + count, 0);
  const out = Buffer.alloc(Math.ceil(total / 8));
  let position = 0;
  for (const [value, count] of bits) {
    for (let i = count - 1; i >= 0; i--) {
      if ((value >> i) & 1) out[position >> 3] |= 0x80 >> (position & 7);
      position++;
    }
  }
  return out;
};

const descriptor = (tag: number, ...content: Buffer[]): Buffer => {
  const data = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag, data.length]), data]);
};

const esds = (asc: Buffer, averageBitrate: number): Buffer =>
  fullBox(
    "esds",
    0,
    0,
    descriptor(
      0x03, // ES_Descriptor
      u16(0), // ES_ID
      Buffer.from([0]), // flags
      descriptor(
        0x04, // DecoderConfigDescriptor
        Buffer.from([0x40, 0x15]), // MPEG-4 Audio, AudioStream
        Buffer.from([0, 0, 0]), // bufferSizeDB
        u32(averageBitrate), // maxBitrate
        u32(averageBitrate), // avgBitrate
        descriptor(0x05, asc), // DecoderSpecificInfo
      ),
      descriptor(0x06, Buffer.from([0x02])), // SLConfigDescriptor
    ),
  );

const dOps = (channels: number, preSkip: number): Buffer => {
  const data = Buffer.alloc(11);
  data[0] = 0; // version
  data[1] = channels;
  data.writeUInt16BE(preSkip, 2);
  data.writeUInt32BE(48000, 4);
  data.writeInt16BE(0, 8); // output gain
  data[10] = 0; // channel mapping family
  return box("dOps", data);
};

interface SynthesizedTrack {
  id: number;
  timescale: number;
  sampleEntry: Buffer;
}

const synthesizeInitSegment = (tracks: SynthesizedTrack[]): Buffer => {
  const ftyp = box(
    "ftyp",
    Buffer.from("isom", "latin1"),
    u32(0x200),
    Buffer.from("isomiso6iso2mp41", "latin1"),
  );
  const nextTrackId = Math.max(...tracks.map((t) => t.id)) + 1;
  const mvhd = fullBox(
    "mvhd",
    0,
    0,
    u32(0),
    u32(0),
    u32(1000),
    u32(0),
    u32(0x00010000),
    u16(0x0100),
    zeros(10),
    MATRIX,
    zeros(24),
    u32(nextTrackId),
  );
  const traks = tracks.map((t) =>
    box(
      "trak",
      fullBox(
        "tkhd",
        0,
        3,
        u32(0),
        u32(0),
        u32(t.id),
        u32(0),
        u32(0),
        zeros(8),
        u16(0),
        u16(0),
        u16(0x0100),
        u16(0),
        MATRIX,
        u32(0),
        u32(0),
      ),
      box(
        "mdia",
        fullBox("mdhd", 0, 0, u32(0), u32(0), u32(t.timescale), u32(0), u16(0x55c4), u16(0)),
        fullBox(
          "hdlr",
          0,
          0,
          u32(0),
          Buffer.from("soun", "latin1"),
          zeros(12),
          Buffer.from("SoundHandler\0", "latin1"),
        ),
        box(
          "minf",
          fullBox("smhd", 0, 0, u16(0), u16(0)),
          box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))),
          box(
            "stbl",
            fullBox("stsd", 0, 0, u32(1), t.sampleEntry),
            fullBox("stts", 0, 0, u32(0)),
            fullBox("stsc", 0, 0, u32(0)),
            fullBox("stsz", 0, 0, u32(0), u32(0)),
            fullBox("stco", 0, 0, u32(0)),
          ),
        ),
      ),
    ),
  );
  const mvex = box(
    "mvex",
    ...tracks.map((t) => fullBox("trex", 0, 0, u32(t.id), u32(1), u32(0), u32(0), u32(0))),
  );
  return Buffer.concat([ftyp, box("moov", mvhd, ...traks, mvex)]);
};

/** Rebuild a fragment (`moof` + `mdat`) with the given samples of each traf. */
const buildFragment = (
  data: Uint8Array,
  sequence: number,
  trafs: { traf: Traf; trackId: number; decodeTime: number; runs: Run[] }[],
): Buffer => {
  const parts: {
    tfhd: Buffer;
    tfdt: Buffer;
    runs: { header: Buffer; entries: Buffer; bytes: number }[];
  }[] = [];
  for (const { traf, trackId, decodeTime, runs } of trafs) {
    const tfhdFlags =
      TFHD_DEFAULT_BASE_IS_MOOF |
      (traf.sampleDescriptionIndex !== undefined ? TFHD_SAMPLE_DESCRIPTION_INDEX : 0) |
      (traf.defaultFlags !== undefined ? TFHD_DEFAULT_FLAGS : 0);
    const tfhd = fullBox(
      "tfhd",
      0,
      tfhdFlags,
      u32(trackId),
      ...(traf.sampleDescriptionIndex !== undefined ? [u32(traf.sampleDescriptionIndex)] : []),
      ...(traf.defaultFlags !== undefined ? [u32(traf.defaultFlags)] : []),
    );
    const tfdt = fullBox("tfdt", 1, 0, u64(decodeTime));
    parts.push({
      tfhd,
      tfdt,
      runs: runs
        .filter((run) => run.samples.length > 0)
        .map((run) => {
          const keepFirstFlags = run.firstSampleFlags !== undefined && !(run.flags & TRUN_FLAGS);
          const flags =
            TRUN_DATA_OFFSET |
            TRUN_DURATION |
            TRUN_SIZE |
            (run.flags & (TRUN_FLAGS | TRUN_CTO)) |
            (keepFirstFlags ? TRUN_FIRST_SAMPLE_FLAGS : 0);
          const entries = Buffer.concat(
            run.samples.flatMap((s) => [
              u32(s.duration),
              u32(s.size),
              ...(flags & TRUN_FLAGS ? [u32(s.flags ?? 0)] : []),
              ...(flags & TRUN_CTO ? [u32(s.cto ?? 0)] : []),
            ]),
          );
          const header = Buffer.concat([
            Buffer.from([run.version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]),
            u32(run.samples.length),
            u32(0), // data_offset, set below
            ...(keepFirstFlags ? [u32(run.samples[0].flags ?? 0)] : []),
          ]);
          return { header, entries, bytes: run.samples.reduce((t, s) => t + s.size, 0) };
        }),
    });
  }
  const moofSize =
    8 +
    16 + // mfhd
    parts.reduce(
      (total, p) =>
        total +
        8 +
        p.tfhd.length +
        p.tfdt.length +
        p.runs.reduce((t, r) => t + 8 + r.header.length + r.entries.length, 0),
      0,
    );
  let dataOffset = moofSize + 8;
  const trafBoxes = parts.map((p) =>
    box(
      "traf",
      p.tfhd,
      p.tfdt,
      ...p.runs.map((r) => {
        r.header.writeUInt32BE(dataOffset, 8);
        dataOffset += r.bytes;
        return box("trun", r.header, r.entries);
      }),
    ),
  );
  const moof = box("moof", fullBox("mfhd", 0, 0, u32(sequence)), ...trafBoxes);
  const mdat = box(
    "mdat",
    ...trafs.flatMap(({ runs }) =>
      runs.flatMap((run) => run.samples.map((s) => data.subarray(s.offset, s.offset + s.size))),
    ),
  );
  return Buffer.concat([moof, mdat]);
};

const validateHints = (hints: RecoverHints): void => {
  const check = (name: keyof RecoverHints, min: number, max: number) => {
    const value = hints[name];
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    ) {
      throw new RangeError(
        `Invalid hint ${name}: ${value} (expected an integer in [${min}, ${max}])`,
      );
    }
  };
  check("channels", 1, 8);
  check("sampleRate", 1, 0xffffff);
  check("audioObjectType", 1, 31);
  check("preSkip", 0, 0xffff);
  if (hints.codec !== undefined && hints.codec !== "opus" && hints.codec !== "aac") {
    throw new RangeError(`Invalid hint codec: ${hints.codec} (expected "opus" or "aac")`);
  }
};

const SAMPLE_ENTRY_CODECS: Record<string, TrackAnalysis["kind"]> = { Opus: "opus", mp4a: "aac" };

/**
 * Recover the media of a fragmented MP4 chunk without the first chunk of the recording (which
 * holds the `ftyp` and `moov` boxes), so that what can be saved plays on its own.
 *
 * - The chunk is resynchronized on the first valid `moof` box (complete, with a `mfhd` and
 *   valid `traf` boxes) followed by its `mdat`; invalid data in the middle is skipped up to the
 *   next valid `moof`. Complete samples of a truncated `mdat` at the end are kept.
 * - Each track is identified from its samples: Opus (valid packets whose durations match the
 *   sample durations; channel count from the TOC stereo flag) or AAC (raw data blocks starting
 *   with a SCE or CPE element: mono or stereo). The AAC sampling rate can not be read from the
 *   samples: it comes from the hints, or defaults to 48000. Other tracks are dropped.
 * - The init segment is, in order of preference: the one found in the chunk, the one of the
 *   `header` donor (track IDs must match, a single track is renumbered), or a synthesized one
 *   (`ftyp`, `moov` with `mvhd`, one `trak` per track with an `Opus`/`dOps` or `mp4a`/`esds`
 *   sample entry and empty sample tables, `mvex`/`trex`).
 * - The fragments are rebuilt (`moof` with `mfhd`, `tfhd`, `tfdt`, `trun`; `mdat` with the kept
 *   samples), with decode times rebased so that the output starts at 0 (or at the media time of
 *   the edit list of the header).
 *
 * @param chunk The chunk to recover.
 * @param options Options.
 * @returns The recovered file and a report of what was inferred, guessed and dropped.
 * @throws {Error} If nothing can be recovered (no valid fragment, no track that can be
 *   identified), or if the donor has no init segment or its tracks do not match the chunk.
 */
export const recover = (chunk: Uint8Array, options: RecoverOptions = {}): RecoverResult => {
  const hints = options.hints ?? {};
  validateHints(hints);
  const notes: string[] = [];
  const warnings: string[] = [];
  const data = toBuffer(chunk);

  const ownInit = findInitSegment(data);
  let init = ownInit;
  let source: RecoverReport["header"] = ownInit ? "data" : "synthesized";
  if (!init && options.header) {
    init = findInitSegment(options.header);
    if (!init) {
      throw new Error("The header donor does not contain the ftyp and moov boxes of a MP4 file");
    }
    source = "donor";
  }

  const walked = walk(data, ownInit ? ownInit.end : 0);
  const { fragments, invalidBytes, trailingBytes } = walked;
  warnings.push(...new Set(walked.warnings));
  let droppedFrames = walked.cutSamples;
  if (fragments.length === 0) {
    throw new Error("Nothing to recover: no valid moof box followed by its mdat in the chunk");
  }
  const skippedBytes = ownInit ? ownInit.start + walked.firstMoof - ownInit.end : walked.firstMoof;
  if (skippedBytes > 0) {
    notes.push(`Skipped ${skippedBytes} bytes before the first usable moof box`);
  }
  if (invalidBytes > 0) {
    warnings.push(`Ignored ${invalidBytes} bytes that could not be read`);
  }
  if (walked.cutSamples > 0) {
    notes.push(`Dropped ${walked.cutSamples} sample(s) cut by the end of the chunk`);
  }
  if (trailingBytes > 0) {
    notes.push(`The chunk ends with an incomplete box (${trailingBytes} bytes)`);
  }

  // Identify the tracks.
  const trackIds = [...new Set(fragments.flatMap((f) => f.trafs.map((t) => t.trackId)))].sort(
    (a, b) => a - b,
  );
  const samplesOf = (id: number) =>
    fragments.flatMap((f) =>
      f.trafs.filter((t) => t.trackId === id).flatMap((t) => t.runs.flatMap((r) => r.samples)),
    );
  const droppedTracks: DroppedTrack[] = [];
  const kept = new Map<number, TrackAnalysis>();
  const timed = new Set(
    fragments.flatMap((f) => f.trafs.flatMap((t) => t.runs.flatMap((r) => r.samples.slice(0, -1)))),
  );
  for (const id of trackIds) {
    const analysis = analyzeTrack(data, id, samplesOf(id), hints, timed);
    const headerTrack = init?.tracks.find((t) => t.id === id);
    if (
      analysis.samples.length > 0 &&
      (headerTrack || analysis.kind !== "unknown" || init?.tracks.length === 1)
    ) {
      kept.set(id, analysis);
    } else {
      droppedTracks.push({
        id,
        frames: analysis.samples.length,
        reason: analysis.reason ?? "unknown codec",
      });
      droppedFrames += analysis.samples.length;
    }
  }

  // Match the tracks with the init segment (donor or found in the chunk).
  const renumber = new Map<number, number>();
  if (init) {
    const unmatched = [...kept.keys()].filter((id) => !init.tracks.some((t) => t.id === id));
    const free = init.tracks.filter((t) => !kept.has(t.id));
    for (const id of unmatched) {
      const analysis = kept.get(id) as TrackAnalysis;
      const candidates = free.filter(
        (t) => analysis.kind === "unknown" || SAMPLE_ENTRY_CODECS[t.entry] === analysis.kind,
      );
      if (candidates.length !== 1 || unmatched.length > 1) {
        throw new Error(
          `Track ${id} of the chunk (${analysis.kind}) does not match the tracks of the header (${init.tracks
            .map((t) => `${t.id}: ${t.entry}`)
            .join(", ")})`,
        );
      }
      renumber.set(id, candidates[0].id);
      notes.push(`Renumbered track ${id} to the header's track ${candidates[0].id}`);
    }
    for (const [id, analysis] of kept) {
      const headerTrack = init.tracks.find((t) => t.id === (renumber.get(id) ?? id));
      const headerKind = SAMPLE_ENTRY_CODECS[headerTrack?.entry ?? ""] ?? "unknown";
      if (analysis.kind !== "unknown" && headerKind !== analysis.kind) {
        throw new Error(
          `Track ${id} of the chunk looks like ${analysis.kind}, but it is ${headerTrack?.entry} in the header`,
        );
      }
      if (headerTrack?.channels === 1 && analysis.channels === 2) {
        warnings.push(`Track ${id}: the header is mono, but the chunk has stereo samples`);
      }
    }
  }

  // Video tracks (from the header): drop the samples before the first sync sample.
  for (const [id] of kept) {
    const headerTrack = init?.tracks.find((t) => t.id === (renumber.get(id) ?? id));
    if (headerTrack?.handler !== "vide") {
      continue;
    }
    let synced = false;
    let dropped = 0;
    for (const fragment of fragments) {
      for (const traf of fragment.trafs.filter((t) => t.trackId === id)) {
        for (const run of traf.runs) {
          run.samples = run.samples.filter((s) => {
            synced ||= s.flags === undefined || (s.flags & NON_SYNC_SAMPLE) === 0;
            dropped += synced ? 0 : 1;
            return synced;
          });
        }
      }
    }
    if (dropped > 0) {
      droppedFrames += dropped;
      notes.push(`Track ${id}: dropped ${dropped} sample(s) before the first sync sample`);
    }
  }

  // Init segment.
  const outputTracks: RecoveredTrack[] = [];
  let initBytes: Buffer;
  const startTime = new Map<number, number>();
  if (init) {
    initBytes = Buffer.concat([init.ftyp, init.moov]);
    for (const [id, analysis] of kept) {
      const t = init.tracks.find((h) => h.id === (renumber.get(id) ?? id)) as HeaderTrack;
      startTime.set(id, t.mediaTime !== undefined && t.mediaTime > 0 ? t.mediaTime : 0);
      outputTracks.push({
        id: t.id,
        type: t.handler === "vide" ? "video" : "audio",
        codec: SAMPLE_ENTRY_CODECS[t.entry] ?? t.entry,
        ...(t.channels !== undefined ? { channels: t.channels } : {}),
        ...(t.sampleRate !== undefined ? { sampleRate: t.sampleRate } : {}),
        timescale: t.timescale,
        frames: analysis.samples.length,
        inferred: [],
        guessed: [],
      });
    }
    notes.push(
      source === "donor"
        ? "Used the init segment of the donor"
        : "The chunk contains the init segment",
    );
  } else {
    const synthesized: SynthesizedTrack[] = [];
    for (const [id, analysis] of kept) {
      const inferred = ["codec"];
      const guessed: string[] = [];
      const channels = hints.channels ?? analysis.channels ?? 1;
      (hints.channels === undefined ? inferred : guessed).push("channels");
      let sampleRate: number;
      let timescale: number;
      let sampleEntry: Buffer;
      if (analysis.kind === "opus") {
        sampleRate = 48000;
        timescale = analysis.timescale ?? 48000;
        inferred.push("sampleRate", "timescale");
        guessed.push("preSkip");
        sampleEntry = audioSampleEntry("Opus", channels, 48000, dOps(channels, hints.preSkip ?? 0));
      } else {
        sampleRate = hints.sampleRate ?? DEFAULT_AAC_SAMPLE_RATE;
        guessed.push("sampleRate", "audioObjectType");
        // AAC-LC frames are 1024 samples long: the timescale is a multiple of the sample rate.
        const frameDuration = analysis.frameDuration ?? 1024;
        timescale = Math.round((sampleRate * frameDuration) / 1024);
        (analysis.frameDuration !== undefined ? inferred : guessed).push("timescale");
        if (hints.sampleRate === undefined) {
          warnings.push(
            `Track ${id}: the AAC sampling rate can not be read from the samples, ${sampleRate} Hz was assumed (set hints.sampleRate if the pitch is wrong)`,
          );
        }
        const bytes = analysis.samples.reduce((t, s) => t + s.size, 0);
        const seconds = analysis.samples.reduce((t, s) => t + s.duration, 0) / timescale;
        sampleEntry = audioSampleEntry(
          "mp4a",
          channels,
          sampleRate,
          esds(
            audioSpecificConfig(hints.audioObjectType ?? 2, sampleRate, channels),
            seconds > 0 ? Math.round((bytes * 8) / seconds) : 0,
          ),
        );
      }
      if (hints.codec !== undefined) {
        inferred.splice(inferred.indexOf("codec"), 1);
        guessed.push("codec");
      }
      startTime.set(id, 0);
      synthesized.push({ id, timescale, sampleEntry });
      outputTracks.push({
        id,
        type: "audio",
        codec: analysis.kind,
        channels,
        sampleRate,
        timescale,
        frames: analysis.samples.length,
        inferred,
        guessed,
      });
    }
    if (synthesized.length === 0) {
      throw new Error(
        `Nothing to recover: no track could be identified (${droppedTracks.map((t) => `track ${t.id}: ${t.reason}`).join("; ")})`,
      );
    }
    initBytes = synthesizeInitSegment(synthesized);
    notes.push(
      `Synthesized the init segment: ${outputTracks.map((t) => `track ${t.id} ${t.codec}`).join(", ")}`,
    );
  }
  if (droppedTracks.length > 0) {
    warnings.push(
      `Dropped track(s): ${droppedTracks.map((t) => `${t.id} (${t.reason})`).join(", ")}`,
    );
  }

  // Rebuild the fragments, with rebased decode times.
  const decodeTime = new Map<number, number>();
  const firstDecodeTime = new Map<number, number>();
  const parts: Buffer[] = [initBytes];
  let sequence = 0;
  for (const fragment of fragments) {
    const trafs = [];
    for (const traf of fragment.trafs) {
      if (!kept.has(traf.trackId) || !traf.runs.some((r) => r.samples.length > 0)) {
        continue;
      }
      const id = traf.trackId;
      let time = decodeTime.get(id) ?? startTime.get(id) ?? 0;
      if (traf.baseMediaDecodeTime !== undefined) {
        if (!firstDecodeTime.has(id)) {
          firstDecodeTime.set(id, traf.baseMediaDecodeTime);
        }
        const rebased =
          traf.baseMediaDecodeTime - (firstDecodeTime.get(id) as number) + (startTime.get(id) ?? 0);
        time = Math.max(rebased, decodeTime.get(id) ?? 0);
      }
      const duration = traf.runs.reduce(
        (t, r) => t + r.samples.reduce((d, s) => d + s.duration, 0),
        0,
      );
      decodeTime.set(id, time + duration);
      trafs.push({ traf, trackId: renumber.get(id) ?? id, decodeTime: time, runs: traf.runs });
    }
    if (trafs.length > 0) {
      parts.push(buildFragment(data, ++sequence, trafs));
    }
  }
  if (sequence === 0) {
    throw new Error("Nothing to recover: no complete sample of a known track in the chunk");
  }

  for (const track of outputTracks) {
    const id = [...kept.keys()].find((k) => (renumber.get(k) ?? k) === track.id) as number;
    track.frames = samplesOf(id).length;
  }
  const frames = outputTracks.reduce((t, track) => t + track.frames, 0);
  const firstAudio = outputTracks.find((t) => t.type === "audio");
  const audioSource = [...kept.keys()].find((id) => (renumber.get(id) ?? id) === firstAudio?.id);
  const duration =
    firstAudio?.timescale && audioSource !== undefined
      ? ((decodeTime.get(audioSource) ?? 0) - (startTime.get(audioSource) ?? 0)) /
        firstAudio.timescale
      : 0;
  let confidence: RecoverReport["confidence"] = warnings.length > 0 ? "medium" : "high";
  if (frames < 3) {
    confidence = "low";
  }
  if (options.debug) {
    console.debug("[mp4-tools] recover:", [...notes, ...warnings].join("; "));
  }
  return {
    data: Buffer.concat(parts),
    report: {
      header: source,
      tracks: outputTracks,
      droppedTracks,
      skippedBytes,
      invalidBytes,
      trailingBytes,
      fragments: sequence,
      frames,
      droppedFrames,
      duration,
      confidence,
      notes,
      warnings,
    },
  };
};

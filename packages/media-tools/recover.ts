/**
 * Recover a chunk of a recording without the first chunk (which holds the header), and detect
 * the media type of such a "headerless" chunk.
 */
import * as mp4 from "@ludovicm67/mp4-tools";
import * as ogg from "@ludovicm67/ogg-tools";
import * as webm from "@ludovicm67/webm-tools";
import { Buffer } from "@ludovicm67/media-tools-utils";

/** Same values as `MediaTypes` (not imported from index.ts to avoid an import cycle). */
type MediaType = "mp4" | "ogg" | "webm";

/** Result of `sniffMediaType`. */
export interface SniffResult {
  mediaType: MediaType;
  /** Offset of the first byte that proves the media type (header, page, Cluster, box…). */
  offset: number;
  /**
   * - `high`: a file header, a page with a valid CRC, a Cluster, a `moof` box;
   * - `medium`: consecutive WebM blocks, a truncated Ogg page, a `mdat` box (without its `moof`).
   */
  confidence: "high" | "medium";
  /** What was found (for example `"Ogg page with a valid CRC"`). */
  evidence: string;
}

export interface SniffOptions {
  /** Maximum number of bytes to look at. Default: 1 MiB. */
  limit?: number;
}

const OGG_FIXED_HEADER_SIZE = 27;

const matches = (data: Uint8Array, offset: number, bytes: number[]): boolean =>
  offset + bytes.length <= data.length && bytes.every((byte, i) => data[offset + i] === byte);

const fourcc = (data: Uint8Array, offset: number): string =>
  offset + 4 <= data.length
    ? String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3])
    : "";

const readUint32BE = (data: Uint8Array, offset: number): number =>
  data[offset] * 0x1000000 +
  ((data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]);

/** Read an EBML variable-length integer: its length and value, or `undefined`. */
const readVint = (
  data: Uint8Array,
  offset: number,
): { length: number; value: number } | undefined => {
  const first = data[offset];
  if (first === undefined || first === 0) {
    return undefined;
  }
  const length = Math.clz32(first) - 23;
  if (offset + length > data.length) {
    return undefined;
  }
  let value = first & (0xff >> length);
  for (let i = 1; i < length; i++) {
    value = value * 256 + data[offset + i];
  }
  return { length, value };
};

/** An Ogg page at `offset`: "valid" (complete, CRC ok), "truncated" (plausible header), or `undefined`. */
const oggPageAt = (data: Uint8Array, offset: number): "valid" | "truncated" | undefined => {
  if (!matches(data, offset, [0x4f, 0x67, 0x67, 0x53, 0x00])) {
    return undefined;
  }
  if (offset + OGG_FIXED_HEADER_SIZE > data.length) {
    return "truncated";
  }
  if (data[offset + 5] > 7) {
    return undefined; // Unknown header type flags
  }
  const segments = data[offset + 26];
  let size = OGG_FIXED_HEADER_SIZE + segments;
  if (offset + size > data.length) {
    return "truncated";
  }
  for (let i = 0; i < segments; i++) {
    size += data[offset + OGG_FIXED_HEADER_SIZE + i];
  }
  if (offset + size > data.length) {
    return "truncated";
  }
  const page = Buffer.from(data.subarray(offset, offset + size));
  const stored = page.readUInt32LE(22);
  page.writeUInt32LE(0, 22);
  return ogg.crc32(page) === stored ? "valid" : undefined;
};

/** A complete `moof` box with its `mfhd`, or a `ftyp`/`styp` box, at `offset`. */
const mp4BoxAt = (data: Uint8Array, offset: number): string | undefined => {
  if (offset + 16 > data.length) {
    return undefined;
  }
  const size = readUint32BE(data, offset);
  const type = fourcc(data, offset + 4);
  if (type === "moof") {
    return size >= 24 &&
      fourcc(data, offset + 12) === "mfhd" &&
      readUint32BE(data, offset + 8) === 16
      ? "moof box"
      : undefined;
  }
  if (type === "mdat") {
    // The media data of a fragment whose moof is missing (nothing can be recovered from it)
    return size >= 8 && offset + size === data.length ? "mdat box" : undefined;
  }
  if (type === "ftyp" || type === "styp") {
    const brand = fourcc(data, offset + 8);
    return size >= 16 && size <= 1024 && /^[\x20-\x7e]{4}$/.test(brand) ? `${type} box` : undefined;
  }
  return undefined;
};

/** A WebM header or Cluster at `offset`. */
const webmElementAt = (data: Uint8Array, offset: number): string | undefined => {
  if (matches(data, offset, [0x1a, 0x45, 0xdf, 0xa3])) {
    const size = readVint(data, offset + 4);
    return size && size.value < 256 ? "EBML header" : undefined;
  }
  if (matches(data, offset, [0x1f, 0x43, 0xb6, 0x75])) {
    const size = readVint(data, offset + 4);
    if (!size) {
      return undefined;
    }
    const child = offset + 4 + size.length;
    // A Timecode (possibly after a CRC-32)
    if (
      data[child] === 0xe7 ||
      (data[child] === 0xbf && data[child + 1] === 0x84 && data[child + 6] === 0xe7)
    ) {
      return "Cluster";
    }
  }
  return undefined;
};

/** End of the WebM block (SimpleBlock or BlockGroup) at `offset`, if its structure is valid. */
const webmBlockEnd = (data: Uint8Array, offset: number): number | undefined => {
  const id = data[offset];
  if (id !== 0xa3 && id !== 0xa0) {
    return undefined;
  }
  const size = readVint(data, offset + 1);
  if (!size || size.value < 4) {
    return undefined;
  }
  const bodyStart = offset + 1 + size.length;
  const end = bodyStart + size.value;
  if (end > data.length) {
    return undefined;
  }
  let body = bodyStart;
  if (id === 0xa0) {
    // BlockGroup: starts with a Block
    const blockSize = readVint(data, bodyStart + 1);
    if (
      data[bodyStart] !== 0xa1 ||
      !blockSize ||
      bodyStart + 1 + blockSize.length + blockSize.value > end
    ) {
      return undefined;
    }
    body = bodyStart + 1 + blockSize.length;
  }
  const track = readVint(data, body);
  if (!track || track.length > 2 || track.value === 0) {
    return undefined;
  }
  const flags = data[body + track.length + 2];
  if (flags === undefined || (id === 0xa3 ? flags & 0x70 : flags & 0xf1) !== 0) {
    return undefined;
  }
  return end;
};

/** Three consecutive WebM blocks (or blocks followed by a Cluster) starting at `offset`. */
const webmBlocksAt = (data: Uint8Array, offset: number): boolean => {
  let position = offset;
  for (let count = 0; count < 3; count++) {
    if (count > 0 && (position === data.length || webmElementAt(data, position) === "Cluster")) {
      return true;
    }
    const end = webmBlockEnd(data, position);
    if (end === undefined) {
      return false;
    }
    position = end;
  }
  return true;
};

/**
 * Detect the media type of a chunk that may not start with a header (a chunk of a recording
 * whose first chunk is lost, or arbitrary bytes of a file), by looking for structures near the
 * start of the data:
 *
 * - Ogg: a page (`OggS`, version 0) with a valid CRC;
 * - MP4: a `moof` box with its `mfhd` (or a `ftyp`/`styp` box, or a `mdat` box);
 * - WebM: an EBML header, a Cluster (`1F 43 B6 75`, size, Timecode), or three consecutive
 *   SimpleBlocks/BlockGroups with a valid structure.
 *
 * The first high confidence structure wins; if there is none, the first medium confidence one
 * (a truncated Ogg page, consecutive WebM blocks, a `mdat` box).
 *
 * @param data The data.
 * @param options Options.
 * @returns What was found, or `undefined`.
 */
export const sniffMediaType = (
  data: Uint8Array,
  options: SniffOptions = {},
): SniffResult | undefined => {
  const end = Math.min(data.length, options.limit ?? 1 << 20);
  let fallback: SniffResult | undefined;
  const found = (
    mediaType: MediaType,
    offset: number,
    confidence: SniffResult["confidence"],
    evidence: string,
  ): SniffResult | undefined => {
    if (confidence === "high") {
      return { mediaType, offset, confidence, evidence };
    }
    fallback ??= { mediaType, offset, confidence, evidence };
    return undefined;
  };
  for (let offset = 0; offset < end; offset++) {
    let result: SniffResult | undefined;
    const byte = data[offset];
    if (byte === 0x4f) {
      const page = oggPageAt(data, offset);
      if (page) {
        result = found(
          "ogg",
          offset,
          page === "valid" ? "high" : "medium",
          page === "valid" ? "Ogg page with a valid CRC" : "truncated Ogg page",
        );
      }
    } else if (byte === 0x1a || byte === 0x1f) {
      const element = webmElementAt(data, offset);
      if (element) {
        result = found("webm", offset, "high", element);
      }
    } else if ((byte === 0xa3 || byte === 0xa0) && webmBlocksAt(data, offset)) {
      result = found("webm", offset, "medium", "WebM blocks");
    }
    const box = mp4BoxAt(data, offset);
    if (box) {
      result ??= found("mp4", offset, box === "mdat box" ? "medium" : "high", box);
    }
    if (result) {
      return result;
    }
  }
  return fallback;
};

/** Detect the media type from a header at the very start of the data. */
const detectHeader = (data: Uint8Array): MediaType | undefined => {
  if (matches(data, 0, [0x1a, 0x45, 0xdf, 0xa3])) return "webm";
  if (matches(data, 0, [0x4f, 0x67, 0x67, 0x53])) return "ogg";
  if (fourcc(data, 4) === "ftyp") return "mp4";
  return undefined;
};

/** Values to use in a synthesized header (each format uses the ones it knows). */
export type RecoverHints = mp4.RecoverHints & ogg.RecoverHints & webm.RecoverHints;

export interface RecoverOptions {
  /** The media type. Default: detected from the donor header, or from the chunk (`sniffMediaType`). */
  mediaType?: MediaType;
  /** Values to use in a synthesized header, see the `recover` function of each format. */
  hints?: RecoverHints;
  /**
   * A "header donor": the first chunk of another recording made with the same browser and
   * settings, whose header is used instead of a synthesized one.
   */
  header?: Uint8Array;
  /** Whether to enable debug mode or not. */
  debug?: boolean;
}

export type RecoverReport = mp4.RecoverReport | ogg.RecoverReport | webm.RecoverReport;

export interface RecoverResult {
  /** The recovered file, playable on its own. */
  data: Buffer;
  /** What was inferred, guessed and dropped (see the `recover` function of each format). */
  report: RecoverReport;
  /** The media type of the chunk. */
  mediaType: MediaType;
}

/**
 * Recover a chunk of a recording without its first chunk (which holds the header), so that the
 * part of it that can be saved plays on its own: the chunk is resynchronized on the first usable
 * page/element/box, and the header is taken from the chunk if it has one, from the `header`
 * donor, or synthesized from what the data tells (codec, channels…) and the hints.
 *
 * See `ogg.recover`, `webm.recover` and `mp4.recover` for the details and the limits.
 *
 * @param chunk The chunk.
 * @param options Options.
 * @returns The recovered file, a report, and the media type.
 * @throws {Error} If the media type can not be detected, or if nothing can be recovered.
 */
export const recover = (chunk: Uint8Array, options: RecoverOptions = {}): RecoverResult => {
  const { hints, header, debug } = options;
  const mediaType =
    options.mediaType ??
    detectHeader(chunk) ??
    (header ? detectHeader(header) : undefined) ??
    sniffMediaType(chunk)?.mediaType;
  const formatOptions = { hints, header, debug };
  switch (mediaType) {
    case "mp4":
      return { ...mp4.recover(chunk, formatOptions), mediaType };
    case "ogg":
      return { ...ogg.recover(chunk, formatOptions), mediaType };
    case "webm":
      return { ...webm.recover(chunk, formatOptions), mediaType };
    default:
      throw new Error(
        mediaType
          ? `Unsupported media type: '${mediaType}'`
          : "Unable to detect the media type of the chunk: please set the `mediaType` option",
      );
  }
};

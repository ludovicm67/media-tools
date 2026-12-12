import { Buffer } from "@ludovicm67/media-tools-utils";
import schema from "./ebml-schema.js";
import { WebMDecodeError } from "./errors.js";
import { rewriteTimestamps } from "./timestamps.js";
import {
  readAscii,
  readDate,
  readElementId,
  readFloat,
  readSigned,
  readUnsigned,
  readUtf8,
  readVint,
  toBuffer,
} from "./utils.js";

export interface DecodeOptions {
  /**
   * Rebase all timestamps so that the first block starts at 0, keeping the relative timing
   * of all blocks and clusters. Cluster Timecodes and block timestamps are rewritten in a copy
   * of the input (returned as `buffer`); the input itself is never modified.
   */
  fixTimestamps?: boolean;
  /** Log every decoded event using `console.debug`. */
  debug?: boolean;
}

export interface SchemaInfo {
  type: string | null;
  name: string;
  description?: string;
  level?: number;
  minver?: number;
  multiple?: boolean;
  webm?: boolean;
}

/**
 * Decoded value of a leaf element, depending on its EBML type:
 * - `u` / `i` (integers): `number`, or `bigint` when outside of the safe integer range;
 * - `f` (float): `number`;
 * - `s` / `8` (strings): `string`;
 * - `d` (date): `Date`;
 * - `SimpleBlock` / `Block`: the relative timestamp of the block (`number`), or `null` if the block
 *   header is invalid.
 */
export type TagValue = number | bigint | string | Date | null;

export interface TagObject {
  /** EBML ID, with its length-marker bits (e.g. `0x1f43b675` for a Cluster), as used by `ebmlSchema`. */
  tag: number;
  /** EBML ID as a hex string (e.g. `"1f43b675"`). */
  tagStr: string;
  /** EBML type from the schema (`m`, `u`, `i`, `f`, `s`, `8`, `d`, `b`), or `null` if unknown. */
  type: string | null;
  /** Element name from the schema, or `"unknown"`. */
  name: string;
  /** Offset of the first byte of the element (its ID). */
  start: number;
  /**
   * Offset right after the element. For unknown-size elements, this is set once the end of the
   * element has been found (it is -1 in the `start` event if you look at it while decoding).
   * For truncated elements, this is the declared end, which is beyond the end of the data.
   */
  end: number;
  /** Offset of the first byte of the element's content. */
  dataStart?: number;
  /** Declared size of the content, -1 for unknown-size elements. */
  dataSize?: number;
  /** Whether the element has an unknown size (allowed for master elements only). */
  unknownSize?: boolean;
  /** Whether the data ended before the end of this (master) element. */
  incomplete?: boolean;
  /** Raw content of a leaf element. */
  data?: Buffer;
  /** `SimpleBlock` only: discardable flag. */
  discardable?: boolean;
  /** `SimpleBlock` only: keyframe flag. */
  keyframe?: boolean;
  /** `SimpleBlock` / `Block` only: frame data (including lacing, if any). */
  payload?: Buffer | null;
  /** `SimpleBlock` / `Block` only: track number. */
  track?: number | null;
  /** Decoded value, see `TagValue`. */
  value?: TagValue;
}

/**
 * Decoding event: `start` / `end` for master elements (always balanced, elements still open at the
 * end of the data are closed), `tag` for leaf elements.
 */
export type EBMLEvent = ["start" | "end" | "tag", TagObject];

export interface DecodeResult {
  /** Decoding events, in order. */
  decoded: EBMLEvent[];
  /**
   * Bytes before the first Cluster (EBML header, Segment header, Info, Tracks…).
   * If there is no Cluster, all the bytes before `lastStartBuffer`.
   */
  headerBuffer: Buffer;
  /**
   * Bytes of the trailing element that is not complete (empty if the data ends on an element
   * boundary). If the data ends in a Cluster, this is the incomplete child of that Cluster
   * (or the whole Cluster if its Timecode is not complete).
   */
  lastStartBuffer: Buffer;
  /** The decoded bytes (a copy with rewritten timestamps when `fixTimestamps` is enabled). */
  buffer: Buffer;
  /** Whether the data ended in the middle of an element. */
  truncated: boolean;
}

/** @internal Detailed result of the parser, used by `decode` and `fix`. */
export interface ParseResult {
  events: EBMLEvent[];
  buffer: Buffer;
  truncated: boolean;
  /** Master elements that were still open when the data ended, outermost first. */
  openAtEnd: TagObject[];
  /** Offset of the first Cluster, or -1. */
  firstClusterStart: number;
  /** The last Cluster that was started, and its Timecode element if it was decoded. */
  lastCluster: TagObject | null;
  lastClusterTimecode: TagObject | null;
  /** Start of the trailing incomplete element (see `DecodeResult.lastStartBuffer`). */
  carryStart: number;
  /** End of the header (see `DecodeResult.headerBuffer`). */
  headerEnd: number;
}

const UNKNOWN_SCHEMA_INFO: SchemaInfo = Object.freeze({
  type: null,
  name: "unknown",
  description: "",
  level: -1,
  minver: -1,
  multiple: false,
  webm: false,
});

/**
 * Get the schema information of an element ID.
 *
 * @param id EBML ID (with its length-marker bits).
 * @returns Schema information.
 */
const getSchemaInfo = (id: number): SchemaInfo =>
  (schema.get(id) as SchemaInfo | undefined) ?? UNKNOWN_SCHEMA_INFO;

/**
 * Whether an element can be a child of an unknown-size element of the given level.
 * Unknown elements and global elements (Void, CRC-32) are accepted anywhere.
 *
 * @param parentLevel Level of the unknown-size parent.
 * @param info Schema information of the element.
 * @returns `true` if the element belongs to the parent.
 */
const isValidChild = (parentLevel: number, info: SchemaInfo): boolean => {
  const level = info.level ?? -1;
  return info.type === null || level < 0 || level > parentLevel;
};

/**
 * Decode the value of a leaf element.
 *
 * @param tag Element (mutated).
 * @param data Content of the element.
 */
const readLeaf = (tag: TagObject, data: Buffer): void => {
  tag.data = data;
  switch (tag.type) {
    case "u":
      tag.value = readUnsigned(data);
      break;
    case "i":
      tag.value = readSigned(data);
      break;
    case "f":
      tag.value = readFloat(data);
      break;
    case "s":
      tag.value = readAscii(data);
      break;
    case "8":
      tag.value = readUtf8(data);
      break;
    case "d":
      tag.value = readDate(data);
      break;
    default:
      break;
  }

  if (tag.name === "SimpleBlock" || tag.name === "Block") {
    tag.track = null;
    tag.value = null;
    tag.payload = null;
    let trackNumber = null;
    try {
      trackNumber = readVint(data, 0);
    } catch {
      // invalid track number: keep the null values
    }
    if (trackNumber !== null && trackNumber.length + 3 <= data.length) {
      const flagsOffset = trackNumber.length + 2;
      tag.track = trackNumber.value;
      tag.value = readSigned(data.subarray(trackNumber.length, flagsOffset)) as number;
      tag.payload = data.subarray(flagsOffset + 1) as Buffer;
      if (tag.name === "SimpleBlock") {
        tag.keyframe = Boolean(data[flagsOffset] & 0x80);
        tag.discardable = Boolean(data[flagsOffset] & 0x01);
      }
    }
  }
};

/**
 * Parse EBML data. Never recursive, never allocates based on declared sizes.
 *
 * @internal
 * @param input Bytes to parse.
 * @param debug Log every event.
 * @returns Parse result.
 * @throws {WebMDecodeError} If the data is structurally invalid.
 */
export const parse = (input: Uint8Array, debug = false): ParseResult => {
  const buf = toBuffer(input);
  const length = buf.length;
  const events: EBMLEvent[] = [];

  // Stack of open master elements, with their limit (offset where they must end)
  // and their schema level (used to find the end of unknown-size elements).
  const stack: TagObject[] = [];
  const limits: number[] = [];
  const levels: number[] = [];

  let cursor = 0;
  let truncatedAt = -1;
  let firstClusterStart = -1;
  let lastCluster: TagObject | null = null;
  let lastClusterTimecode: TagObject | null = null;

  const emit = (kind: EBMLEvent[0], tag: TagObject): void => {
    const event: EBMLEvent = [kind, tag];
    events.push(event);
    if (debug) {
      console.debug(event);
    }
  };

  const closeTop = (end: number): void => {
    const tag = stack.pop() as TagObject;
    limits.pop();
    levels.pop();
    if (tag.unknownSize) {
      tag.end = end;
    }
    emit("end", tag);
  };

  for (;;) {
    // Close the elements that end here
    while (stack.length > 0 && limits[limits.length - 1] <= cursor) {
      closeTop(cursor);
    }
    if (cursor >= length) {
      break;
    }

    const idResult = readElementId(buf, cursor);
    if (idResult === null) {
      truncatedAt = cursor;
      break;
    }
    const { id, length: idLength } = idResult;
    const info = getSchemaInfo(id);

    // An unknown-size element ends when an element that can't be one of its children appears
    while (
      stack.length > 0 &&
      stack[stack.length - 1].unknownSize &&
      !isValidChild(levels[levels.length - 1], info)
    ) {
      closeTop(cursor);
    }

    const size = readVint(buf, cursor + idLength);
    if (size === null) {
      truncatedAt = cursor;
      break;
    }

    const dataStart = cursor + idLength + size.length;
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const parentLimit = stack.length > 0 ? limits[limits.length - 1] : Infinity;
    const tag: TagObject = {
      tag: id,
      tagStr: id.toString(16).padStart(idLength * 2, "0"),
      type: info.type,
      name: info.name,
      start: cursor,
      end: -1,
      dataStart,
      dataSize: -1,
    };

    let limit = parentLimit;
    if (size.unknown) {
      if (info.type !== "m") {
        throw new WebMDecodeError(
          `${info.name} element (0x${tag.tagStr}) has an unknown size, which is only allowed for master elements`,
          cursor,
        );
      }
      tag.unknownSize = true;
    } else {
      tag.dataSize = size.value;
      tag.end = dataStart + size.value;
      limit = tag.end;
    }
    if (Math.max(dataStart, tag.end) > parentLimit) {
      throw new WebMDecodeError(
        `${info.name} element (0x${tag.tagStr}, ending at byte ${tag.end}) overflows its parent ${parent?.name} element (ending at byte ${parentLimit})`,
        cursor,
      );
    }

    if (info.type === "m") {
      emit("start", tag);
      stack.push(tag);
      limits.push(limit);
      levels.push(info.level ?? -1);
      if (info.name === "Cluster") {
        lastCluster = tag;
        lastClusterTimecode = null;
        if (firstClusterStart < 0) {
          firstClusterStart = cursor;
        }
      }
      cursor = dataStart;
      continue;
    }

    if (tag.end > length) {
      truncatedAt = cursor;
      break;
    }
    readLeaf(tag, buf.subarray(dataStart, tag.end) as Buffer);
    emit("tag", tag);
    if (tag.name === "Timecode" && parent !== null && parent === lastCluster) {
      lastClusterTimecode = tag;
    }
    cursor = tag.end;
  }

  // Close the elements that are still open
  const openAtEnd = stack.slice();
  const truncated = truncatedAt >= 0 || openAtEnd.some((tag) => !tag.unknownSize);
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (truncated) {
      top.incomplete = true;
    }
    closeTop(length);
  }

  // Find where the trailing incomplete element starts
  let carryStart = truncatedAt >= 0 ? truncatedAt : length;
  for (let i = 0; i < openAtEnd.length; i += 1) {
    const tag = openAtEnd[i];
    if (tag.name === "Segment") {
      continue;
    }
    if (tag.name === "Cluster") {
      if (tag !== lastCluster || lastClusterTimecode === null) {
        carryStart = tag.start;
      } else if (i + 1 < openAtEnd.length) {
        carryStart = openAtEnd[i + 1].start;
      }
      break;
    }
    carryStart = tag.start;
    break;
  }

  return {
    events,
    buffer: buf,
    truncated,
    openAtEnd,
    firstClusterStart,
    lastCluster,
    lastClusterTimecode,
    carryStart,
    headerEnd: firstClusterStart >= 0 ? firstClusterStart : carryStart,
  };
};

/**
 * Decode a WebM file (or a chunk of it).
 *
 * Truncated data (which is expected for chunks) is not an error: everything that is complete is
 * decoded, open elements are closed, and `truncated` is set.
 *
 * @param buffer Bytes to decode.
 * @param options Decode options.
 * @returns Decoded result.
 * @throws {WebMDecodeError} If the data is structurally invalid (invalid element ID or size,
 * element overflowing its parent, unknown size on a non-master element).
 */
export const decode = (buffer: Uint8Array, options: DecodeOptions = {}): DecodeResult => {
  const { fixTimestamps = false, debug = false } = options ?? {};
  const input = toBuffer(buffer);
  // Only copy the input when it is going to be modified
  const working = fixTimestamps ? Buffer.from(input) : input;
  const parsed = parse(working, debug);
  if (fixTimestamps) {
    rewriteTimestamps(working, parsed.events);
  }

  return {
    decoded: parsed.events,
    headerBuffer: working.subarray(0, parsed.headerEnd) as Buffer,
    lastStartBuffer: working.subarray(parsed.carryStart) as Buffer,
    buffer: working,
    truncated: parsed.truncated,
  };
};

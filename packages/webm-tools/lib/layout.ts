import { Buffer } from "@ludovicm67/media-tools-utils";
import type { ParseResult, TagObject } from "./decoder.js";
import { writeUnsigned } from "./utils.js";

/** Element IDs of the elements written by this library. */
export const ID = {
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  Duration: 0x4489,
  Void: 0xec,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
} as const;

/** Largest value of an 8-byte element size (all ones means "unknown"). */
const MAX_SIZE_8 = 2 ** 56 - 2;

/**
 * Bytes of an element ID (IDs keep their length-marker bits).
 *
 * @param id Element ID.
 * @returns Bytes.
 */
export const idBytes = (id: number): Buffer => {
  const length = id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1;
  const bytes = Buffer.alloc(length);
  writeUnsigned(bytes, 0, length, id);
  return bytes;
};

/**
 * Encode an element size as a variable-length integer.
 *
 * @param size Size.
 * @param length Length of the integer (default: the shortest).
 * @returns Bytes.
 * @throws {RangeError} If the size doesn't fit.
 */
export const sizeBytes = (size: number, length?: number): Buffer => {
  let len = length ?? 1;
  if (length === undefined) {
    while (len < 8 && size > 2 ** (7 * len) - 2) {
      len += 1;
    }
  }
  if (!Number.isSafeInteger(size) || size < 0 || size > 2 ** (7 * len) - 2) {
    throw new RangeError(`Size ${size} can't be written on ${len} byte(s)`);
  }
  const bytes = Buffer.alloc(len);
  writeUnsigned(bytes, 0, len, size);
  bytes[0] |= 0x80 >> (len - 1);
  return bytes;
};

/**
 * Build an element.
 *
 * @param id Element ID.
 * @param parts Content of the element.
 * @returns Bytes.
 */
export const element = (id: number, parts: Uint8Array[]): Buffer => {
  const data = Buffer.concat(parts);
  return Buffer.concat([idBytes(id), sizeBytes(data.length), data]);
};

/**
 * Build an unsigned integer element.
 *
 * @param id Element ID.
 * @param value Value.
 * @param length Number of bytes of the value (default: the shortest).
 * @returns Bytes.
 */
export const uintElement = (id: number, value: number, length?: number): Buffer => {
  let len = length ?? 1;
  if (length === undefined) {
    while (len < 8 && value >= 2 ** (8 * len)) {
      len += 1;
    }
  }
  const data = Buffer.alloc(len);
  writeUnsigned(data, 0, len, value);
  return element(id, [data]);
};

/** Size of the Duration element written by this library: ID (2), size (1), float64 (8). */
export const DURATION_ELEMENT_SIZE = 11;

/**
 * Write the Duration element at the given offset, or a Void element of the same size if the
 * duration is not known (a Duration must be greater than 0).
 *
 * @param buf Buffer to modify.
 * @param offset Offset of the element.
 * @param duration Duration in timestamp units.
 */
export const writeDurationElement = (
  buf: Uint8Array,
  offset: number,
  duration: number | null,
): void => {
  const view = new DataView(buf.buffer, buf.byteOffset + offset, DURATION_ELEMENT_SIZE);
  if (duration !== null && Number.isFinite(duration) && duration > 0) {
    view.setUint16(0, ID.Duration);
    view.setUint8(2, 0x88);
    view.setFloat64(3, duration);
  } else {
    buf.fill(0, offset, offset + DURATION_ELEMENT_SIZE);
    view.setUint8(0, ID.Void);
    view.setUint8(1, 0x80 | (DURATION_ELEMENT_SIZE - 2));
  }
};

/**
 * Write the size of an element in place, using its existing size field.
 *
 * @param buf Buffer to modify.
 * @param tag Element (`start` and `dataStart` are offsets in `buf`).
 * @param idLength Length of the element ID.
 * @param size Size to write.
 * @returns Whether the size could be written (it fits in the existing field).
 */
export const writeSizeInPlace = (
  buf: Uint8Array,
  tag: Pick<TagObject, "start" | "dataStart">,
  idLength: number,
  size: number,
): boolean => {
  const sizeStart = tag.start + idLength;
  const length = (tag.dataStart ?? sizeStart) - sizeStart;
  if (length < 1 || length > 8 || size > Math.min(2 ** (7 * length) - 2, MAX_SIZE_8)) {
    return false;
  }
  buf.set(sizeBytes(size, length), sizeStart);
  return true;
};

/** Structure of a WebM file (or chunk): the elements that matter to rebuild its header. */
export interface SegmentLayout {
  /** The EBML header. */
  ebml: TagObject | null;
  /** The (first) Segment. */
  segment: TagObject | null;
  /** The children of the Segment before the first Cluster. */
  headerChildren: TagObject[];
  /** The children of the first Info element. */
  infoChildren: TagObject[];
  /** The children of the Segment from the first Cluster on. */
  bodyChildren: TagObject[];
}

/**
 * Find the main elements of parsed data.
 *
 * @param parsed Parse result.
 * @returns The layout.
 */
export const getSegmentLayout = (parsed: ParseResult): SegmentLayout => {
  const layout: SegmentLayout = {
    ebml: null,
    segment: null,
    headerChildren: [],
    infoChildren: [],
    bodyChildren: [],
  };
  const stack: TagObject[] = [];
  let info: TagObject | null = null;
  let inBody = false;
  for (const [kind, tag] of parsed.events) {
    if (kind === "end") {
      stack.pop();
      continue;
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      if (tag.name === "EBML" && layout.ebml === null) {
        layout.ebml = tag;
      } else if (tag.name === "Segment" && layout.segment === null && layout.ebml !== null) {
        layout.segment = tag;
      }
    } else if (parent === layout.segment) {
      inBody ||= tag.name === "Cluster";
      if (inBody) {
        layout.bodyChildren.push(tag);
      } else {
        layout.headerChildren.push(tag);
        if (tag.name === "Info" && info === null) {
          info = tag;
        }
      }
    } else if (parent === info && info !== null) {
      layout.infoChildren.push(tag);
    }
    if (kind === "start") {
      stack.push(tag);
    }
  }
  return layout;
};

/**
 * Whether an element is complete in the data.
 *
 * @param tag Element.
 * @param length Length of the data.
 * @returns `true` if the element is complete.
 */
export const isComplete = (tag: TagObject, length: number): boolean =>
  !tag.incomplete && tag.end >= 0 && tag.end <= length;

/** Children of Info that are not copied: Duration is written again, CRC-32 would be wrong. */
const DROPPED_INFO_ELEMENTS = new Set(["Duration", "CRC-32", "Void"]);

/**
 * Build an Info element with a Duration element (its last child). Its value is written later, with
 * `writeDurationElement`.
 *
 * @param buffer Data.
 * @param children Children of the original Info element.
 * @returns The Info element, and the offset of its Duration element.
 */
export const buildInfo = (
  buffer: Buffer,
  children: TagObject[],
): { bytes: Buffer; durationOffset: number } => {
  const parts = children
    .filter((tag) => isComplete(tag, buffer.length) && !DROPPED_INFO_ELEMENTS.has(tag.name))
    .map((tag) => buffer.subarray(tag.start, tag.end));
  const placeholder = Buffer.alloc(DURATION_ELEMENT_SIZE);
  writeDurationElement(placeholder, 0, null);
  const bytes = element(ID.Info, [...parts, placeholder]);
  return { bytes, durationOffset: bytes.length - DURATION_ELEMENT_SIZE };
};

/** Segment ID followed by an 8-byte "unknown" size. */
const SEGMENT_UNKNOWN_SIZE_HEADER = [
  0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

/** Segment children that are not copied in the header (their content would be wrong). */
const DROPPED_HEADER_ELEMENTS = new Set(["SeekHead", "Cues", "CRC-32"]);

/** Header of a chunk, rebuilt. */
export interface Header {
  bytes: Buffer;
  /** Offset of the first byte of the Segment content in `bytes`. */
  segmentDataStart: number;
  /** Offset of the Duration element in `bytes`, or `null` if there is none. */
  durationOffset: number | null;
  /** The children of the Segment in the header, with their offset in `bytes`. */
  elements: Array<{ id: number; name: string; offset: number }>;
}

/**
 * Build the header (EBML header, Segment with an unknown size, Info, Tracks…) of a chunk.
 * SeekHead, Cues and CRC-32 elements are not copied, as their content would be wrong.
 *
 * @param parsed Parse result of the chunk.
 * @param withDuration Whether to add a Duration element to the Info element (it is a Void element
 * until its value is written with `writeDurationElement`).
 * @param subject What the data is, for the error message.
 * @returns The header.
 * @throws {Error} If the chunk doesn't contain a complete header.
 */
export const buildHeader = (
  parsed: ParseResult,
  withDuration: boolean,
  subject = "The previous chunk",
): Header => {
  const { buffer } = parsed;
  const { ebml, segment, headerChildren, infoChildren } = getSegmentLayout(parsed);
  const children = headerChildren.filter(
    (tag) => isComplete(tag, buffer.length) && !DROPPED_HEADER_ELEMENTS.has(tag.name),
  );
  if (
    ebml === null ||
    !isComplete(ebml, buffer.length) ||
    segment === null ||
    !children.some((tag) => tag.name === "Tracks")
  ) {
    throw new Error(
      `${subject} doesn't contain a complete WebM header (EBML header, Segment and Tracks)`,
    );
  }

  const parts: Uint8Array[] = [
    buffer.subarray(ebml.start, ebml.end),
    Buffer.from(SEGMENT_UNKNOWN_SIZE_HEADER),
  ];
  const segmentDataStart = parts[0].length + SEGMENT_UNKNOWN_SIZE_HEADER.length;
  const elements: Header["elements"] = [];
  let length = segmentDataStart;
  let durationOffset: number | null = null;
  for (const tag of children) {
    let bytes: Uint8Array = buffer.subarray(tag.start, tag.end);
    if (withDuration && tag.name === "Info" && durationOffset === null) {
      const info = buildInfo(buffer, infoChildren);
      bytes = info.bytes;
      durationOffset = length + info.durationOffset;
    }
    elements.push({ id: tag.tag, name: tag.name, offset: length });
    parts.push(bytes);
    length += bytes.length;
  }
  return { bytes: Buffer.concat(parts), segmentDataStart, durationOffset, elements };
};

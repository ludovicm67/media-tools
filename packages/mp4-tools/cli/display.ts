import { InvalidBoxError, parseFtypBox, readBoxHeader, scanBoxes } from "../index.js";

/** Extended type of the `uuid` box used by `fix()` to carry incomplete trailing bytes (see the README). */
const REST_BOX_USER_TYPE = "8a2fdd127ebe4fee827c138f66071283";

/** Boxes that only contain other boxes. */
const CONTAINER_BOXES = new Set([
  "moov",
  "trak",
  "edts",
  "mdia",
  "minf",
  "dinf",
  "stbl",
  "mvex",
  "moof",
  "traf",
  "mfra",
  "udta",
  "tref",
  "sinf",
  "schi",
]);

/** Value of a field: 64-bit integers that are not safe integers are written as strings. */
export type FieldValue = number | string | string[];

/** A box in the output of `display`. */
export interface DisplayedBox {
  /** Four-character code of the box. */
  type: string;
  /** Offset of the box in the file. */
  offset: number;
  /** Size of the box in bytes, header included. */
  size: number;
  /** Size of the box header in bytes. */
  headerSize: number;
  /** Extended type of a `uuid` box. */
  userType?: string;
  /** Whether the size field was 0 (the box extends to the end of the file). */
  extendsToEnd?: boolean;
  /** Whether this is the `uuid` box written by `fix()` to carry incomplete bytes over to the next chunk. */
  restBox?: boolean;
  /** Key fields of some boxes (`ftyp`, `mvhd`, `tkhd`, `mdhd`, `hdlr`, `mfhd`, `tfhd`, `tfdt`, `trun`). */
  fields?: Record<string, FieldValue>;
  /** Children of a container box. */
  children?: DisplayedBox[];
  /** Malformed or truncated content (the children after it are not listed). */
  error?: string;
}

/** The trailing incomplete box of the file. */
export interface IncompleteBox {
  /** Offset of the incomplete box. */
  offset: number;
  /** Number of bytes available. */
  length: number;
  /** Four-character code, if the header is complete. */
  type?: string;
  /** Declared size, if the header is complete. */
  size?: number;
  /** Size of the header, if it is complete. */
  headerSize?: number;
}

/** The output of `display --json`. */
export interface DisplayedFile {
  /** Size of the file in bytes. */
  size: number;
  /** Complete top-level boxes. */
  boxes: DisplayedBox[];
  /** Trailing incomplete box (it needs the next chunk), or `null`. */
  incomplete: IncompleteBox | null;
  /** Trailing bytes starting with a malformed box header, or `null`. */
  invalid: { offset: number; length: number; error: string } | null;
}

const readUint32 = (data: Uint8Array, offset: number): number =>
  data[offset] * 0x1000000 +
  ((data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]);

const readUint64 = (data: Uint8Array, offset: number): number | string => {
  const value =
    BigInt(readUint32(data, offset)) * 0x100000000n + BigInt(readUint32(data, offset + 4));
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
};

const readFourCC = (data: Uint8Array, offset: number): string =>
  String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);

const readLanguage = (data: Uint8Array, offset: number): string => {
  const packed = (data[offset] << 8) | data[offset + 1];
  return String.fromCharCode(
    ((packed >> 10) & 0x1f) + 0x60,
    ((packed >> 5) & 0x1f) + 0x60,
    (packed & 0x1f) + 0x60,
  );
};

/**
 * Read the key fields of a box.
 *
 * @returns The fields, or `undefined` if the box has no key field or if its content is too short.
 */
const readFields = (
  data: Uint8Array,
  type: string,
  start: number,
  end: number,
): Record<string, FieldValue> | undefined => {
  // Full boxes: 1-byte version, 3-byte flags
  const version = data[start];
  const at = (offset: number, length: number): boolean => start + offset + length <= end;
  const flags = at(0, 4) ? readUint32(data, start) & 0xffffff : 0;
  switch (type) {
    case "mvhd":
    case "mdhd": {
      // v0: creation (4), modification (4), timescale (4), duration (4)
      // v1: creation (8), modification (8), timescale (4), duration (8)
      const v1 = version === 1;
      const timescaleAt = v1 ? 20 : 12;
      const durationLength = v1 ? 8 : 4;
      if (!at(timescaleAt + 4, durationLength + (type === "mdhd" ? 2 : 0))) return undefined;
      const fields: Record<string, FieldValue> = {
        version,
        timescale: readUint32(data, start + timescaleAt),
        duration: v1
          ? readUint64(data, start + timescaleAt + 4)
          : readUint32(data, start + timescaleAt + 4),
      };
      if (type === "mdhd") {
        fields.language = readLanguage(data, start + timescaleAt + 4 + durationLength);
      }
      return fields;
    }
    case "tkhd": {
      // v0: creation (4), modification (4), track_ID (4), reserved (4), duration (4)
      // v1: creation (8), modification (8), track_ID (4), reserved (4), duration (8)
      const v1 = version === 1;
      const trackIdAt = v1 ? 20 : 12;
      if (!at(trackIdAt + 8, v1 ? 8 : 4)) return undefined;
      return {
        version,
        flags,
        trackId: readUint32(data, start + trackIdAt),
        duration: v1
          ? readUint64(data, start + trackIdAt + 8)
          : readUint32(data, start + trackIdAt + 8),
      };
    }
    case "hdlr":
      // pre_defined (4), handler_type (4)
      return at(8, 4) ? { handlerType: readFourCC(data, start + 8) } : undefined;
    case "mfhd":
      return at(4, 4) ? { sequenceNumber: readUint32(data, start + 4) } : undefined;
    case "tfhd":
      return at(4, 4) ? { flags, trackId: readUint32(data, start + 4) } : undefined;
    case "tfdt":
      if (version === 1) {
        return at(4, 8) ? { version, baseMediaDecodeTime: readUint64(data, start + 4) } : undefined;
      }
      return at(4, 4) ? { version, baseMediaDecodeTime: readUint32(data, start + 4) } : undefined;
    case "trun":
      return at(4, 4) ? { flags, sampleCount: readUint32(data, start + 4) } : undefined;
    default:
      return undefined;
  }
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Describe the boxes of `data[start:end]`, recursively. */
const describeBoxes = (
  data: Uint8Array,
  start: number,
  end: number,
): { boxes: DisplayedBox[]; restStart: number; error?: InvalidBoxError } => {
  const { boxes, restStart, error } = scanBoxes(data, start, end);
  return {
    boxes: boxes.map((box) => {
      const described: DisplayedBox = {
        type: box.type,
        offset: box.start,
        size: box.size,
        headerSize: box.headerSize,
      };
      if (box.userType) described.userType = box.userType;
      if (box.extendsToEnd) described.extendsToEnd = true;
      if (box.userType === REST_BOX_USER_TYPE) described.restBox = true;

      const contentStart = box.start + box.headerSize;
      if (box.type === "ftyp") {
        try {
          const { majorBrand, minorVersion, compatibleBrands } = parseFtypBox(
            data,
            box.start,
            box.size,
          );
          described.fields = { majorBrand, minorVersion, compatibleBrands };
        } catch (ftypError) {
          described.error = errorMessage(ftypError);
        }
      } else {
        const fields = readFields(data, box.type, contentStart, box.end);
        if (fields) described.fields = fields;
      }

      // `meta` is a full box (4 bytes of version and flags) in ISO files, but not in QuickTime files.
      let childrenStart = -1;
      if (CONTAINER_BOXES.has(box.type)) {
        childrenStart = contentStart;
      } else if (box.type === "meta" && box.end - contentStart >= 4) {
        childrenStart = readUint32(data, contentStart) === 0 ? contentStart + 4 : contentStart;
      }
      if (childrenStart >= 0) {
        const children = describeBoxes(data, childrenStart, box.end);
        described.children = children.boxes;
        if (children.error) {
          described.error = children.error.message;
        } else if (children.restStart < box.end) {
          described.error = `Truncated child box (at offset ${children.restStart})`;
        }
      }
      return described;
    }),
    restStart,
    error,
  };
};

/**
 * Describe the boxes of a MP4 file.
 *
 * @param data Content of the file.
 * @returns The description of the file.
 * @throws {Error} If no box is found (the file is not a MP4 file).
 */
export const toJSON = (data: Uint8Array): DisplayedFile => {
  const { boxes, restStart, error } = describeBoxes(data, 0, data.length);
  if (boxes.length === 0 && (error || data.length === 0)) {
    throw new Error(`No MP4 box found${error ? `: ${error.message}` : " (empty file)"}`);
  }
  let incomplete: IncompleteBox | null = null;
  let invalid: DisplayedFile["invalid"] = null;
  if (error) {
    invalid = { offset: restStart, length: data.length - restStart, error: error.message };
  } else if (restStart < data.length) {
    incomplete = { offset: restStart, length: data.length - restStart };
    const header = readBoxHeader(data, restStart);
    if (header) {
      incomplete.type = header.type;
      incomplete.size = header.size;
      incomplete.headerSize = header.headerSize;
    }
  }
  return { size: data.length, boxes, incomplete, invalid };
};

const formatField = (key: string, value: FieldValue): string => {
  if (Array.isArray(value)) return value.join(",");
  if (key === "flags" && typeof value === "number")
    return `0x${value.toString(16).padStart(6, "0")}`;
  return String(value);
};

const formatFields = (fields: Record<string, FieldValue>): string =>
  Object.entries(fields)
    .map(([key, value]) => `${key}=${formatField(key, value)}`)
    .join(" ");

const printBoxes = (boxes: DisplayedBox[], depth: number): void => {
  const indent = "  ".repeat(depth);
  for (const box of boxes) {
    const notes = [
      box.fields ? formatFields(box.fields) : "",
      box.userType && !box.restBox ? `userType=${box.userType}` : "",
      box.restBox ? `(rest box: ${box.size - box.headerSize} incomplete bytes kept by fix)` : "",
      box.extendsToEnd ? "(extends to the end of the file)" : "",
    ].filter(Boolean);
    console.log(
      `${indent}${box.type} [offset ${box.offset}, size ${box.size}, header ${box.headerSize}]${notes.length > 0 ? ` ${notes.join(" ")}` : ""}`,
    );
    if (box.children) {
      printBoxes(box.children, depth + 1);
    }
    if (box.error) {
      console.log(`${indent}  ! ${box.error}`);
    }
  }
};

/**
 * Print the box tree of a MP4 file.
 *
 * @param data Content of the file.
 */
export const print = (data: Uint8Array): void => {
  const { boxes, incomplete, invalid } = toJSON(data);
  printBoxes(boxes, 0);
  if (incomplete) {
    const { offset, length, type, size, headerSize } = incomplete;
    console.log(
      type === undefined
        ? `(incomplete box header) [offset ${offset}, ${length} bytes available]`
        : `${type} [offset ${offset}, size ${size}, header ${headerSize}] (incomplete: ${length} of ${size} bytes available)`,
    );
  }
  if (invalid) {
    console.log(
      `! invalid data [offset ${invalid.offset}, ${invalid.length} bytes]: ${invalid.error}`,
    );
  }
};

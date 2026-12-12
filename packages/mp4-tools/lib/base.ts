/**
 * Low-level helpers to read ISO Base Media File Format (ISO/IEC 14496-12) box headers.
 *
 * All helpers accept any `Uint8Array` (Node.js `Buffer`, the `buffer` package's `Buffer`, …)
 * and never read outside of the given bounds.
 */

/** Error thrown when a box header is malformed (and not merely truncated). */
export class InvalidBoxError extends Error {
  /** Offset of the malformed box header in the buffer. */
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message} (at offset ${offset})`);
    this.name = "InvalidBoxError";
    this.offset = offset;
  }
}

/** A parsed box header. */
export interface BoxHeader {
  /** The four-character code of the box (decoded as latin1). */
  type: string;
  /**
   * The total size of the box in bytes, header included.
   * For a box with a size field of 0 ("extends to the end of the file"),
   * this is the number of bytes from the box start to the end of the scanned range.
   */
  size: number;
  /** The size of the header in bytes: 8, 16 with a 64-bit largesize, plus 16 for a `uuid` box. */
  headerSize: number;
  /** Whether the size field was 0, meaning the box extends to the end of the file. */
  extendsToEnd: boolean;
  /** The 16-byte extended type of a `uuid` box, as a lowercase hex string. */
  userType?: string;
}

/**
 * Read a big-endian unsigned 32-bit integer.
 * The caller must make sure that `offset + 4 <= buffer.length`.
 */
export const readUint32 = (buffer: Uint8Array, offset: number): number =>
  buffer[offset] * 0x1000000 +
  ((buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3]);

const isValidTypeByte = (byte: number): boolean =>
  // Printable ASCII, plus '©' (0xA9) which is used by some metadata boxes.
  (byte >= 0x20 && byte <= 0x7e) || byte === 0xa9;

const toHex = (buffer: Uint8Array, start: number, end: number): string => {
  let hex = "";
  for (let i = start; i < end; i++) {
    hex += buffer[i].toString(16).padStart(2, "0");
  }
  return hex;
};

/**
 * Read the header of the box starting at `index`.
 *
 * @param buffer The buffer to read from.
 * @param index The index at which the box starts.
 * @param end The end of the range the box lives in (exclusive), defaults to the buffer length.
 *            A box with a size field of 0 extends up to `end`.
 * @returns The box header, or `null` if there are not enough bytes before `end` to read the whole header
 *          (8 bytes, 16 with a largesize, plus 16 for a `uuid` box).
 * @throws {InvalidBoxError} If the header is malformed: size smaller than the header size,
 *         size larger than `Number.MAX_SAFE_INTEGER`, or a type that is not made of printable characters.
 */
export const readBoxHeader = (
  buffer: Uint8Array,
  index: number,
  end: number = buffer.length,
): BoxHeader | null => {
  end = Math.min(end, buffer.length);
  if (!Number.isInteger(index) || index < 0) {
    throw new RangeError(`Invalid box offset: ${index}`);
  }
  if (end - index < 8) {
    return null;
  }

  for (let i = index + 4; i < index + 8; i++) {
    if (!isValidTypeByte(buffer[i])) {
      throw new InvalidBoxError("Invalid box type", index);
    }
  }
  const type = String.fromCharCode(
    buffer[index + 4],
    buffer[index + 5],
    buffer[index + 6],
    buffer[index + 7],
  );

  let size = readUint32(buffer, index);
  let headerSize = 8;
  let extendsToEnd = false;

  if (size === 1) {
    // The actual size is stored as a 64-bit integer right after the type.
    if (end - index < 16) {
      return null;
    }
    const highBits = readUint32(buffer, index + 8);
    const lowBits = readUint32(buffer, index + 12);
    // 2^53 - 1 is the largest integer that can be represented exactly.
    if (highBits > 0x1fffff) {
      throw new InvalidBoxError(`Box size too large for '${type}'`, index);
    }
    size = highBits * 0x100000000 + lowBits;
    headerSize = 16;
  } else if (size === 0) {
    extendsToEnd = true;
  }

  let userType: string | undefined;
  if (type === "uuid") {
    if (end - index < headerSize + 16) {
      return null;
    }
    userType = toHex(buffer, index + headerSize, index + headerSize + 16);
    headerSize += 16;
  }

  if (extendsToEnd) {
    size = end - index;
  } else if (size < headerSize) {
    throw new InvalidBoxError(
      `Invalid size ${size} for box '${type}' (header is ${headerSize} bytes)`,
      index,
    );
  }

  return { type, size, headerSize, extendsToEnd, ...(userType ? { userType } : {}) };
};

const readBoxHeaderOrThrow = (buffer: Uint8Array, index: number): BoxHeader => {
  const header = readBoxHeader(buffer, index);
  if (!header) {
    throw new RangeError(`Not enough data to read the box header at offset ${index}`);
  }
  return header;
};

/**
 * Read the size of a box from the given buffer.
 *
 * Supports 64-bit sizes (size field of 1) and boxes extending to the end of the buffer (size field of 0).
 *
 * @param buffer The buffer to read from.
 * @param index The index at which to start reading.
 * @returns The size of the box, header included.
 * @throws {RangeError} If the buffer is too short to contain the box header.
 * @throws {InvalidBoxError} If the box header is malformed.
 */
export const readBoxSize = (buffer: Uint8Array, index: number): number =>
  readBoxHeaderOrThrow(buffer, index).size;

/**
 * Read the type of a box from the given buffer.
 *
 * @param buffer The buffer to read from.
 * @param index The index at which to start reading.
 * @returns The type of the box (its four-character code, decoded as latin1).
 * @throws {RangeError} If the buffer is too short to contain the box type.
 */
export const readBoxType = (buffer: Uint8Array, index: number): string => {
  if (!Number.isInteger(index) || index < 0 || index + 8 > buffer.length) {
    throw new RangeError(`Not enough data to read the box type at offset ${index}`);
  }
  // The type is the 4 bytes following the size.
  return String.fromCharCode(
    buffer[index + 4],
    buffer[index + 5],
    buffer[index + 6],
    buffer[index + 7],
  );
};

/** A box found by {@link scanBoxes}. */
export interface ScannedBox extends BoxHeader {
  /** Offset of the first byte of the box. */
  start: number;
  /** Offset right after the last byte of the box. */
  end: number;
}

/** Result of {@link scanBoxes}. */
export interface ScanResult {
  /** The complete boxes, in order. */
  boxes: ScannedBox[];
  /**
   * Offset where scanning stopped: the end of the range if all bytes were consumed,
   * or the start of the first incomplete (truncated) or invalid box.
   */
  restStart: number;
  /** Set if scanning stopped on a malformed box header. */
  error?: InvalidBoxError;
}

/**
 * Scan consecutive boxes in `buffer[start:end]`.
 * Never throws on malformed data and never loops forever: it stops on the first box that is truncated
 * (see `restStart`) or malformed (see `error`).
 *
 * @param buffer The buffer to read from.
 * @param start The index of the first box.
 * @param end The end of the range (exclusive), defaults to the buffer length.
 * @returns The boxes found.
 */
export const scanBoxes = (
  buffer: Uint8Array,
  start: number = 0,
  end: number = buffer.length,
): ScanResult => {
  end = Math.min(end, buffer.length);
  const boxes: ScannedBox[] = [];
  let offset = start;

  while (offset < end) {
    let header: BoxHeader | null;
    try {
      header = readBoxHeader(buffer, offset, end);
    } catch (error) {
      if (error instanceof InvalidBoxError) {
        return { boxes, restStart: offset, error };
      }
      throw error;
    }

    // Truncated header or truncated box
    if (!header || offset + header.size > end) {
      break;
    }

    boxes.push({ ...header, start: offset, end: offset + header.size });
    // header.size >= header.headerSize >= 8, so this always moves forward.
    offset += header.size;
  }

  return { boxes, restStart: offset };
};

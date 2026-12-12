import { Buffer } from "@ludovicm67/media-tools-utils";
import { WebMDecodeError } from "./errors.js";

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/** 2001-01-01T00:00:00Z, the origin of EBML dates. */
export const EBML_DATE_EPOCH_MS = Date.UTC(2001, 0, 1);

const utf8Decoder = new TextDecoder("utf-8");
const asciiDecoder = new TextDecoder("latin1");

/**
 * Get a `Buffer` view (no copy) of some bytes.
 *
 * @param bytes Bytes to wrap.
 * @returns A Buffer sharing the same memory.
 */
export const toBuffer = (bytes: Uint8Array): Buffer => {
  if (Buffer.isBuffer(bytes)) {
    return bytes as Buffer;
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

export interface Vint {
  /** Number of bytes used by the variable-length integer (1 to 8). */
  length: number;
  /**
   * Decoded value (marker bit stripped).
   * Values above 2^53 are not exact, which is fine for element sizes (they can't fit in memory anyway).
   */
  value: number;
  /** Whether all value bits are set, meaning "unknown size" for element sizes. */
  unknown: boolean;
}

/**
 * Read an EBML variable-length integer, as used for element sizes.
 *
 * @param buffer Input bytes.
 * @param start Position in the buffer.
 * @returns The decoded integer, or `null` if the buffer ends before the end of the integer.
 * @throws {WebMDecodeError} If the first byte is 0x00 (length > 8 bytes).
 */
export const readVint = (buffer: Uint8Array, start = 0): Vint | null => {
  if (start >= buffer.length) {
    return null;
  }
  const first = buffer[start];
  if (first === 0) {
    throw new WebMDecodeError("Invalid variable-length integer: first byte is 0x00", start);
  }
  // Math.clz32 counts leading zeros on 32 bits: a byte has at least 24 of them.
  const length = Math.clz32(first) - 23;
  if (start + length > buffer.length) {
    return null;
  }

  const mask = 0xff >> length;
  let value = first & mask;
  let unknown = value === mask;
  for (let i = 1; i < length; i += 1) {
    const byte = buffer[start + i];
    if (byte !== 0xff) {
      unknown = false;
    }
    value = value * 256 + byte;
  }

  return { length, value, unknown };
};

/**
 * Read an EBML element ID. IDs keep their length-marker bits (e.g. 0x1f43b675 for a Cluster),
 * which is how they are written in the specification and in the schema.
 *
 * @param buffer Input bytes.
 * @param start Position in the buffer.
 * @returns The ID and its length in bytes, or `null` if the buffer ends before the end of the ID.
 * @throws {WebMDecodeError} If the ID is invalid (longer than 4 bytes, or reserved).
 */
export const readElementId = (
  buffer: Uint8Array,
  start = 0,
): { id: number; length: number } | null => {
  if (start >= buffer.length) {
    return null;
  }
  const first = buffer[start];
  if (first < 0x10) {
    throw new WebMDecodeError(
      `Invalid element ID: first byte 0x${first.toString(16).padStart(2, "0")} (IDs are at most 4 bytes long)`,
      start,
    );
  }
  const length = Math.clz32(first) - 23;
  if (start + length > buffer.length) {
    return null;
  }

  let id = first;
  let allOnes = (first & (0xff >> length)) === 0xff >> length;
  for (let i = 1; i < length; i += 1) {
    const byte = buffer[start + i];
    if (byte !== 0xff) {
      allOnes = false;
    }
    id = id * 256 + byte;
  }
  if (allOnes) {
    throw new WebMDecodeError(`Invalid element ID: 0x${id.toString(16)} is reserved`, start);
  }

  return { id, length };
};

/**
 * Get a hex text string from buff[start, end).
 *
 * @param buff Bytes from which to read the string.
 * @param start Starting point (default 0).
 * @param end Ending point (default: the whole buffer).
 * @returns The hex string.
 */
export const readHexString = (buff: Uint8Array, start = 0, end = buff.byteLength): string => {
  let result = "";
  for (let i = start; i < end; i += 1) {
    result += buff[i].toString(16).padStart(2, "0");
  }
  return result;
};

/**
 * Cut a string value at its first null byte (EBML strings can be zero-padded).
 *
 * @param buff Raw string bytes.
 * @returns The bytes before the first null byte.
 */
const stripNullPadding = (buff: Uint8Array): Uint8Array => {
  const nullIndex = buff.indexOf(0);
  return nullIndex === -1 ? buff : buff.subarray(0, nullIndex);
};

/**
 * Read an EBML UTF-8 string. Invalid sequences are replaced by U+FFFD.
 *
 * @param buff The bytes to decode.
 * @returns The decoded text.
 */
export const readUtf8 = (buff: Uint8Array): string => utf8Decoder.decode(stripNullPadding(buff));

/**
 * Read an EBML (ASCII) string.
 *
 * @param buff The bytes to decode.
 * @returns The decoded text.
 */
export const readAscii = (buff: Uint8Array): string => asciiDecoder.decode(stripNullPadding(buff));

const readBigUnsigned = (buff: Uint8Array): bigint => {
  let value = 0n;
  for (const byte of buff) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
};

/**
 * Read a big-endian unsigned integer of any length (an empty buffer is 0).
 *
 * @param buff Bytes of the integer.
 * @returns A number, or a bigint if the value is above `Number.MAX_SAFE_INTEGER`.
 */
export const readUnsigned = (buff: Uint8Array): number | bigint => {
  if (buff.length <= 6) {
    let value = 0;
    for (const byte of buff) {
      value = value * 256 + byte;
    }
    return value;
  }
  const value = readBigUnsigned(buff);
  return value <= MAX_SAFE_BIGINT ? Number(value) : value;
};

/**
 * Read a big-endian two's complement signed integer of any length (an empty buffer is 0).
 *
 * @param buff Bytes of the integer.
 * @returns A number, or a bigint if the value is outside of the safe integer range.
 */
export const readSigned = (buff: Uint8Array): number | bigint => {
  if (buff.length === 0) {
    return 0;
  }
  if (buff.length <= 6) {
    let value = (buff[0] ^ 0x80) - 0x80; // sign-extend the first byte
    for (let i = 1; i < buff.length; i += 1) {
      value = value * 256 + buff[i];
    }
    return value;
  }
  const value = BigInt.asIntN(buff.length * 8, readBigUnsigned(buff));
  return value <= MAX_SAFE_BIGINT && value >= MIN_SAFE_BIGINT ? Number(value) : value;
};

/**
 * Read an EBML float: 0 bytes (value 0), 4 bytes (float32) or 8 bytes (float64).
 *
 * @param buff Bytes of the float.
 * @returns The value, or NaN for any other length.
 */
export const readFloat = (buff: Uint8Array): number => {
  const view = new DataView(buff.buffer, buff.byteOffset, buff.byteLength);
  switch (buff.byteLength) {
    case 0:
      return 0;
    case 4:
      return view.getFloat32(0);
    case 8:
      return view.getFloat64(0);
    default:
      return NaN;
  }
};

/**
 * Read an EBML date: a signed number of nanoseconds since 2001-01-01T00:00:00Z
 * (an empty buffer is the epoch itself). Precision is reduced to milliseconds.
 *
 * @param buff Bytes of the date (normally 8).
 * @returns The date.
 */
export const readDate = (buff: Uint8Array): Date => {
  const nanoseconds = BigInt(readSigned(buff));
  let milliseconds = nanoseconds / 1_000_000n;
  if (nanoseconds < 0n && milliseconds * 1_000_000n !== nanoseconds) {
    milliseconds -= 1n; // round towards -Infinity
  }
  return new Date(EBML_DATE_EPOCH_MS + Number(milliseconds));
};

/**
 * Write an unsigned integer, big-endian, using exactly `byteLength` bytes.
 *
 * @param buff The buffer to write to.
 * @param offset The offset in the buffer to start writing.
 * @param byteLength Number of bytes to write (1 to 8).
 * @param num The unsigned integer to write.
 * @throws {RangeError} If the value is not a non-negative integer that fits in `byteLength` bytes.
 */
export const writeUnsigned = (
  buff: Uint8Array,
  offset: number,
  byteLength: number,
  num: number | bigint,
): void => {
  if (!Number.isInteger(byteLength) || byteLength < 1 || byteLength > 8) {
    throw new RangeError(`Invalid byte length: ${byteLength} (must be between 1 and 8)`);
  }
  if (typeof num === "number" && !Number.isSafeInteger(num)) {
    throw new RangeError(`Number must be a safe integer, got ${num}`);
  }
  if (offset < 0 || offset + byteLength > buff.length) {
    throw new RangeError(`Cannot write ${byteLength} byte(s) at offset ${offset}`);
  }
  if (typeof num === "number" && byteLength <= 6) {
    // Fast path, exact with doubles
    if (num < 0 || num >= 2 ** (byteLength * 8)) {
      throw new RangeError(`Number ${num} does not fit in ${byteLength} unsigned byte(s)`);
    }
    let rest = num;
    for (let i = offset + byteLength - 1; i >= offset; i -= 1) {
      buff[i] = rest % 256;
      rest = Math.floor(rest / 256);
    }
    return;
  }
  let value = BigInt(num);
  if (value < 0n || value >= 1n << BigInt(byteLength * 8)) {
    throw new RangeError(`Number ${num} does not fit in ${byteLength} unsigned byte(s)`);
  }
  for (let i = offset + byteLength - 1; i >= offset; i -= 1) {
    buff[i] = Number(value & 0xffn);
    value >>= 8n;
  }
};

/**
 * Write a two's complement signed integer, big-endian, using exactly `byteLength` bytes.
 *
 * @param buff The buffer to write to.
 * @param offset The offset in the buffer to start writing.
 * @param byteLength Number of bytes to write (1 to 8).
 * @param num The signed integer to write.
 * @throws {RangeError} If the value is not an integer that fits in `byteLength` bytes.
 */
export const writeSigned = (
  buff: Uint8Array,
  offset: number,
  byteLength: number,
  num: number | bigint,
): void => {
  if (!Number.isInteger(byteLength) || byteLength < 1 || byteLength > 8) {
    throw new RangeError(`Invalid byte length: ${byteLength} (must be between 1 and 8)`);
  }
  if (typeof num === "number" && !Number.isSafeInteger(num)) {
    throw new RangeError(`Number must be a safe integer, got ${num}`);
  }
  if (typeof num === "number" && byteLength <= 6) {
    const limit = 2 ** (byteLength * 8 - 1);
    if (num < -limit || num >= limit) {
      throw new RangeError(`Number ${num} does not fit in ${byteLength} signed byte(s)`);
    }
    writeUnsigned(buff, offset, byteLength, num < 0 ? num + 2 * limit : num);
    return;
  }
  const value = BigInt(num);
  const limit = 1n << BigInt(byteLength * 8 - 1);
  if (value < -limit || value >= limit) {
    throw new RangeError(`Number ${num} does not fit in ${byteLength} signed byte(s)`);
  }
  writeUnsigned(buff, offset, byteLength, BigInt.asUintN(byteLength * 8, value));
};

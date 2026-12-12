import { InvalidBoxError, readBoxHeader, readUint32, scanBoxes, type BoxHeader } from "./base.js";

/**
 * Read and validate the header of the box at `index`, making sure that the box
 * (of `size` bytes, or the size from its header if not given) fits in the buffer.
 */
const readCompleteBoxHeader = (
  buffer: Uint8Array,
  index: number,
  size: number | undefined,
  expectedType: string,
): BoxHeader & { size: number } => {
  const header = readBoxHeader(buffer, index);
  if (!header) {
    throw new RangeError(`Not enough data to read the '${expectedType}' box header`);
  }
  if (header.type !== expectedType) {
    throw new InvalidBoxError(`Expected a '${expectedType}' box, got '${header.type}'`, index);
  }
  const boxSize = size ?? header.size;
  if (!Number.isSafeInteger(boxSize) || boxSize < header.headerSize) {
    throw new InvalidBoxError(`Invalid size ${boxSize} for box '${expectedType}'`, index);
  }
  if (index + boxSize > buffer.length) {
    throw new RangeError(
      `The '${expectedType}' box (${boxSize} bytes at offset ${index}) does not fit in the buffer (${buffer.length} bytes)`,
    );
  }
  return { ...header, size: boxSize };
};

export interface FtypBox {
  majorBrand: string;
  minorVersion: number;
  compatibleBrands: string[];
}

const readFourCC = (buffer: Uint8Array, offset: number): string =>
  String.fromCharCode(buffer[offset], buffer[offset + 1], buffer[offset + 2], buffer[offset + 3]);

/**
 * Parse a 'ftyp' box.
 *
 * @param buffer The buffer to read from.
 * @param index The index at which the box starts.
 * @param size The size of the box (defaults to the size read from its header).
 * @returns The parsed box.
 * @throws {RangeError} If the box does not fit in the buffer.
 * @throws {InvalidBoxError} If the box is not a valid 'ftyp' box.
 */
export const parseFtypBox = (buffer: Uint8Array, index: number, size?: number): FtypBox => {
  // The 'ftyp' box has the following fields:
  // - majorBrand: a 4-byte string
  // - minorVersion: a 4-byte integer
  // - compatibleBrands: a series of 4-byte strings, until the end of the box
  const header = readCompleteBoxHeader(buffer, index, size, "ftyp");
  const end = index + header.size;
  let offset = index + header.headerSize;

  if (end - offset < 8) {
    throw new InvalidBoxError("The 'ftyp' box is too small", index);
  }

  const majorBrand = readFourCC(buffer, offset);
  offset += 4;

  const minorVersion = readUint32(buffer, offset);
  offset += 4;

  const compatibleBrands: string[] = [];
  while (offset + 4 <= end) {
    compatibleBrands.push(readFourCC(buffer, offset));
    offset += 4;
  }

  return { majorBrand, minorVersion, compatibleBrands };
};

export interface SubBox {
  type: string;
  size: number;
}

export interface MoovBox {
  type: string;
  subBoxes: SubBox[];
}

/** List the direct children of a container box, throwing if any of them is malformed or truncated. */
const parseContainerBox = (
  buffer: Uint8Array,
  index: number,
  size: number | undefined,
  type: string,
): SubBox[] => {
  const header = readCompleteBoxHeader(buffer, index, size, type);
  const end = index + header.size;
  const { boxes, restStart, error } = scanBoxes(buffer, index + header.headerSize, end);
  if (error) {
    throw error;
  }
  if (restStart < end) {
    throw new InvalidBoxError(`Truncated child box in '${type}'`, restStart);
  }
  return boxes.map((box) => ({ type: box.type, size: box.size }));
};

/**
 * Parse a 'moov' box (lists its direct children).
 *
 * @param buffer The buffer to read from.
 * @param index The index at which the box starts.
 * @param size The size of the box (defaults to the size read from its header).
 * @returns The parsed box.
 * @throws {RangeError} If the box does not fit in the buffer.
 * @throws {InvalidBoxError} If the box or one of its children is malformed or overflows the box.
 */
export const parseMoovBox = (buffer: Uint8Array, index: number, size?: number): MoovBox => ({
  type: "moov",
  subBoxes: parseContainerBox(buffer, index, size, "moov"),
});

export interface MdatBox {
  type: string;
  dataStart: number;
  dataSize: number;
}

/**
 * Parse a 'mdat' box.
 *
 * @param buffer The buffer to read from.
 * @param index The index at which the box starts.
 * @param size The size of the box (defaults to the size read from its header).
 * @returns The parsed box: where the media data starts (after the 8 or 16-byte header) and its size.
 * @throws {RangeError} If the box does not fit in the buffer.
 * @throws {InvalidBoxError} If the box is not a valid 'mdat' box.
 */
export const parseMdatBox = (buffer: Uint8Array, index: number, size?: number): MdatBox => {
  const header = readCompleteBoxHeader(buffer, index, size, "mdat");
  return {
    type: "mdat",
    dataStart: index + header.headerSize,
    dataSize: header.size - header.headerSize,
  };
};

export interface MoofBox {
  type: string;
  subBoxes: SubBox[];
}

/**
 * Parse a 'moof' box (lists its direct children).
 *
 * @param buffer The buffer to read from.
 * @param index The index at which the box starts.
 * @param size The size of the box (defaults to the size read from its header).
 * @returns The parsed box.
 * @throws {RangeError} If the box does not fit in the buffer.
 * @throws {InvalidBoxError} If the box or one of its children is malformed or overflows the box.
 */
export const parseMoofBox = (buffer: Uint8Array, index: number, size?: number): MoofBox => ({
  type: "moof",
  subBoxes: parseContainerBox(buffer, index, size, "moof"),
});

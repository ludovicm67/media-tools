import * as mp4 from "@ludovicm67/mp4-tools";
import * as ogg from "@ludovicm67/ogg-tools";
import * as webm from "@ludovicm67/webm-tools";

// Export some utils
import { Buffer, utils } from "@ludovicm67/media-tools-utils";

/**
 * Enum for supported MediaTypes.
 * @readonly
 */
export const MediaTypes = {
  MP4: "mp4",
  OGG: "ogg",
  WEBM: "webm",
} as const;

export type MediaTypeValue = (typeof MediaTypes)[keyof typeof MediaTypes];

export interface MediaToolsOptions {
  /** Whether to enable debug mode or not. */
  debug?: boolean;
  /**
   * The media type to use.
   * If it is not set, it is detected from the first bytes of the data (see `detectMediaType`).
   */
  mediaType?: MediaTypeValue;
}

const toBuffer = (data: Uint8Array): Buffer =>
  Buffer.isBuffer(data) ? (data as Buffer) : Buffer.from(data.buffer, data.byteOffset, data.length);

const startsWith = (data: Uint8Array, offset: number, bytes: number[]): boolean =>
  data.length >= offset + bytes.length && bytes.every((byte, i) => data[offset + i] === byte);

/**
 * Detect the media type of a file, or of the first chunk of a recording, from its first bytes.
 *
 * - WebM: starts with the EBML header ID (`1A 45 DF A3`);
 * - Ogg: starts with the `OggS` capture pattern;
 * - MP4: starts with a `ftyp` box (`ftyp` at offset 4).
 *
 * Only the beginning of a file can be detected: a later chunk of a recording usually does not
 * start with these bytes.
 *
 * @param data The first bytes of the file.
 * @returns The detected media type, or `undefined` if it is unknown.
 */
export const detectMediaType = (data: Uint8Array): MediaTypeValue | undefined => {
  if (startsWith(data, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    return MediaTypes.WEBM;
  }
  if (startsWith(data, 0, [0x4f, 0x67, 0x67, 0x53])) {
    return MediaTypes.OGG;
  }
  if (startsWith(data, 4, [0x66, 0x74, 0x79, 0x70])) {
    return MediaTypes.MP4;
  }
  return undefined;
};

const resolveMediaType = (
  mediaType: MediaTypeValue | undefined,
  firstChunk: Uint8Array,
): MediaTypeValue => {
  const resolved = mediaType ?? detectMediaType(firstChunk);
  if (!resolved || !Object.values(MediaTypes).includes(resolved)) {
    throw new Error(
      mediaType
        ? `Unsupported media type: '${mediaType}'`
        : "Unable to detect the media type: please set the `mediaType` option",
    );
  }
  return resolved;
};

/**
 * Fix a chunk of a recording using the previous one, so that it can be played on its own.
 *
 * `prevChunk` is either the first chunk of the recording or the previous output of `fix`,
 * and `brokenChunk` is the next raw chunk, so that the calls can be chained:
 * `prev = fix(prev, next, { mediaType })`.
 *
 * @param prevChunk The first chunk of the recording, or the previous output of `fix`.
 * @param brokenChunk The next raw chunk.
 * @param options Options. If `mediaType` is not set, it is detected from `prevChunk`.
 * @returns The fixed chunk.
 */
export const fix = (
  prevChunk: Uint8Array,
  brokenChunk: Uint8Array,
  options?: MediaToolsOptions,
): Buffer => {
  const { debug } = options || {};
  const mediaType = resolveMediaType(options?.mediaType, prevChunk);

  switch (mediaType) {
    case MediaTypes.MP4:
      return mp4.fix(prevChunk, brokenChunk, { debug });
    case MediaTypes.OGG:
      return ogg.fix(toBuffer(prevChunk), toBuffer(brokenChunk), { debug });
    case MediaTypes.WEBM:
      return webm.fix(prevChunk, brokenChunk, { debug });
  }
};

export interface MediaFixer {
  /**
   * Add the next raw chunk of the recording.
   *
   * @param chunk The next raw chunk (the first one must contain the header of the recording).
   * @returns A file that can be played on its own, containing the media of this chunk,
   *          or an empty buffer if this chunk did not complete any media data yet
   *          (for example a first MP4 chunk that only contains the `ftyp` and `moov` boxes).
   */
  push(chunk: Uint8Array): Buffer;
  /** The media type of the recording, once known (after the first `push`). */
  readonly mediaType: MediaTypeValue | undefined;
}

/**
 * Create a stateful fixer: push the raw chunks of a recording in order (for example the data of
 * the `dataavailable` events of a `MediaRecorder`), and get, for each of them, a file that can be
 * played on its own.
 *
 * - MP4 uses `mp4.createFixer()`: the outputs contain no incomplete box, the incomplete
 *   trailing bytes are kept in memory until the next chunk;
 * - WebM and Ogg chain `fix()` (`prev = fix(prev, next)`): an output may end with an
 *   incomplete element/page, which players ignore, and that the next chunk completes.
 *
 * @param options Options. If `mediaType` is not set, it is detected from the first chunk.
 * @returns The fixer.
 */
export const createFixer = (options?: MediaToolsOptions): MediaFixer => {
  const { debug } = options || {};
  let mediaType: MediaTypeValue | undefined;
  let mp4Fixer: mp4.MP4Fixer | undefined;
  let previous: Buffer | undefined;

  return {
    push(chunk: Uint8Array): Buffer {
      if (!mediaType) {
        mediaType = resolveMediaType(options?.mediaType, chunk);
      }

      if (mediaType === MediaTypes.MP4) {
        mp4Fixer ??= mp4.createFixer({ debug });
        return mp4Fixer.push(chunk);
      }

      if (chunk.length === 0) {
        return Buffer.alloc(0);
      }
      previous = previous ? fix(previous, chunk, { debug, mediaType }) : toBuffer(chunk);
      return previous;
    },
    get mediaType(): MediaTypeValue | undefined {
      return mediaType;
    },
  };
};

export { mp4, ogg, webm, Buffer, utils };

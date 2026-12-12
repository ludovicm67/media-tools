import { Buffer } from "buffer";

/**
 * The part of the `Blob` interface used by `blobToBuffer`.
 *
 * It is declared structurally so that the typings work without the DOM or Node.js types:
 * a `Blob` (or a `File`) of browsers and Node.js matches it.
 */
export interface BlobLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * Convert a Blob to a Buffer.
 *
 * @param blob The blob to convert.
 * @returns The content of the blob as a Buffer.
 */
export const blobToBuffer = async (blob: BlobLike): Promise<Buffer> => {
  const arrayBuffer = await blob.arrayBuffer();
  return Buffer.from(arrayBuffer);
};

/**
 * Convert a Blob to a Buffer.
 *
 * @deprecated Use `blobToBuffer` instead: it does the same thing, with a name that says what it
 * returns (a Buffer, not an ArrayBuffer). This alias will be removed in the next major version.
 * @param blob The blob to convert.
 * @returns The content of the blob as a Buffer.
 */
export const blobToArrayBuffer = blobToBuffer;

export const utils = {
  blobToBuffer,
  /** @deprecated Use `blobToBuffer` instead. */
  blobToArrayBuffer,
};

export { Buffer };

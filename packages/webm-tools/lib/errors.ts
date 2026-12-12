/**
 * Error thrown when a WebM/EBML stream is structurally invalid
 * (invalid element ID or size, element overflowing its parent, …).
 *
 * Data that is merely truncated (which is expected when working with chunks)
 * never throws: the decoder returns what it could decode instead.
 */
export class WebMDecodeError extends Error {
  /** Byte offset (in the decoded buffer) of the element that could not be decoded. */
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message} (at byte offset ${offset})`);
    this.name = "WebMDecodeError";
    this.offset = offset;
  }
}

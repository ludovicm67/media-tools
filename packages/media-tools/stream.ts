/**
 * WHATWG streams helpers (`@ludovicm67/media-tools/stream`).
 *
 * They are in a separate entry point because their typings use the global `ReadableStream` and
 * `TransformStream` types, that come either from the DOM library (browsers) or from `@types/node`
 * (Node.js ≥ 18): the main entry point does not need any of them.
 */
import { createFixer, type MediaToolsOptions, type MediaTypeValue } from "./index.js";

/** A playable file emitted by `createFixerStream` with the `objectMode` option. */
export interface FixedChunk {
  /** The file, playable on its own (a `Buffer`). */
  data: Uint8Array;
  /**
   * Index (from 0) of the raw chunk that completed this file. Raw chunks that complete no media
   * data produce no file, so their index is skipped.
   */
  index: number;
  /** The media type of the recording. */
  mediaType: MediaTypeValue;
}

export interface FixerStreamOptions extends MediaToolsOptions {
  /**
   * Emit `FixedChunk` objects (`{ data, index, mediaType }`) instead of the bytes of the files.
   * Default: `false`.
   */
  objectMode?: boolean;
}

/**
 * Create a transform stream that makes each raw chunk of a recording playable on its own.
 *
 * Write the raw chunks of a recording in order (for example the data of the `dataavailable`
 * events of a `MediaRecorder`, see `recorderToStream`): for each of them, the readable side emits
 * a file that can be played on its own (see `createFixer`). Empty outputs (a chunk that did not
 * complete any media data yet, or an empty chunk) are skipped.
 *
 * If the media type can't be detected from the first chunk (and the `mediaType` option is not
 * set), or if the data is invalid, the stream errors.
 *
 * @param options Options.
 * @returns The transform stream.
 */
export function createFixerStream(
  options?: FixerStreamOptions & { objectMode?: false },
): TransformStream<Uint8Array, Uint8Array>;
export function createFixerStream(
  options: FixerStreamOptions & { objectMode: true },
): TransformStream<Uint8Array, FixedChunk>;
export function createFixerStream(
  options?: FixerStreamOptions,
): TransformStream<Uint8Array, Uint8Array | FixedChunk>;
export function createFixerStream(
  options?: FixerStreamOptions,
): TransformStream<Uint8Array, Uint8Array | FixedChunk> {
  const fixer = createFixer(options);
  const objectMode = options?.objectMode ?? false;
  let index = 0;

  return new TransformStream<Uint8Array, Uint8Array | FixedChunk>({
    transform(chunk, controller) {
      const output = fixer.push(chunk);
      const chunkIndex = index;
      index += 1;
      if (output.length === 0) {
        return;
      }
      controller.enqueue(
        objectMode
          ? { data: output, index: chunkIndex, mediaType: fixer.mediaType as MediaTypeValue }
          : output,
      );
    },
  });
}

/** The part of the `Blob` interface used by `recorderToStream`. */
export interface RecorderBlob {
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * The part of the `MediaRecorder` interface used by `recorderToStream`.
 *
 * It is declared structurally so that the typings work without the DOM library: a
 * `MediaRecorder` matches it.
 */
export interface MediaRecorderLike {
  addEventListener(type: "dataavailable", listener: (event: { data: RecorderBlob }) => void): void;
  addEventListener(type: "stop", listener: () => void): void;
  addEventListener(type: "error", listener: (event: { error?: unknown }) => void): void;
  removeEventListener(
    type: "dataavailable",
    listener: (event: { data: RecorderBlob }) => void,
  ): void;
  removeEventListener(type: "stop", listener: () => void): void;
  removeEventListener(type: "error", listener: (event: { error?: unknown }) => void): void;
}

/**
 * Get the raw chunks of a `MediaRecorder` as a readable stream.
 *
 * Each `dataavailable` event with data enqueues its content (as a `Uint8Array`), in order; the
 * stream closes after the `stop` event (once the last data is enqueued), and errors on an `error`
 * event. Canceling the stream stops listening to the recorder, but does not stop the recorder.
 *
 * Call it before `recorder.start()`, so that no chunk is missed. A `MediaRecorder` can't be
 * paused by a slow consumer: chunks are queued until they are read.
 *
 * @example
 * recorderToStream(recorder)
 *   .pipeThrough(createFixerStream())
 *   .pipeTo(new WritableStream({ write: (file) => upload(file) }));
 * recorder.start(1000);
 *
 * @param recorder The recorder.
 * @returns The stream of raw chunks.
 */
export const recorderToStream = (recorder: MediaRecorderLike): ReadableStream<Uint8Array> => {
  let done = false;
  let pending = Promise.resolve();
  let cleanup = (): void => {};

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const onData = (event: { data: RecorderBlob }): void => {
        const blob = event.data;
        if (done || !blob || blob.size === 0) {
          return;
        }
        // Blobs are read asynchronously: keep their order
        pending = pending.then(async () => {
          const data = new Uint8Array(await blob.arrayBuffer());
          if (!done) {
            controller.enqueue(data);
          }
        });
        pending.catch((error: unknown) => fail(error));
      };
      const onStop = (): void => {
        pending.then(
          () => {
            if (!done) {
              cleanup();
              controller.close();
            }
          },
          () => {},
        );
      };
      const onError = (event: { error?: unknown }): void => {
        fail(event?.error ?? new Error("MediaRecorder error"));
      };
      const fail = (error: unknown): void => {
        if (!done) {
          cleanup();
          controller.error(error);
        }
      };
      cleanup = () => {
        done = true;
        recorder.removeEventListener("dataavailable", onData);
        recorder.removeEventListener("stop", onStop);
        recorder.removeEventListener("error", onError);
      };
      recorder.addEventListener("dataavailable", onData);
      recorder.addEventListener("stop", onStop);
      recorder.addEventListener("error", onError);
    },
    cancel() {
      cleanup();
    },
  });
};

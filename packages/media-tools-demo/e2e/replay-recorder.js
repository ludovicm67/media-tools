// @ts-check
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * @typedef {object} ReplayOptions
 * @property {string} mimeType MIME type of the recording.
 * @property {string} chunksDir Directory of its chunks (files sorted by name, the first one with
 *   the headers).
 * @property {number} interval Time between two chunks of the recording, in milliseconds (the
 *   `timeslice` it was recorded with): the test uses it as its chunk interval.
 */

/**
 * Replace `MediaRecorder` in the page with a stand-in that replays the chunks of a real recording.
 *
 * Playwright's WebKit has no `MediaRecorder` on Linux: with this, the recording test can still run
 * there, on chunks that were recorded by WebKit (on macOS). Everything else is real: the microphone
 * (Playwright's mock device), the demo, the fix, the uploads, the backend and the decoding by the
 * browser.
 *
 * The stand-in emits the next recorded chunk on each `timeslice` tick, on `requestData()`, and on
 * `stop()` (then fires `stop`), like a real `MediaRecorder`. It only supports the MIME type of the
 * recording.
 *
 * @param {import("@playwright/test").Page} page The page, before it loads the demo.
 * @param {ReplayOptions} options The recording to replay.
 * @returns {Promise<number>} The number of chunks that can be replayed.
 */
export const installReplayRecorder = async (page, { mimeType, chunksDir }) => {
  const names = (await readdir(chunksDir)).filter((name) => !name.startsWith(".")).sort();
  const chunks = await Promise.all(
    names.map(async (name) => (await readFile(join(chunksDir, name))).toString("base64")),
  );

  await page.addInitScript(
    ({ mimeType, chunks }) => {
      const recorded = chunks.map((base64) =>
        Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
      );

      class ReplayMediaRecorder extends EventTarget {
        /** @param {string} type */
        static isTypeSupported(type) {
          return type === mimeType;
        }

        /**
         * @param {MediaStream} stream
         * @param {{ mimeType?: string }} [options]
         */
        constructor(stream, options = {}) {
          super();
          if (options.mimeType && options.mimeType !== mimeType) {
            throw new DOMException(
              `Unsupported MIME type: ${options.mimeType}`,
              "NotSupportedError",
            );
          }
          this.stream = stream;
          this.mimeType = mimeType;
          /** @type {"inactive" | "recording"} */
          this.state = "inactive";
          /** @type {ReturnType<typeof setInterval> | undefined} */
          this.timer = undefined;
          this.next = 0;
          /** @type {Record<string, ((event: Event) => void) | null>} */
          this.handlers = {};
        }

        /** @param {Event} event */
        fire(event) {
          this.dispatchEvent(event);
          this.handlers[event.type]?.call(this, event);
        }

        emitNextChunk() {
          if (this.next >= recorded.length) {
            return; // nothing left to replay
          }
          const event = new Event("dataavailable");
          const data = new Blob([recorded[this.next++]], { type: mimeType });
          Object.defineProperty(event, "data", { value: data });
          this.fire(event);
        }

        /** @param {number} [timeslice] */
        start(timeslice) {
          if (this.state !== "inactive") {
            throw new DOMException("The recorder is already started", "InvalidStateError");
          }
          this.state = "recording";
          this.fire(new Event("start"));
          if (timeslice) {
            this.timer = setInterval(() => this.emitNextChunk(), timeslice);
          }
        }

        requestData() {
          if (this.state === "inactive") {
            throw new DOMException("The recorder is not started", "InvalidStateError");
          }
          this.emitNextChunk();
        }

        stop() {
          if (this.state === "inactive") {
            return;
          }
          clearInterval(this.timer);
          this.state = "inactive";
          // Like a real recorder: the last chunk, then the stop event, asynchronously
          setTimeout(() => {
            this.emitNextChunk();
            this.fire(new Event("stop"));
          });
        }
      }

      // `ondataavailable`, `onstop`… handler properties
      for (const type of ["dataavailable", "start", "stop", "error"]) {
        Object.defineProperty(ReplayMediaRecorder.prototype, `on${type}`, {
          get() {
            return this.handlers[type] ?? null;
          },
          set(handler) {
            this.handlers[type] = handler;
          },
        });
      }

      Object.defineProperty(window, "MediaRecorder", {
        value: ReplayMediaRecorder,
        configurable: true,
        writable: true,
      });
    },
    { mimeType, chunks },
  );

  return chunks.length;
};

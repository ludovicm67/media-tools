/**
 * Tests of the WHATWG streams helpers (`@ludovicm67/media-tools/stream`).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Buffer, MediaTypes, createFixer, mp4 } from "../dist/index.js";
import {
  createFixerStream,
  recorderToStream,
  type FixedChunk,
  type MediaRecorderLike,
  type RecorderBlob,
} from "../dist/stream.js";
import { mp4Chunks, oggChunks, webmRecording } from "./helpers/fixtures.ts";

const recordings: Record<string, Uint8Array[]> = {
  ogg: oggChunks(),
  mp4: mp4Chunks(),
  "webm (chromium-audio)": webmRecording("chromium-audio").chunks,
  "webm (chromium-av)": webmRecording("chromium-av").chunks,
  "webm (firefox-audio)": webmRecording("firefox-audio").chunks,
};

/** The non-empty outputs of `createFixer`: what the stream must emit. */
const expectedOutputs = (chunks: Uint8Array[]): Buffer[] => {
  const fixer = createFixer();
  return chunks.map((chunk) => fixer.push(chunk)).filter((output) => output.length > 0);
};

const collect = async <T>(stream: ReadableStream<T>): Promise<T[]> => {
  const items: T[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
};

const assertSameOutputs = (actual: Uint8Array[], expected: Uint8Array[]): void => {
  assert.equal(actual.length, expected.length);
  for (const [i, output] of actual.entries()) {
    assert.ok(Buffer.from(output).equals(Buffer.from(expected[i])), `output ${i}`);
  }
};

/** An MP4 recording whose first chunk only contains the ftyp and moov boxes (like Chromium). */
const mp4WithHeaderOnlyChunk = (): Uint8Array[] => {
  const [first, ...rest] = mp4Chunks();
  const parsed = mp4.parse(first);
  const headerSize = (parsed.ftyp?.length ?? 0) + (parsed.moov?.length ?? 0);
  return [first.subarray(0, headerSize), first.subarray(headerSize), ...rest];
};

describe("createFixerStream", () => {
  for (const [name, chunks] of Object.entries(recordings)) {
    it(`${name}: emits exactly the outputs of createFixer`, async () => {
      const outputs = await collect(ReadableStream.from(chunks).pipeThrough(createFixerStream()));
      assertSameOutputs(outputs, expectedOutputs(chunks));
      assert.equal(outputs.length, chunks.length);
    });
  }

  it("skips empty outputs (empty chunks, chunks that complete no media data)", async () => {
    const chunks = mp4WithHeaderOnlyChunk();
    const input = [chunks[0], new Uint8Array(), ...chunks.slice(1), new Uint8Array()];
    const outputs = await collect(ReadableStream.from(input).pipeThrough(createFixerStream()));
    assertSameOutputs(outputs, expectedOutputs(input));
    assert.equal(outputs.length, chunks.length - 1);

    const ogg = oggChunks();
    const withEmpty = [ogg[0], new Uint8Array(), ogg[1]];
    const oggOutputs = await collect(
      ReadableStream.from(withEmpty).pipeThrough(createFixerStream()),
    );
    assertSameOutputs(oggOutputs, expectedOutputs(ogg.slice(0, 2)));
  });

  it("objectMode: emits { data, index, mediaType }", async () => {
    const chunks = mp4WithHeaderOnlyChunk();
    const stream = ReadableStream.from(chunks).pipeThrough(createFixerStream({ objectMode: true }));
    const items: FixedChunk[] = await collect(stream);
    // The first chunk (ftyp + moov only) produces no file: its index is skipped
    assert.deepEqual(
      items.map((item) => item.index),
      chunks.slice(1).map((_, i) => i + 1),
    );
    assert.ok(items.every((item) => item.mediaType === MediaTypes.MP4));
    assertSameOutputs(
      items.map((item) => item.data),
      expectedOutputs(chunks),
    );

    const webm = recordings["webm (chromium-audio)"];
    const webmItems = await collect(
      ReadableStream.from(webm).pipeThrough(
        createFixerStream({ objectMode: true, mediaType: "webm" }),
      ),
    );
    assert.deepEqual(
      webmItems.map(({ index, mediaType }) => ({ index, mediaType })),
      webm.map((_, index) => ({ index, mediaType: "webm" })),
    );
  });

  it("emits the bytes by default, and with objectMode: false", async () => {
    const chunks = oggChunks();
    for (const options of [undefined, {}, { objectMode: false as const }]) {
      const outputs = await collect(
        ReadableStream.from(chunks).pipeThrough(createFixerStream(options)),
      );
      assert.ok(outputs.every((output) => output instanceof Uint8Array));
      assertSameOutputs(outputs, expectedOutputs(chunks));
    }
  });

  it("errors on an undetectable first chunk (instead of hanging)", async () => {
    const input = ReadableStream.from([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), ...oggChunks()]);
    await assert.rejects(
      collect(input.pipeThrough(createFixerStream())),
      /set the `mediaType` option/,
    );

    // With a writer: the write and the read both reject
    const stream = createFixerStream();
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const read = reader.read();
    await assert.rejects(writer.write(new Uint8Array(16)), /mediaType/);
    await assert.rejects(read, /mediaType/);
    await assert.rejects(writer.closed, /mediaType/);
  });

  it("errors on an unsupported media type and on invalid data", async () => {
    await assert.rejects(
      collect(
        // @ts-expect-error: testing an invalid value
        ReadableStream.from(oggChunks()).pipeThrough(createFixerStream({ mediaType: "wav" })),
      ),
      /Unsupported media type: 'wav'/,
    );
    const [first, second] = recordings["webm (chromium-audio)"];
    const invalid = new Uint8Array([0, 0, 0, 0, 0, 0]);
    await assert.rejects(
      collect(ReadableStream.from([first, second, invalid]).pipeThrough(createFixerStream())),
      { name: "WebMDecodeError" },
    );
  });

  it("propagates the errors of the source and cancels the source on errors", async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oggChunks()[0]);
        controller.error(new Error("recorder failed"));
      },
    });
    await assert.rejects(collect(source.pipeThrough(createFixerStream())), /recorder failed/);

    let cancelReason: unknown;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    await assert.rejects(collect(endless.pipeThrough(createFixerStream())), /mediaType/);
    assert.match(String(cancelReason), /mediaType/);
  });

  it("applies backpressure: chunks are only processed when the outputs are read", async () => {
    const chunks = recordings["webm (firefox-audio)"];
    const stream = createFixerStream();
    const writer = stream.writable.getWriter();
    const writes = chunks.map((chunk) => writer.write(chunk));
    await delay(10);
    // Nothing is read: the writable side is full, its ready promise is pending
    assert.ok((writer.desiredSize ?? 0) < 0, `desiredSize ${writer.desiredSize}`);
    let ready = false;
    void writer.ready.then(() => {
      ready = true;
    });
    await delay(10);
    assert.equal(ready, false);

    const reader = stream.readable.getReader();
    const outputs: Uint8Array[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      outputs.push(value as Uint8Array);
    }
    await Promise.all(writes);
    await writer.close();
    assert.equal((await reader.read()).done, true);
    assertSameOutputs(outputs, expectedOutputs(chunks));
  });

  it("works with a slow consumer (pipeTo)", async () => {
    const chunks = recordings.mp4;
    const outputs: Uint8Array[] = [];
    await ReadableStream.from(chunks)
      .pipeThrough(createFixerStream())
      .pipeTo(
        new WritableStream({
          async write(output) {
            await delay(2);
            outputs.push(output);
          },
        }),
      );
    assertSameOutputs(outputs, expectedOutputs(chunks));
  });

  it("each stream has its own fixer", async () => {
    const ogg = oggChunks();
    const webm = recordings["webm (chromium-av)"];
    const [a, b] = await Promise.all([
      collect(ReadableStream.from(ogg).pipeThrough(createFixerStream())),
      collect(ReadableStream.from(webm).pipeThrough(createFixerStream())),
    ]);
    assertSameOutputs(a, expectedOutputs(ogg));
    assertSameOutputs(b, expectedOutputs(webm));
  });
});

type Listener = (event: never) => void;

/** A fake MediaRecorder, that dispatches `dataavailable`, `stop` and `error` events. */
class FakeRecorder implements MediaRecorderLike {
  private readonly listeners = new Map<string, Set<Listener>>();

  get listenerCount(): number {
    return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      (listener as (event: unknown) => void)(event);
    }
  }

  data(blob: RecorderBlob): void {
    this.dispatch("dataavailable", { data: blob });
  }

  stop(): void {
    this.dispatch("stop", {});
  }

  fail(error?: unknown): void {
    this.dispatch("error", error === undefined ? {} : { error });
  }
}

/** A Blob with the given bytes. */
const blob = (bytes: Uint8Array | number[]): Blob => new Blob([new Uint8Array(bytes)]);

/** A blob whose content is read after `ms` milliseconds. */
const slowBlob = (data: Uint8Array, ms: number) => ({
  size: data.length,
  arrayBuffer: async () => {
    await delay(ms);
    return new Uint8Array(data).buffer;
  },
});

describe("recorderToStream", () => {
  it("emits the data of the dataavailable events, in order, and closes on stop", async () => {
    const recorder = new FakeRecorder();
    const stream = recorderToStream(recorder);
    assert.equal(recorder.listenerCount, 3);
    const chunks = recordings["webm (chromium-audio)"];
    // The first blobs are slower to read: the order of the events is kept
    chunks.forEach((chunk, i) => recorder.data(slowBlob(chunk, i < 3 ? 20 - i * 5 : 0)));
    recorder.data(blob([]));
    recorder.stop();
    const received = await collect(stream);
    assertSameOutputs(received, chunks);
    assert.ok(received.every((chunk) => chunk instanceof Uint8Array));
    assert.equal(recorder.listenerCount, 0, "listeners are removed");
  });

  it("works with real Blobs, piped through createFixerStream", async () => {
    const recorder = new FakeRecorder();
    const chunks = recordings.ogg;
    const outputs = collect(recorderToStream(recorder).pipeThrough(createFixerStream()));
    for (const chunk of chunks) {
      recorder.data(blob(chunk));
      await delay(1);
    }
    recorder.stop();
    assertSameOutputs(await outputs, expectedOutputs(chunks));
  });

  it("ignores events after stop", async () => {
    const recorder = new FakeRecorder();
    const stream = recorderToStream(recorder);
    recorder.data(blob([1, 2, 3]));
    recorder.stop();
    recorder.data(blob([4]));
    assert.deepEqual(
      (await collect(stream)).map((chunk) => [...chunk]),
      [[1, 2, 3]],
    );
  });

  it("errors on an error event", async () => {
    const recorder = new FakeRecorder();
    const stream = recorderToStream(recorder);
    recorder.data(blob([1]));
    recorder.fail(new Error("SecurityError"));
    await assert.rejects(collect(stream), /SecurityError/);
    assert.equal(recorder.listenerCount, 0);

    const other = new FakeRecorder();
    const otherStream = recorderToStream(other);
    other.fail();
    await assert.rejects(collect(otherStream), /MediaRecorder error/);
  });

  it("errors when a blob can't be read", async () => {
    const recorder = new FakeRecorder();
    const stream = recorderToStream(recorder);
    recorder.data({ size: 1, arrayBuffer: () => Promise.reject(new Error("NotReadableError")) });
    recorder.stop();
    await assert.rejects(collect(stream), /NotReadableError/);
  });

  it("stops listening when the stream is canceled", async () => {
    const recorder = new FakeRecorder();
    const stream = recorderToStream(recorder);
    await stream.cancel();
    assert.equal(recorder.listenerCount, 0);
    recorder.data(blob([1]));
  });
});

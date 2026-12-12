#!/usr/bin/env node
/**
 * Check, in real browsers, that WebM files fixed by `fix()` and `fixDuration()` report a correct
 * duration in an `<audio>` element, and that seeking works.
 *
 * This script is NOT run in CI (it needs the Playwright browsers). Run it manually, after a build:
 *
 *     pnpm --filter @ludovicm67/webm-tools run build
 *     node packages/webm-tools/test/scripts/browser-duration.ts [options]
 *
 * Options:
 * - `--record <seconds>`: duration of the extra Chromium recording (default: 30, 0 to skip);
 * - `--recording-file <file>`: save that recording to this file, or load it if the file exists
 *   (to run the browsers in parallel on the same recording);
 * - `--browsers <list>`: comma-separated list of browsers (default: `chromium,firefox,webkit`);
 * - `--only <regex>`: only the variants whose "<input> <variant>" matches;
 * - `--json <file>`: write all the results (with the details of each file) to a JSON file;
 * - `--verbose`: print the result of each file.
 *
 * Requirements: Playwright's Chromium, Firefox and WebKit
 * (`pnpm --filter @ludovicm67/media-tools-demo exec playwright install chromium firefox webkit`);
 * `@playwright/test` is resolved from the demo package, which already depends on it.
 *
 * Inputs: the MediaRecorder fixtures of `test/fixtures` (Chromium audio, Chromium audio+video,
 * Firefox audio, 3 to 4 s long) and, with `--record <seconds>` (default: 30, 0 to skip), a longer
 * recording made by Chromium's MediaRecorder from the fake microphone (1 s timeslice).
 *
 * Variants, for each input:
 * - `raw`: the whole recording as MediaRecorder produced it (`new Blob(chunks)`);
 * - `fixDuration (no cues)`: `fixDuration(file, { cues: false })`: Duration, known sizes;
 * - `fixDuration`: `fixDuration(file)`: Duration, known sizes and Cues;
 * - `fixDuration, unknown Segment size`: same, with the Segment size set back to "unknown";
 * - `fix() chain, no duration, no cues`: every output of
 *   `prev = fix(prev, next, { duration: false, cues: false })` (what `fix` did before);
 * - `fix() chain, no cues`: same, with `{ cues: false }` (Duration only);
 * - `fix() chain`: every output of `prev = fix(prev, next)` (Duration and Cues, the default).
 *
 * Each file is loaded in an `<audio>` element from a blob: URL, and from an HTTP server that
 * supports range requests. The script reports the `duration` (after `loadedmetadata`), the
 * `seekable` ranges, and whether seeking to 60% of the expected duration works (`seeked` fired,
 * `currentTime` is where it was set, and playback goes on from there).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { decode, fix, fixDuration } from "../../dist/index.js";

const require = createRequire(new URL("../../../media-tools-demo/package.json", import.meta.url));
const { chromium, firefox, webkit } = require("@playwright/test");

const { values: args } = parseArgs({
  options: {
    record: { type: "string", default: "30" },
    json: { type: "string" },
    only: { type: "string" },
    "recording-file": { type: "string" },
    verbose: { type: "boolean", default: false },
    browsers: { type: "string", default: "chromium,firefox,webkit" },
  },
});
const recordSeconds = Number(args.record);

const fixturesDir = new URL("../fixtures/", import.meta.url);

/** Files served by the HTTP server, by name. */
const files = new Map<string, Uint8Array>();

const page = `<!doctype html>
<html><body><script>
window.record = async (durationMs) => {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
  const chunks = [];
  recorder.addEventListener("dataavailable", (e) => chunks.push(e.data));
  const stopped = new Promise((resolve) => recorder.addEventListener("stop", resolve));
  recorder.start(1000);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  recorder.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  const buffers = await Promise.all(chunks.map((c) => c.arrayBuffer()));
  return buffers.map((b) => btoa(Array.from(new Uint8Array(b), (x) => String.fromCharCode(x)).join("")));
};

const once = (target, events, timeout) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => done("timeout"), timeout);
    const done = (name) => {
      clearTimeout(timer);
      for (const event of events) target.removeEventListener(event, handlers[event]);
      resolve(name);
    };
    const handlers = {};
    for (const event of events) {
      handlers[event] = () => done(event);
      target.addEventListener(event, handlers[event]);
    }
  });

window.probe = async ({ url, expected }) => {
  const audio = document.createElement("audio");
  audio.preload = "auto";
  audio.muted = true;
  document.body.append(audio);
  try {
    const loaded = once(audio, ["loadedmetadata", "error"], 10000);
    audio.src = url;
    if ((await loaded) !== "loadedmetadata") {
      return { error: audio.error ? audio.error.code + " " + audio.error.message : "timeout" };
    }
    const duration = audio.duration;
    const ranges = (r) => Array.from({ length: r.length }, (_, i) => [r.start(i), r.end(i)]);
    // Wait until the whole file is buffered (or 3 s), so that the seekable ranges are final
    const start = performance.now();
    while (audio.readyState < 4 && performance.now() - start < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const seekable = ranges(audio.seekable);
    const target = Math.round(expected * 0.6 * 1000) / 1000;
    const seeked = once(audio, ["seeked", "error"], 5000);
    audio.currentTime = target;
    const seekEvent = await seeked;
    const afterSeek = audio.currentTime;
    // Playback goes on from the seek position
    let played = null;
    try {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("play() timeout")), 3000));
      await Promise.race([audio.play(), timeout]);
      await new Promise((resolve) => setTimeout(resolve, 400));
      played = audio.currentTime;
    } catch (error) {
      played = String(error);
    }
    audio.pause();
    return { duration: String(duration), seekable, target, seekEvent, afterSeek, played };
  } finally {
    audio.removeAttribute("src");
    audio.load();
    audio.remove();
  }
};

window.probeBlob = async ({ base64, expected }) => {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "audio/webm" }));
  try {
    return await window.probe({ url, expected });
  } finally {
    URL.revokeObjectURL(url);
  }
};
</script></body></html>`;

/**
 * Serve the test page, and the files with range requests support.
 *
 * @param req Request.
 * @param res Response.
 */
const handle = (req: IncomingMessage, res: ServerResponse): void => {
  const name = decodeURIComponent((req.url ?? "/").slice(1));
  if (name === "") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page);
    return;
  }
  const file = files.get(name);
  if (file === undefined) {
    res.writeHead(404);
    res.end();
    return;
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  const headers = { "content-type": "audio/webm", "accept-ranges": "bytes" };
  if (range === null) {
    res.writeHead(200, { ...headers, "content-length": file.length });
    res.end(file);
    return;
  }
  const start = range[1] === "" ? Math.max(0, file.length - Number(range[2])) : Number(range[1]);
  const end = range[1] !== "" && range[2] !== "" ? Number(range[2]) : file.length - 1;
  if (start >= file.length || end < start) {
    res.writeHead(416, { "content-range": `bytes */${file.length}` });
    res.end();
    return;
  }
  const last = Math.min(end, file.length - 1);
  res.writeHead(206, {
    ...headers,
    "content-length": last - start + 1,
    "content-range": `bytes ${start}-${last}/${file.length}`,
  });
  res.end(file.subarray(start, last + 1));
};

const server = createServer(handle);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/**
 * Expected duration of a file, computed independently of the library: the end of the last
 * complete block (timestamp + the time since the previous block of its track), in seconds.
 *
 * @param bytes File.
 * @returns Duration in seconds.
 */
const expectedDuration = (bytes: Uint8Array): number => {
  let timecode = 0;
  let scale = 1_000_000;
  const last = new Map<number, { abs: number; gap: number }>();
  for (const [kind, tag] of decode(bytes).decoded) {
    if (kind !== "tag") {
      continue;
    }
    if (tag.name === "TimecodeScale") {
      scale = Number(tag.value);
    } else if (tag.name === "Timecode") {
      timecode = Number(tag.value);
    } else if (tag.name === "SimpleBlock" && typeof tag.value === "number") {
      const abs = timecode + tag.value;
      const previous = last.get(Number(tag.track));
      last.set(Number(tag.track), { abs, gap: previous ? abs - previous.abs : 0 });
    }
  }
  const end = Math.max(...[...last.values()].map(({ abs, gap }) => abs + gap));
  return (end * scale) / 1e9;
};

/**
 * Set the Segment size back to "unknown" (the file must have an 8-byte Segment size).
 *
 * @param bytes File.
 * @returns A modified copy.
 */
const unknownSegmentSize = (bytes: Uint8Array): Uint8Array => {
  const copy = Uint8Array.from(bytes);
  const segment = decode(copy).decoded.find(([, tag]) => tag.name === "Segment")?.[1];
  if (segment?.dataStart !== undefined && segment.dataStart - segment.start === 12) {
    copy.set([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], segment.start + 4);
  }
  return copy;
};

/**
 * Chain `fix` over the chunks.
 *
 * @param chunks Chunks.
 * @param options Options of `fix`.
 * @returns The outputs of `fix` (the first chunk is not included).
 */
const chain = (
  chunks: Uint8Array[],
  options: { duration?: boolean; cues?: boolean },
): Uint8Array[] => {
  const outputs: Uint8Array[] = [];
  let prev = chunks[0];
  for (const chunk of chunks.slice(1)) {
    prev = fix(prev, chunk, options);
    outputs.push(prev);
  }
  return outputs;
};

/**
 * Load a MediaRecorder fixture and its chunks.
 *
 * @param name Fixture name.
 * @returns The chunks.
 */
const loadChunks = (name: string): Uint8Array[] => {
  const file = new Uint8Array(readFileSync(new URL(`${name}.webm`, fixturesDir)));
  const sizes = JSON.parse(readFileSync(new URL(`${name}.chunks.json`, fixturesDir), "utf8"));
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const size of sizes as number[]) {
    chunks.push(file.subarray(offset, offset + size));
    offset += size;
  }
  return chunks;
};

const inputs: Array<{ name: string; chunks: Uint8Array[] }> = [
  "chromium-audio",
  "chromium-av",
  "firefox-audio",
].map((name) => ({ name, chunks: loadChunks(name) }));

const recordingFile = args["recording-file"];
if (recordingFile !== undefined && existsSync(recordingFile)) {
  // A recording saved by a previous run
  const saved = JSON.parse(readFileSync(recordingFile, "utf8")) as {
    name: string;
    chunks: string[];
  };
  inputs.push({
    name: saved.name,
    chunks: saved.chunks.map((b) => new Uint8Array(Buffer.from(b, "base64"))),
  });
} else if (recordSeconds > 0) {
  const browser = await chromium.launch({
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  });
  const context = await browser.newContext({ permissions: ["microphone"] });
  const tab = await context.newPage();
  await tab.goto(origin);
  console.error(`Recording ${recordSeconds} s in Chromium...`);
  const base64: string[] = await tab.evaluate(
    (ms: number) => (globalThis as unknown as { record: (ms: number) => string[] }).record(ms),
    recordSeconds * 1000,
  );
  await browser.close();
  const name = `chromium-audio-${recordSeconds}s`;
  inputs.push({ name, chunks: base64.map((b) => new Uint8Array(Buffer.from(b, "base64"))) });
  if (recordingFile !== undefined) {
    writeFileSync(recordingFile, JSON.stringify({ name, chunks: base64 }));
  }
}

interface Variant {
  input: string;
  variant: string;
  files: Uint8Array[];
}

const variants: Variant[] = inputs.flatMap(({ name, chunks }) => {
  const whole = Buffer.concat(chunks);
  return [
    { input: name, variant: "raw", files: [whole] },
    { input: name, variant: "fixDuration (no cues)", files: [fixDuration(whole, { cues: false })] },
    { input: name, variant: "fixDuration", files: [fixDuration(whole)] },
    {
      input: name,
      variant: "fixDuration, unknown Segment size",
      files: [unknownSegmentSize(fixDuration(whole))],
    },
    {
      input: name,
      variant: "fix() chain, no duration, no cues",
      files: chain(chunks, { duration: false, cues: false }),
    },
    { input: name, variant: "fix() chain, no cues", files: chain(chunks, { cues: false }) },
    { input: name, variant: "fix() chain", files: chain(chunks, {}) },
  ];
});

const only = args.only === undefined ? null : new RegExp(args.only);
const selectedVariants = variants.filter(
  ({ input, variant }) => only === null || only.test(`${input} ${variant}`),
);

interface ProbeResult {
  error?: string;
  duration?: string;
  seekable?: number[][];
  target?: number;
  seekEvent?: string;
  afterSeek?: number;
  played?: number | string | null;
}

interface Row {
  browser: string;
  source: string;
  input: string;
  variant: string;
  files: number;
  /** Files whose duration is finite and within 50 ms (+ 1 frame) of the expected one. */
  durationOk: number;
  /** Largest duration error (s), over the files with a finite duration. */
  maxError: number | null;
  /** Files with a non-empty seekable range covering the seek target. */
  seekableOk: number;
  /** Files where seeking worked and playback went on from there. */
  seekOk: number;
  errors: string[];
  details: Array<ProbeResult & { expected: number }>;
}

/**
 * Wait for a probe, or for its timeout.
 *
 * @param probe Probe.
 * @param timeout Timeout.
 * @returns The first result.
 */
const race = (probe: Promise<ProbeResult>, timeout: Promise<ProbeResult>): Promise<ProbeResult> =>
  Promise.race([probe.catch((error: unknown) => ({ error: String(error) })), timeout]);

const rows: Row[] = [];
const browsers = { chromium, firefox, webkit };
for (const [browserName, browserType] of Object.entries(browsers).filter(([name]) =>
  args.browsers.split(",").includes(name),
)) {
  let browser;
  try {
    browser = await browserType.launch();
  } catch (error) {
    console.error(`${browserName}: can't launch (${String(error).split("\n")[0]})`);
    continue;
  }
  const tab = await browser.newPage();
  await tab.goto(origin);
  for (const source of ["blob", "http"]) {
    for (const { input, variant, files: variantFiles } of selectedVariants) {
      const row: Row = {
        browser: browserName,
        source,
        input,
        variant,
        files: variantFiles.length,
        durationOk: 0,
        maxError: null,
        seekableOk: 0,
        seekOk: 0,
        errors: [],
        details: [],
      };
      for (const [index, file] of variantFiles.entries()) {
        const expected = expectedDuration(file);
        let result: ProbeResult;
        const timeout = new Promise<ProbeResult>((resolve) =>
          setTimeout(() => resolve({ error: "probe timeout" }), 30_000),
        );
        if (source === "blob") {
          result = await race(
            tab.evaluate(
              (arg: { base64: string; expected: number }) =>
                (globalThis as unknown as { probeBlob: (a: typeof arg) => ProbeResult }).probeBlob(
                  arg,
                ),
              { base64: Buffer.from(file).toString("base64"), expected },
            ),
            timeout,
          );
        } else {
          const name = `${input}-${variant}-${index}.webm`;
          files.set(name, file);
          result = await race(
            tab.evaluate(
              (arg: { url: string; expected: number }) =>
                (globalThis as unknown as { probe: (a: typeof arg) => ProbeResult }).probe(arg),
              { url: `${origin}/${encodeURIComponent(name)}`, expected },
            ),
            timeout,
          );
        }
        if (result.error === "probe timeout") {
          // Start again from a fresh page
          await tab.goto(origin);
        }
        row.details.push({ ...result, expected });
        if (args.verbose) {
          console.error(`  ${index}: ${JSON.stringify({ ...result, expected })}`);
        }
        if (result.error !== undefined) {
          row.errors.push(result.error);
          continue;
        }
        const duration = Number(result.duration);
        if (Number.isFinite(duration)) {
          const error = Math.abs(duration - expected);
          row.maxError = Math.max(row.maxError ?? 0, error);
          if (error <= 0.11) {
            row.durationOk += 1;
          }
        }
        const target = result.target ?? 0;
        if ((result.seekable ?? []).some(([start, end]) => start <= target && target <= end)) {
          row.seekableOk += 1;
        }
        const afterSeek = result.afterSeek ?? -1;
        const played = typeof result.played === "number" ? result.played : -1;
        if (
          result.seekEvent === "seeked" &&
          Math.abs(afterSeek - target) < 0.1 &&
          played >= afterSeek
        ) {
          row.seekOk += 1;
        }
      }
      rows.push(row);
      console.error(
        `${browserName} ${source} ${input} ${variant}: duration ${row.durationOk}/${row.files}, seek ${row.seekOk}/${row.files}`,
      );
    }
  }
  await browser.close();
}
server.close();

const format = (count: number, total: number): string =>
  count === total ? `yes (${total})` : count === 0 ? `no (0/${total})` : `${count}/${total}`;
console.log(
  "| browser | source | input | variant | duration ok | max error (s) | seekable | seek + play |",
);
console.log("|---|---|---|---|---|---|---|---|");
for (const row of rows) {
  console.log(
    `| ${row.browser} | ${row.source} | ${row.input} | ${row.variant} | ${format(row.durationOk, row.files)} | ${row.maxError === null ? "Infinity" : row.maxError.toFixed(3)} | ${format(row.seekableOk, row.files)} | ${format(row.seekOk, row.files)}${row.errors.length > 0 ? ` (errors: ${[...new Set(row.errors)].join(", ")})` : ""} |`,
  );
}
if (args.json !== undefined) {
  writeFileSync(args.json, JSON.stringify(rows, null, 2));
}

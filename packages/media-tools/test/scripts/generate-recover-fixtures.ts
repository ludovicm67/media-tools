/// <reference lib="dom" />
/**
 * Record the additional real-world fixtures used by the `recover` tests.
 *
 * This script is NOT run by the test suite (nor in CI): its outputs are committed.
 * Run it manually from the repository root after `pnpm install`:
 *
 *   node packages/media-tools/test/scripts/generate-recover-fixtures.ts
 *
 * Requirements: Playwright's Chromium, Firefox and WebKit
 * (`pnpm --filter @ludovicm67/media-tools-demo exec playwright install chromium firefox webkit`);
 * `@playwright/test` is resolved from the demo package. WebKit's MediaRecorder only works on macOS.
 *
 * Generated files:
 * - "header donors": the first chunk of ANOTHER recording made with the same browser and
 *   settings as the existing fixtures (the header of a recording is usually identical from one
 *   recording to the next, except for serial numbers, UIDs and dates):
 *   - `ogg-tools/test/fixtures/firefox-donor.ogg` (like `firefox-chunk-*.ogg`);
 *   - `webm-tools/test/fixtures/{chromium-audio,chromium-av,firefox-audio}-donor.webm`;
 *   - `mp4-tools/test/fixtures/webkit-donor.mp4` (like `webkit/chunk-*.mp4`);
 *   - `mp4-tools/test/fixtures/chromium-donor.mp4` (like `chromium/chunk-*.mp4`).
 * - `mp4-tools/test/fixtures/chromium/chunk-NN.mp4`: the raw chunks of a ~4 s `audio/mp4`
 *   (Opus, 32 kbit/s) recording made by Chromium's MediaRecorder with a 500 ms timeslice:
 *   `chunk-00.mp4` is `ftyp moov`, the next ones are `moof mdat` pairs.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packagesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const requireFromDemo = createRequire(join(packagesDir, "media-tools-demo/package.json"));
const { chromium, firefox, webkit } = requireFromDemo("@playwright/test");

interface Recording {
  constraints: MediaStreamConstraints;
  options: MediaRecorderOptions;
  durationMs: number;
  timesliceMs: number;
  /** Called with the non-empty raw chunks. */
  save: (chunks: Buffer[]) => void;
}

const page = `<!doctype html>
<html><body><script>
window.record = async ({ constraints, options, durationMs, timesliceMs }) => {
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const recorder = new MediaRecorder(stream, options);
  const chunks = [];
  recorder.addEventListener("dataavailable", (e) => chunks.push(e.data));
  const stopped = new Promise((resolve) => recorder.addEventListener("stop", resolve));
  recorder.start(timesliceMs);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  recorder.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  const buffers = await Promise.all(chunks.map((c) => c.arrayBuffer()));
  return buffers.map((b) => Array.from(new Uint8Array(b)));
};
</script></body></html>`;

const write = (path: string, data: Uint8Array) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  console.log(`${path.slice(packagesDir.length + 1)}: ${data.length} bytes`);
};
const saveFirstChunk = (path: string) => (chunks: Buffer[]) => {
  if (chunks.length === 0) {
    throw new Error(`No chunk recorded for ${path}`);
  }
  write(path, chunks[0]);
};

// getUserMedia needs a secure context: http://127.0.0.1 is one.
const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;

const recordAll = async (
  browserType: { launch: (options: object) => Promise<any> },
  launchOptions: object,
  contextOptions: object,
  recordings: Recording[],
) => {
  const browser = await browserType.launch({ headless: true, ...launchOptions });
  try {
    const context = await browser.newContext(contextOptions);
    const tab = await context.newPage();
    await tab.goto(`http://127.0.0.1:${port}/`);
    for (const { save, ...params } of recordings) {
      const chunks: number[][] = await tab.evaluate(
        (p: object) => (window as any).record(p),
        params,
      );
      save(chunks.filter((c) => c.length > 0).map((c) => Buffer.from(c)));
    }
  } finally {
    await browser.close();
  }
};

const webmFixtures = join(packagesDir, "webm-tools/test/fixtures");
const mp4Fixtures = join(packagesDir, "mp4-tools/test/fixtures");
const oggFixtures = join(packagesDir, "ogg-tools/test/fixtures");

try {
  await recordAll(
    chromium,
    { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
    { permissions: ["camera", "microphone"] },
    [
      {
        constraints: { audio: true },
        options: { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 24000 },
        durationMs: 1000,
        timesliceMs: 250,
        save: saveFirstChunk(join(webmFixtures, "chromium-audio-donor.webm")),
      },
      {
        constraints: { audio: true, video: { width: 64, height: 48, frameRate: 10 } },
        options: {
          mimeType: "video/webm;codecs=vp8,opus",
          audioBitsPerSecond: 16000,
          videoBitsPerSecond: 40000,
        },
        durationMs: 1000,
        timesliceMs: 250,
        save: saveFirstChunk(join(webmFixtures, "chromium-av-donor.webm")),
      },
      {
        constraints: { audio: true },
        options: { mimeType: "audio/mp4", audioBitsPerSecond: 32000 },
        durationMs: 4000,
        timesliceMs: 500,
        save: (chunks) => {
          const dir = join(mp4Fixtures, "chromium");
          rmSync(dir, { recursive: true, force: true });
          chunks.forEach((chunk, i) =>
            write(join(dir, `chunk-${String(i).padStart(2, "0")}.mp4`), chunk),
          );
        },
      },
      {
        constraints: { audio: true },
        options: { mimeType: "audio/mp4", audioBitsPerSecond: 32000 },
        durationMs: 1000,
        timesliceMs: 500,
        save: saveFirstChunk(join(mp4Fixtures, "chromium-donor.mp4")),
      },
    ],
  );
  await recordAll(
    firefox,
    {
      firefoxUserPrefs: {
        "media.navigator.streams.fake": true,
        "media.navigator.permission.disabled": true,
      },
    },
    {},
    [
      {
        constraints: { audio: true },
        options: { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 24000 },
        durationMs: 1000,
        timesliceMs: 250,
        save: saveFirstChunk(join(webmFixtures, "firefox-audio-donor.webm")),
      },
      {
        constraints: { audio: true },
        options: { mimeType: "audio/ogg;codecs=opus" },
        durationMs: 1000,
        timesliceMs: 500,
        save: saveFirstChunk(join(oggFixtures, "firefox-donor.ogg")),
      },
    ],
  );
  if (process.platform === "darwin") {
    await recordAll(webkit, {}, { permissions: ["microphone"] }, [
      {
        constraints: { audio: true },
        options: { mimeType: "audio/mp4" },
        durationMs: 2000,
        timesliceMs: 500,
        save: saveFirstChunk(join(mp4Fixtures, "webkit-donor.mp4")),
      },
    ]);
  } else {
    console.warn("Skipping the WebKit donor: WebKit's MediaRecorder only works on macOS");
  }
} finally {
  server.close();
}

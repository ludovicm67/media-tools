#!/usr/bin/env node
/**
 * Generate the real-world WebM fixtures used by the webm-tools tests.
 *
 * This script is NOT run in CI: its outputs are committed next to it.
 * Re-run it manually (from the repository root) if the fixtures need to be regenerated:
 *
 *     node packages/webm-tools/test/fixtures/generate-fixtures.mjs
 *
 * Requirements:
 * - Playwright's Chromium and Firefox
 *   (`pnpm --filter @ludovicm67/media-tools-demo exec playwright install chromium firefox`);
 *   `@playwright/test` is resolved from the demo package, which already depends on it.
 * - `ffmpeg` in the PATH (for the multi-cluster ffmpeg fixture).
 *
 * Generated files:
 * - `chromium-audio.webm`: a ~4 s Opus recording made by Chromium's MediaRecorder from the
 *   fake microphone, with a 250 ms timeslice. Unknown-size Segment and Clusters.
 * - `chromium-audio.chunks.json`: byte lengths of the raw `dataavailable` chunks of that
 *   recording (their concatenation is exactly the `.webm` file).
 * - `chromium-av.webm` / `chromium-av.chunks.json`: same, with a small VP8 video track
 *   and an Opus audio track (two tracks, several clusters starting at video keyframes).
 * - `firefox-audio.webm` / `firefox-audio.chunks.json`: an Opus recording made by Firefox's
 *   MediaRecorder (fake microphone), with a 250 ms timeslice.
 * - `ffmpeg-multicluster.webm`: a known-size Segment with SeekHead, Cues and several clusters,
 *   made by ffmpeg from a sine wave.
 */
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(currentDir, "../../../media-tools-demo/package.json"));
const { chromium, firefox } = require("@playwright/test");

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

// getUserMedia needs a secure context: http://127.0.0.1 is one.
const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

const recordings = [
  {
    name: "chromium-audio",
    constraints: { audio: true },
    options: { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 24000 },
    durationMs: 4000,
    timesliceMs: 250,
  },
  {
    name: "chromium-av",
    constraints: { audio: true, video: { width: 64, height: 48, frameRate: 10 } },
    options: {
      mimeType: "video/webm;codecs=vp8,opus",
      audioBitsPerSecond: 16000,
      videoBitsPerSecond: 40000,
    },
    durationMs: 3000,
    timesliceMs: 250,
  },
];

/**
 * Record in a browser and write the recording and its chunk sizes.
 *
 * @param {import("@playwright/test").Browser} browser Browser.
 * @param {object} contextOptions Options of the browser context.
 * @param {Array<object>} list Recordings to make.
 */
const recordAll = async (browser, contextOptions, list) => {
  try {
    const context = await browser.newContext(contextOptions);
    const tab = await context.newPage();
    await tab.goto(`http://127.0.0.1:${port}/`);
    for (const { name, ...params } of list) {
      const chunks = await tab.evaluate((p) => window.record(p), params);
      const nonEmpty = chunks.filter((c) => c.length > 0);
      const full = Buffer.concat(nonEmpty.map((c) => Buffer.from(c)));
      await writeFile(join(currentDir, `${name}.webm`), full);
      await writeFile(
        join(currentDir, `${name}.chunks.json`),
        `${JSON.stringify(nonEmpty.map((c) => c.length))}\n`,
      );
      console.log(`${name}: ${full.length} bytes in ${nonEmpty.length} chunks`);
    }
  } finally {
    await browser.close();
  }
};

try {
  await recordAll(
    await chromium.launch({
      headless: true,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    }),
    { permissions: ["camera", "microphone"] },
    recordings,
  );
  await recordAll(
    await firefox.launch({
      headless: true,
      firefoxUserPrefs: {
        "media.navigator.streams.fake": true,
        "media.navigator.permission.disabled": true,
      },
    }),
    {},
    [
      {
        name: "firefox-audio",
        constraints: { audio: true },
        options: { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 24000 },
        durationMs: 3000,
        timesliceMs: 250,
      },
    ],
  );
} finally {
  server.close();
}

// A "classic" muxed file: known sizes, SeekHead, Cues and several clusters.
execFileSync(
  "ffmpeg",
  [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=3",
    "-c:a",
    "libopus",
    "-b:a",
    "16k",
    "-cluster_time_limit",
    "500",
    "-fflags",
    "+bitexact",
    join(currentDir, "ffmpeg-multicluster.webm"),
  ],
  { stdio: "inherit" },
);
console.log("ffmpeg-multicluster.webm written");

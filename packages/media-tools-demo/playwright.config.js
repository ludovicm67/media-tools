// @ts-check
import net from "node:net";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * Ask the OS for a currently-free TCP port.
 *
 * @returns {Promise<number>} An available port number.
 */
const getFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });

// The config is evaluated by the runner and again by each worker process:
// pick the ports and records directory once (in the runner), and let the
// workers inherit them through the environment.
process.env.E2E_VITE_PORT ||= String(await getFreePort());
process.env.E2E_BACKEND_PORT ||= String(await getFreePort());
process.env.E2E_RECORDS_DIR ||= join(import.meta.dirname, ".e2e-records");

const vitePort = process.env.E2E_VITE_PORT;
const backendPort = process.env.E2E_BACKEND_PORT;
const recordsDir = process.env.E2E_RECORDS_DIR;
const isCI = Boolean(process.env.CI);

const chromiumFakeMedia = {
  ...devices["Desktop Chrome"],
  permissions: ["microphone"],
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
};

const firefoxFakeMedia = {
  ...devices["Desktop Firefox"],
  launchOptions: {
    firefoxUserPrefs: {
      "media.navigator.streams.fake": true,
      "media.navigator.permission.disabled": true,
    },
  },
};

const webkitMicrophone = {
  ...devices["Desktop Safari"],
  permissions: ["microphone"],
};

// Playwright's WebKit exposes mock capture devices, but its Linux builds do
// not support MediaRecorder: recording with WebKit only works on macOS
// (`webkit-mp4-recording`, unless explicitly requested with E2E_WEBKIT=1).
const enableWebkitRecording = process.env.E2E_WEBKIT
  ? process.env.E2E_WEBKIT === "1"
  : process.platform === "darwin";

/**
 * @typedef {{
 *   format: "webm" | "ogg" | "mp4",
 *   chunking?: "timeslice" | "requestData",
 *   replay?: { mimeType: string, chunksDir: string, interval: number },
 * }} TestOptions
 */

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: isCI,
  retries: 0,
  timeout: 60_000,
  reporter: isCI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: `https://localhost:${vitePort}`,
    ignoreHTTPSErrors: true,
    trace: "retain-on-failure",
  },
  projects: /** @type {import("@playwright/test").Project<TestOptions>[]} */ ([
    {
      name: "backend",
      testMatch: "backend.spec.js",
    },
    {
      name: "chromium-webm",
      testMatch: "recording.spec.js",
      use: { ...chromiumFakeMedia, format: "webm" },
    },
    {
      // Chunks produced with `MediaRecorder.requestData()` instead of a timeslice
      name: "chromium-webm-requestdata",
      testMatch: "recording.spec.js",
      use: { ...chromiumFakeMedia, format: "webm", chunking: "requestData" },
    },
    {
      // Chromium records MP4 (Opus) too: this covers MP4 where WebKit can't.
      name: "chromium-mp4",
      testMatch: "recording.spec.js",
      use: { ...chromiumFakeMedia, format: "mp4" },
    },
    {
      name: "firefox-ogg",
      testMatch: "recording.spec.js",
      use: { ...firefoxFakeMedia, format: "ogg" },
    },
    {
      name: "firefox-webm",
      testMatch: "recording.spec.js",
      use: { ...firefoxFakeMedia, format: "webm" },
    },
    {
      // Runs everywhere (Linux included): a stand-in MediaRecorder replays the
      // chunks of a real WebKit recording (the mp4-tools fixtures); the rest
      // (demo, fix, uploads, backend, decoding by WebKit, recover) is real.
      name: "webkit-mp4",
      testMatch: "recording.spec.js",
      use: {
        ...webkitMicrophone,
        format: "mp4",
        replay: {
          mimeType: "audio/mp4",
          chunksDir: join(import.meta.dirname, "../mp4-tools/test/fixtures/webkit"),
          // Recorded with `start(500)` (see mp4-tools/test/fixtures/generate.mjs)
          interval: 500,
        },
      },
    },
    ...(enableWebkitRecording
      ? [
          {
            // Records with WebKit's MediaRecorder (macOS only)
            name: "webkit-mp4-recording",
            testMatch: "recording.spec.js",
            use: { ...webkitMicrophone, format: "mp4" },
          },
        ]
      : []),
  ]),
  webServer: [
    {
      command: "node server.js",
      url: `http://127.0.0.1:${backendPort}/healthz`,
      env: {
        HOST: "127.0.0.1",
        BACKEND_PORT: backendPort,
        RECORDS_DIR: recordsDir,
      },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // Serve a production build: avoids vite's dependency optimizer
      // reloading the page while parallel tests are running.
      command: "pnpm run build --logLevel warn && pnpm run preview",
      url: `https://localhost:${vitePort}/`,
      ignoreHTTPSErrors: true,
      env: {
        VITE_PORT: vitePort,
        BACKEND_PORT: backendPort,
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});

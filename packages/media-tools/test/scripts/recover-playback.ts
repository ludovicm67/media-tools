/// <reference lib="dom" />
/**
 * Manual check (not run by the test suite nor in CI): play the outputs of `recover` in Chromium,
 * Firefox and WebKit (Playwright), and check that `decodeAudioData` succeeds with the expected
 * duration and that `<audio>` plays them to the end.
 *
 * The inputs are the raw chunks of the real recordings committed as fixtures, except the first
 * one (which holds the header), and slices of the recordings cut at arbitrary offsets (the
 * middle of each recording). Each one is recovered twice: with a synthesized header, and with
 * the header of another recording made with the same browser ("donor").
 *
 * Run from the repository root after `pnpm run build`:
 *
 *   node packages/media-tools/test/scripts/recover-playback.ts [--verbose]
 *
 * Requires the Playwright browsers:
 * `pnpm --filter @ludovicm67/media-tools-demo exec playwright install chromium firefox webkit`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { recover, type RecoverHints } from "../../dist/index.js";

const packagesDir = new URL("../../../", import.meta.url).pathname;
const requireFromDemo = createRequire(join(packagesDir, "media-tools-demo/package.json"));
const { chromium, firefox, webkit } = requireFromDemo("@playwright/test");
const verbose = process.argv.includes("--verbose");

const read = (path: string): Buffer => readFileSync(join(packagesDir, path));

interface Recording {
  format: string;
  mime: string;
  chunks: Buffer[];
  donor: Buffer;
  hints?: RecoverHints;
}

const webmRecording = (name: string): Recording => {
  const file = read(`webm-tools/test/fixtures/${name}.webm`);
  const sizes = JSON.parse(
    readFileSync(join(packagesDir, `webm-tools/test/fixtures/${name}.chunks.json`), "utf8"),
  ) as number[];
  let offset = 0;
  const chunks = sizes.map((size) => file.subarray(offset, (offset += size)));
  return {
    format: `webm (${name})`,
    mime: "audio/webm",
    chunks,
    donor: read(`webm-tools/test/fixtures/${name}-donor.webm`),
  };
};

const mp4Recording = (browser: string, hints?: RecoverHints): Recording => {
  const dir = `mp4-tools/test/fixtures/${browser}`;
  const names = readdirSync(join(packagesDir, dir))
    .filter((name) => name.startsWith("chunk-"))
    .sort();
  return {
    format: `mp4 (${browser})`,
    mime: "audio/mp4",
    chunks: names.map((name) => read(`${dir}/${name}`)),
    donor: read(`${dir}-donor.mp4`),
    hints,
  };
};

const recordings: Recording[] = [
  {
    format: "ogg (firefox)",
    mime: "audio/ogg",
    chunks: [0, 1, 2, 3, 4].map((i) => read(`ogg-tools/test/fixtures/firefox-chunk-0${i}.ogg`)),
    donor: read("ogg-tools/test/fixtures/firefox-donor.ogg"),
  },
  webmRecording("chromium-audio"),
  webmRecording("chromium-av"),
  webmRecording("firefox-audio"),
  mp4Recording("chromium"),
  // The AAC sampling rate can not be read from the data: this recording is 44.1 kHz.
  mp4Recording("webkit", { sampleRate: 44100 }),
];

interface Case {
  recording: Recording;
  mode: "synthesized" | "donor";
  input: string;
  name: string;
  data: Buffer;
  expected: number;
}

const files = new Map<string, { data: Buffer; mime: string }>();
const cases: Case[] = [];
const baselines = new Map<Recording, string>();
for (const recording of recordings) {
  const full = Buffer.concat(recording.chunks);
  const id = recording.format.replace(/\W+/g, "-");
  baselines.set(recording, `${id}-full`);
  files.set(`${id}-full`, { data: full, mime: recording.mime });
  // Every chunk but the first, and the middle third of the recording cut at arbitrary offsets.
  const inputs: [string, Buffer][] = recording.chunks
    .slice(1)
    .map((chunk, i) => [`chunk ${i + 1}`, chunk] as [string, Buffer]);
  const third = Math.floor(full.length / 3);
  inputs.push(["middle slice", full.subarray(third + 7, 2 * third + 13)]);
  for (const [input, chunk] of inputs) {
    for (const mode of ["synthesized", "donor"] as const) {
      let result;
      try {
        result = recover(chunk, {
          hints: recording.hints,
          ...(mode === "donor" ? { header: recording.donor } : {}),
        });
      } catch (error) {
        if (verbose) {
          console.log(`${recording.format} ${input} (${mode}): ${(error as Error).message}`);
        }
        continue; // e.g. a chunk with only the init segment
      }
      const name = `${id}-${input.replace(/\W+/g, "-")}-${mode}`;
      files.set(name, { data: result.data, mime: recording.mime });
      cases.push({
        recording,
        mode,
        input,
        name,
        data: result.data,
        expected: result.report.duration,
      });
    }
  }
}

const server = createServer((request, response) => {
  const file = files.get((request.url ?? "/").slice(1));
  response.writeHead(200, {
    "content-type": file ? file.mime : "text/html",
    ...(file ? { "content-length": file.data.length } : {}),
  });
  response.end(file ? file.data : "<!doctype html><title>playback</title>");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

interface Outcome {
  decoded: number;
  played: number;
  error?: string;
}

const check = async (page: any, name: string): Promise<Outcome> =>
  page.evaluate(async (fileName: string) => {
    const buffer = await (await fetch(`/${fileName}`)).arrayBuffer();
    let decoded = -1;
    let error: string | undefined;
    try {
      const context = new OfflineAudioContext(1, 48000, 48000);
      decoded = (await context.decodeAudioData(buffer)).duration;
    } catch (e) {
      error = String(e);
    }
    const audio = new Audio();
    audio.muted = true;
    const played = await new Promise<number>((resolve) => {
      const timeout = setTimeout(() => resolve(-1), 15_000);
      audio.onerror = () => resolve(-1);
      audio.onloadedmetadata = () => {
        audio.playbackRate = 4;
        audio.play().catch(() => resolve(-1));
      };
      audio.onended = () => {
        clearTimeout(timeout);
        resolve(audio.currentTime);
      };
      audio.src = `/${fileName}`;
    });
    // Release the media resources (WebKit fails randomly when too many are kept alive).
    audio.removeAttribute("src");
    audio.load();
    return { decoded, played, error };
  }, name);

type Row = { ok: number; total: number; worst: number; examples: string[] };
const table = new Map<string, Row>();
const baselineResults = new Map<string, Outcome>();
for (const [browserName, browserType] of [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
] as const) {
  const browser = await browserType.launch({
    args: browserName === "chromium" ? ["--autoplay-policy=no-user-gesture-required"] : [],
    firefoxUserPrefs: browserName === "firefox" ? { "media.autoplay.default": 0 } : undefined,
  });
  const page = await browser.newPage();
  await page.goto(url);
  for (const [recording, name] of baselines) {
    baselineResults.set(`${browserName} ${recording.format}`, await check(page, name));
  }
  for (const c of cases) {
    let outcome = await check(page, c.name);
    if (outcome.played <= 0 || outcome.decoded <= 0) {
      outcome = await check(page, c.name); // retry once: <audio> is a bit flaky in WebKit
    }
    const key = `${c.recording.format}|${browserName}|${c.mode}`;
    const row = table.get(key) ?? { ok: 0, total: 0, worst: 0, examples: [] };
    // decodeAudioData and <audio> both work, with a duration close to the recovered packets
    // (codec delay, pre-skip and end trimming are allowed for).
    const difference = Math.abs(outcome.decoded - c.expected);
    const ok = outcome.decoded > 0 && outcome.played > 0 && difference < 0.1;
    row.total++;
    row.ok += ok ? 1 : 0;
    row.worst = Math.max(row.worst, outcome.decoded > 0 ? difference : 0);
    if (!ok || verbose) {
      row.examples.push(
        `${c.input}: decoded ${outcome.decoded.toFixed(3)} s, played ${outcome.played.toFixed(3)} s, expected ${c.expected.toFixed(3)} s${outcome.error ? ` (${outcome.error})` : ""}`,
      );
    }
    table.set(key, row);
  }
  await browser.close();
}
server.close();

console.log(
  "\n| format | browser | header | full recording | playable | max duration difference |",
);
console.log("| --- | --- | --- | --- | --- | --- |");
for (const [key, row] of table) {
  const [format, browserName, mode] = key.split("|");
  const baseline = baselineResults.get(`${browserName} ${format}`);
  const baselineText =
    baseline && baseline.decoded > 0 && baseline.played > 0
      ? `ok (${baseline.decoded.toFixed(2)} s)`
      : `not playable${baseline?.error ? ` (${baseline.error.slice(0, 40)})` : ""}`;
  console.log(
    `| ${format} | ${browserName} | ${mode} | ${baselineText} | ${row.ok}/${row.total} | ${row.worst.toFixed(3)} s |`,
  );
}
for (const [key, row] of table) {
  if (row.examples.length > 0) {
    console.log(`\n${key.replaceAll("|", " / ")}:\n  ${row.examples.join("\n  ")}`);
  }
}

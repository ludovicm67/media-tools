/**
 * The emitted type declarations:
 * - the main entry point works without the DOM library and without @types/node;
 * - the `stream` entry point needs the global WHATWG streams types, from the DOM library or from
 *   @types/node, but not the DOM types of `MediaRecorder` (a real `MediaRecorder` is accepted).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const packageDir = join(import.meta.dirname, "..");
// In the package, so that `@ludovicm67/media-tools` resolves to itself (through `exports`)
const dir = mkdtempSync(join(packageDir, "test/.types-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const typecheck = (name: string, source: string, lib: string[], types: string[]) => {
  const project = join(dir, name);
  mkdirSync(project);
  writeFileSync(join(project, "consumer.ts"), source);
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        skipLibCheck: false,
        types,
        lib,
        target: "es2022",
        module: "nodenext",
        moduleResolution: "nodenext",
      },
      files: ["consumer.ts"],
    }),
  );
  const result = spawnSync(join(packageDir, "node_modules/.bin/tsc"), ["-p", project], {
    cwd: project,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

const MAIN = `import { Buffer, createFixer, merge, utils, type MergeOptions } from "@ludovicm67/media-tools";
const options: MergeOptions = { onWarning: (message: string) => void message };
const merged: Buffer = merge([createFixer().push(new Uint8Array(8))], options);
const converted: Promise<Buffer> = utils.blobToBuffer({ arrayBuffer: async () => new ArrayBuffer(8) });
void merged;
void converted;
`;

const STREAM = `import { createFixerStream, recorderToStream, type FixedChunk, type MediaRecorderLike } from "@ludovicm67/media-tools/stream";
const bytes: TransformStream<Uint8Array, Uint8Array> = createFixerStream({ mediaType: "webm" });
const objects: TransformStream<Uint8Array, FixedChunk> = createFixerStream({ objectMode: true });
declare const recorder: MediaRecorderLike;
const output: ReadableStream<Uint8Array> = recorderToStream(recorder).pipeThrough(bytes);
void objects;
void output;
`;

const DOM = `import { createFixerStream, recorderToStream } from "@ludovicm67/media-tools/stream";
declare const media: MediaStream;
const recorder = new MediaRecorder(media);
const files: ReadableStream<Uint8Array> = recorderToStream(recorder).pipeThrough(createFixerStream());
void files;
`;

describe("type declarations", { timeout: 120_000 }, () => {
  it("main entry point: no DOM library, no @types/node", () => {
    const { status, output } = typecheck("main", MAIN, ["es2022"], []);
    assert.equal(status, 0, output);
  });

  it("stream entry point: with @types/node, without the DOM library", () => {
    const { status, output } = typecheck("stream-node", STREAM, ["es2022"], ["node"]);
    assert.equal(status, 0, output);
  });

  it("stream entry point: with the DOM library, a MediaRecorder is accepted", () => {
    const { status, output } = typecheck("stream-dom", DOM, ["es2022", "dom"], []);
    assert.equal(status, 0, output);
  });

  it("stream entry point: needs the global streams types (DOM or @types/node)", () => {
    const { status, output } = typecheck("stream-none", STREAM, ["es2022"], []);
    assert.notEqual(status, 0);
    assert.match(output, /Cannot find name 'TransformStream'/);
    assert.doesNotMatch(output, /MediaRecorder|Blob/);
  });
});

describe("package exports", () => {
  it("exposes the main and the stream entry points, and keeps deep imports working", async () => {
    const main = await import("@ludovicm67/media-tools");
    const stream = await import("@ludovicm67/media-tools/stream");
    const deep = await import("@ludovicm67/media-tools/dist/index.js");
    assert.equal(typeof main.merge, "function");
    assert.equal(typeof stream.createFixerStream, "function");
    assert.equal(typeof stream.recorderToStream, "function");
    assert.equal(deep.createFixer, main.createFixer);
    const pkg = await import("@ludovicm67/media-tools/package.json", { with: { type: "json" } });
    assert.equal(pkg.default.name, "@ludovicm67/media-tools");
  });
});

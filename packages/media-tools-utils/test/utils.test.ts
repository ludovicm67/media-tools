import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Buffer, blobToArrayBuffer, blobToBuffer, utils } from "../dist/index.js";

describe("blobToBuffer", () => {
  it("returns the content of a Blob as a Buffer", async () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const buffer = await blobToBuffer(new Blob([bytes, bytes]));
    assert.ok(Buffer.isBuffer(buffer));
    assert.deepEqual([...buffer], [...bytes, ...bytes]);
  });

  it("returns an empty Buffer for an empty Blob", async () => {
    const buffer = await blobToBuffer(new Blob([]));
    assert.ok(Buffer.isBuffer(buffer));
    assert.equal(buffer.length, 0);
  });

  it("accepts anything with an arrayBuffer method (File, Response, …)", async () => {
    const file = new File([new TextEncoder().encode("hello")], "hello.txt");
    assert.equal((await blobToBuffer(file)).toString(), "hello");
    const response = new Response("world");
    assert.equal((await blobToBuffer(response)).toString(), "world");
  });

  it("propagates errors", async () => {
    const failing = { arrayBuffer: () => Promise.reject(new Error("unreadable")) };
    await assert.rejects(blobToBuffer(failing), /unreadable/);
  });

  it("is exposed in utils", () => {
    assert.equal(utils.blobToBuffer, blobToBuffer);
  });
});

describe("blobToArrayBuffer (deprecated)", () => {
  it("is an alias of blobToBuffer", async () => {
    assert.equal(blobToArrayBuffer, blobToBuffer);
    assert.equal(utils.blobToArrayBuffer, blobToBuffer);
    const buffer = await utils.blobToArrayBuffer(new Blob(["abc"]));
    assert.ok(Buffer.isBuffer(buffer));
    assert.equal(buffer.toString(), "abc");
  });
});

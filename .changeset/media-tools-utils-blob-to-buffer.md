---
"@ludovicm67/media-tools-utils": minor
---

Add `utils.blobToBuffer` (also exported as `blobToBuffer`), which accepts anything with an `arrayBuffer()` method (a `Blob`, a `File`, a `Response`…), so that the typings don't need the DOM library. `blobToArrayBuffer` is deprecated: it is now an alias of `blobToBuffer` (despite its name, it always returned a `Buffer`).

---
"@ludovicm67/ogg-tools": minor
---

`fix`, `merge`, `parse` and `buildFile` accept any `Uint8Array` (not only Buffers), like `mp4-tools` and `webm-tools`; they still return Buffers. New `OGGPageInput` and `OGGParsedFileInput` types describe the widened `buildFile` parameters.

---
"@ludovicm67/media-tools": minor
---

Add `createFixer()`, a stateful fixer to push the raw chunks of a recording in order and get, for each of them, a file playable on its own (it uses `mp4.createFixer()` for MP4, so that MP4 outputs contain no incomplete box), and `detectMediaType()`, to detect the media type from the first bytes of a file.

`fix()` now detects the media type from the previous chunk when the `mediaType` option is not set (it used to throw), and accepts any `Uint8Array`.

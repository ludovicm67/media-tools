---
"@ludovicm67/media-tools": minor
---

Add `recover(chunk, { mediaType?, hints?, header?, debug? })`, to make a chunk playable without the first chunk of the recording (it uses the `recover` function of each format), and `sniffMediaType(data)`, to detect the media type of data without a header (Ogg pages, WebM Clusters or blocks, MP4 `moof` boxes…). `detectMediaType(data, { headerless: true })` uses it when there is no header.

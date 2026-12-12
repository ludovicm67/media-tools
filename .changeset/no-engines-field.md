---
"@ludovicm67/media-tools": patch
"@ludovicm67/media-tools-utils": patch
"@ludovicm67/mp4-tools": patch
"@ludovicm67/ogg-tools": patch
"@ludovicm67/webm-tools": patch
---

Do not declare an `engines` field in `package.json`: the packages no longer claim support for Node.js versions that are not tested (CI runs the current Node.js LTS).

# Contributing

## Setup

Requirements:

- Node.js (current LTS)
- [pnpm](https://pnpm.io/): the version is pinned (with its integrity hash) in the `packageManager` field of `package.json`; with [Corepack](https://github.com/nodejs/corepack) enabled, `pnpm` automatically uses it

```sh
pnpm install
pnpm run build # builds all packages, in dependency order
```

Only use pnpm in this repository: `package-lock.json` is ignored, and `pnpm-lock.yaml` must stay the only lockfile.
Unlike npm, pnpm records the platform-specific binaries of every platform (TypeScript 7, oxc, rolldown), so the lockfile can be regenerated on any machine.

To upgrade pnpm itself, run `corepack use pnpm@<version>`, so that the integrity hash is updated as well.

## Repository layout

- `packages/media-tools-utils`: common utils (`Buffer` that works in browsers and Node.js, …)
- `packages/webm-tools`, `packages/ogg-tools`, `packages/mp4-tools`: one library (and CLI) per format
- `packages/media-tools`: the main package, re-exporting the others with a single API for all formats
- `packages/media-tools-demo`: a private demo app, also used by the end-to-end tests

Internal dependencies use the `workspace:^` protocol: pnpm links the local packages, and replaces it with the actual version range when publishing.

## Code style

The code is formatted with [oxfmt](https://oxc.rs/docs/guide/usage/formatter) and linted with [oxlint](https://oxc.rs/docs/guide/usage/linter):

```sh
pnpm format       # format all files
pnpm format:check # check the formatting (CI)
pnpm lint         # lint all files
```

A pre-commit hook (husky + lint-staged) formats and lints the staged files.

The sources, the tests and the demo are type-checked with TypeScript (the tests import the built packages, so build first):

```sh
pnpm run build
pnpm typecheck
```

Test files are only allowed to use erasable TypeScript syntax (`erasableSyntaxOnly`), since Node.js runs them by stripping the types.

## Tests

```sh
pnpm test # builds all packages, then runs the tests of every package
```

### Library tests

Each library has a [`node:test`](https://nodejs.org/api/test.html) suite in its `test/` folder, written in TypeScript (run by Node.js type stripping, so only erasable syntax can be used) and importing the built package (`../dist/index.js`):

```sh
pnpm run build
pnpm --filter @ludovicm67/webm-tools test
# or, from a package folder
node --test "test/**/*.test.ts"
```

To also measure the coverage of the built library code (CI fails if it drops below the thresholds set in each package's `test:coverage` script):

```sh
pnpm test:coverage
```

The tests include unit tests built from crafted data, property tests that split real recordings at many offsets and check that no frame is lost or duplicated, and robustness tests with malformed and random inputs.
Some tests use `ffprobe`/`mkvinfo` to validate outputs when they are installed, and are skipped otherwise.

### Fixtures

The real recordings used by the tests are committed in each package's `test/fixtures/` folder, next to the script that generated them.
The scripts are not run in CI: run them manually, from the root of the repository, only when the fixtures need to be regenerated (they record with Playwright's browsers and need `ffmpeg`):

```sh
pnpm --filter @ludovicm67/media-tools-demo exec playwright install chromium firefox webkit

node packages/webm-tools/test/fixtures/generate-fixtures.mjs
node packages/ogg-tools/test/fixtures/generate-fixtures.ts
node packages/mp4-tools/test/fixtures/generate.mjs
```

The packages ignore media files (`*.webm`, `*.ogg`, `*.mp4`) except in `test/fixtures/`: make sure new fixtures are committed (`git status --ignored`).

### End-to-end tests

The demo has [Playwright](https://playwright.dev/) tests that record audio through the demo page with a fake microphone, in each browser and format, and check the files stored by the backend (structure, timing, and that each fixed chunk can be decoded on its own by the browser that recorded it):

```sh
pnpm --filter @ludovicm67/media-tools-demo exec playwright install chromium firefox webkit
pnpm --filter @ludovicm67/media-tools-demo test
pnpm --filter @ludovicm67/media-tools-demo test --project firefox-ogg # a single project
```

Playwright's WebKit can only record (`MediaRecorder`) on macOS: the `webkit-mp4` project replays a real WebKit recording instead, so it runs everywhere (in CI, on Linux), and `webkit-mp4-recording` records with WebKit, only on macOS (in CI, every week and on demand, in the "WebKit recording" workflow).
See the [demo README](./packages/media-tools-demo/README.md#tests) for the list of projects and options.

## Changesets and releases

Versions and changelogs are managed with [Changesets](https://github.com/changesets/changesets).
For any change to a published package, add a changeset describing it for users:

```sh
pnpm changeset
```

Use `patch` for fixes, `minor` for new features (new exports, options, commands), and `major` for breaking changes.
The demo is private and ignored by Changesets.

When changes with changesets are merged into `main`, the release workflow opens (or updates) a "Merge to release" pull request that bumps the versions and updates the changelogs.
Merging that pull request publishes the packages to npm, using [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no npm token is stored in the repository).

## Continuous integration

The `Run Tests` workflow runs the linter and formatter checks, the type-checks, the library tests with coverage (summarized in the job summary), a build check, and the end-to-end tests: one job per browser/format project, in parallel, with cached Playwright browsers.
It runs for every pushed branch and for pull requests from forks. Actions are pinned by commit SHA, and Dependabot keeps them up to date.

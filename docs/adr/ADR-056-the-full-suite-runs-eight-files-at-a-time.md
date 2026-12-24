---
id: ADR-056
title: "The Full Suite Runs Eight Files at a Time"
status: accepted
date: 2026-12-24
superseded_by: null
issues: [AGYSWM-280, AGYSWM-244]
scope: [tests/helpers.mjs, CONTRIBUTING.md, README.md, .agents/rules/ignis-project.md, .github/workflows/ci.yml]
---

# ADR-056: The Full Suite Runs Eight Files at a Time

## Context
By default `node --test` runs one test file less than the number of processors at a time. On an i9-14900K with 32 threads that is 31 files. The maintainer's report was: *"só falta morrer"* (roughly, "it's one step from dying"). With 8 files at a time: *"nem to sentindo dessa vez"* ("I don't even feel it this time").

Both runs were recorded on 2026-12-23, once each. The second had 4% more tests.

| | Default (up to 31 files) | 8 files |
|---|---|---|
| Time of the suite | 111 s | 128 s |
| Processor use, 95th percentile / most | 85% / 94% | 53% / 73% |
| Start of a small program, 95th percentile | about 140 ms | 45 ms |
| New processes per second, 95th percentile | 256 | 179 |

About half of the new processes were console hosts. Windows makes one for each program that is started with `windowsHide: true`.

## Decision
- **Local runs** use `--test-concurrency=8`. A computer with fewer than 10 processors leaves the option out, because its default is not higher.
- **CI** keeps the default of Node. Its machines have 3 or 4 processors and run 2 or 3 files at a time; 8 would raise their load.
- **`runGit` and `runNode` of `tests/helpers.mjs`** start their program without `windowsHide`. It then uses the console that the test file already has, and opens no window. A test run without any console (started by a program with no window) would open windows; the terminal and the CI have one. Other test code and the plugin itself keep the option: their parent may have no console, and then a window would open.
- No test starts the `agy` of the machine.

## Rejected
- The default of Node everywhere: it makes a fast computer lag.
- 8 files in CI: more load on small machines, and no known gain.

## Consequences
- The suite takes about 17 s longer on that computer.
- One `git --version` from a test file takes 23 ms instead of 34 ms (240 starts of each kind). In four whole test files the difference is smaller than the noise.
- A test process that is ended from outside cannot clean up. Its folder `ignis-iso-*` stays in the temp folder. Three complete runs of the broker tests left none.

## Verification & Links
- **Code / Contracts:** `tests/helpers.mjs` (`runGit`, `runNode`), `CONTRIBUTING.md`
- **Tracker:** AGYSWM-280, AGYSWM-244

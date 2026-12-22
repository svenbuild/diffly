# Benchmarks

`run.mjs` compares two builds of Diffly and alternates between them, so that
other load on the machine hits both sides alike. It needs no Electron and opens
no window: the built main process runs in Node with a small Electron stand-in,
the built renderer runs in a headless Chromium, and the built preload script
connects both. Startup numbers therefore cover the renderer only, not the start
of the Electron process.

1. Build the old version with `npm run build` and keep its `out` folder and
   `package.json` together in one folder, for example `bench-before`.
2. Build the new version.
3. Point `DIFFLY_BENCH_BROWSER` to a `chrome-headless-shell` binary and run:

```sh
node scripts/bench/run.mjs --before bench-before --after . --runs 10 folder large-file search
```

Scenarios: `typical-file`, `large-file`, `heavy-file`, `edit-file`,
`small-folder`, `folder`, `search`, `git-search`, `statistics`, `startup`. The
input files come from `fixtures.mjs` with a fixed seed and are kept in the
folder given with `--data`.

A run fails when both builds do not show the same result, for example another
number of changed files or matches. The numbers are relative: browser drawing
in software, JSON instead of Electron IPC and the virus scanner of the machine
all differ from a normal installation. With 10 runs, p95 is the slowest run.
`search` and `statistics` start right after the compare, so the new version
still has the changed files in memory.

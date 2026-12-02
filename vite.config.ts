import { defineConfig } from "vite-plus"

// Every checkout gate lives here, as one task graph. `package.json` keeps no
// gate scripts: a same-named script silently shadows its task, so the graph is
// the only place these commands exist. Run `vp run <task>` (or `npx vp run`).
//
// Dependencies are split so no two tasks share one artifact: vite-plus runs a
// shared dependency once per consumer, so `test:viewer` owns the viewer build
// and unit/E2E chain; the type tasks and `test:services` are disjoint from it
// and therefore safe to run beside it.
export default defineConfig({
  // This package's tests are `node:test` files run by the tasks below. Without
  // this, a bare `vp test` here would hand them to Vitest and fail them all.
  test: { include: [] },
  run: {
    // Gates must do real work on every invocation. A cached pass would answer
    // for a tree that has since changed.
    cache: false,
    tasks: {
      // Type gates. Each project keeps its own tsconfig. The root gate also
      // covers this file, so a malformed task graph fails here.
      types: "effect-tsgo tsrs --noEmit -p tsconfig.json",
      "types:ui": "effect-tsgo tsrs --noEmit -p viewer/ui/tsconfig.json",
      "types:dispatcher": "effect-tsgo tsrs --noEmit -p dispatcher/tsconfig.json",
      "types:publisher": "effect-tsgo tsrs --noEmit -p publisher/tsconfig.json",
      "types:consensus": "effect-tsgo tsrs --noEmit -p eval/consensus/tsconfig.json",

      // Plugin tests: the board contract against a real disposable `vb serve`,
      // and the host installer against a sandboxed HOME and fake systemctl.
      "test:board": "node --test test/board.test.ts",
      "test:host": "bash test/host-install.sh",
      "test:services":
        "node --test dispatcher/*.test.ts publisher/*.test.ts eval/consensus/*.test.ts",

      // Viewer build. Keeps the pinned UI dependencies refreshed, as the old
      // `build:viewer` script did.
      "build:viewer": "npm --prefix viewer/ui ci && npm --prefix viewer/ui run build",

      // Full viewer gate: install, typecheck, build, unit tests, then the
      // Chromium E2E suites, in that order. This task owns the viewer's
      // dependencies and bundle: `npm ci` replaces `viewer/ui/node_modules`,
      // so nothing may read them beside it.
      "test:viewer": {
        command: [
          "npm --prefix viewer/ui ci",
          "vp run types:ui",
          "npm --prefix viewer/ui run build",
          "npm --prefix viewer/ui run test",
          "node --test viewer/*.test.mjs test/viewer-visual.test.mjs test/viewer-search.test.mjs test/viewer-markdown-e2e.test.mjs test/viewer-polish.test.mjs",
        ],
      },

      // One suite at a time. Each depends on the bundle so it never measures a
      // stale build.
      "test:viewer-visual": {
        command: "node --test test/viewer-visual.test.mjs",
        dependsOn: ["build:viewer"],
      },
      "test:viewer-search": {
        command: "node --test test/viewer-search.test.mjs",
        dependsOn: ["build:viewer"],
      },
      "test:viewer-markdown": {
        command: "node --test test/viewer-markdown-e2e.test.mjs",
        dependsOn: ["build:viewer"],
      },
      "test:viewer-polish": {
        command: "node --test test/viewer-polish.test.mjs",
        dependsOn: ["build:viewer"],
      },

      // Aggregates report only what their dependencies proved; the exit status
      // comes from the dependencies, which vite-plus fails fast on.
      check: {
        command: "echo check: type, board and host-install gates passed",
        dependsOn: ["types", "test:board", "test:host"],
      },
      coordination: {
        command: "echo coordination: viewer, service and consensus gates passed",
        dependsOn: [
          "test:viewer",
          "test:services",
          "types:dispatcher",
          "types:publisher",
          "types:consensus",
        ],
      },

      // Two real OMP hosts in an isolated home, no model calls.
      smoke: "bash scripts/smoke.sh",
    },
  },
})

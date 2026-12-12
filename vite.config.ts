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
  // Every checkout suite is a Vitest suite (`node:assert` kept as-is). The UI
  // suite is deliberately out of scope: it belongs to `viewer/ui`'s own Vite+
  // instance, and running it from here would load a second Vitest.
  test: {
    include: [
      "test/*.test.ts",
      "dispatcher/*.test.ts",
      "publisher/*.test.ts",
      "eval/consensus/*.test.ts",
      "viewer/*.test.ts",
    ],
    // These suites spawn real processes and boards; the default 5s budget is
    // for pure unit tests. Per-test timeouts in the suites still tighten it.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
  run: {
    // Gates must do real work on every invocation. A cached pass would answer
    // for a tree that has since changed.
    cache: false,
    tasks: {
      // Type gates. Each project keeps its own tsconfig. The root gate also
      // covers this file, so a malformed task graph fails here.
      types: "effect-tsgo tsrs --noEmit -p tsconfig.json",
      // The viewer server and its integration suite are TypeScript run by Node's
      // type stripping, so this gate is the only thing that checks them.
      "types:viewer": "effect-tsgo tsrs --noEmit -p viewer/tsconfig.json",
      "types:ui": "effect-tsgo tsrs --noEmit -p viewer/ui/tsconfig.json",
      "types:dispatcher": "effect-tsgo tsrs --noEmit -p dispatcher/tsconfig.json",
      "types:publisher": "effect-tsgo tsrs --noEmit -p publisher/tsconfig.json",
      "types:consensus": "effect-tsgo tsrs --noEmit -p eval/consensus/tsconfig.json",
      "types:test": "effect-tsgo tsrs --noEmit -p test/tsconfig.json",

      // Plugin tests: the board contract against a real disposable `vb serve`,
      // and the host installer against a sandboxed HOME and fake systemctl.
      "test:board": "vp test run test/board.test.ts",
      "test:host": "bash test/host-install.sh && bash test/viewer-deploy.sh && bash scripts/check-release.sh",
      "test:services":
        "vp test run dispatcher publisher eval/consensus",

      // One service suite on its own, for the READMEs that point at a single
      // project. All three are included in `test:services`.
      "test:dispatcher": "vp test run dispatcher",
      "test:publisher": "vp test run publisher",
      "test:consensus": "vp test run eval/consensus",

      // The viewer integration suite: Node, real `vb serve`, no browser.
      "test:viewer-node": {
        command: "vp test run viewer",
        dependsOn: ["build:viewer"],
      },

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
          "vp test run --maxWorkers=2 viewer test/viewer",
        ],
      },

      // One suite at a time. Each depends on the bundle so it never measures a
      // stale build.
      "test:viewer-visual": {
        command: "vp test run test/viewer-visual",
        dependsOn: ["build:viewer"],
      },
      "test:viewer-search": {
        command: "vp test run test/viewer-search",
        dependsOn: ["build:viewer"],
      },
      "test:viewer-markdown": {
        command: "vp test run test/viewer-markdown-e2e",
        dependsOn: ["build:viewer"],
      },
      "test:viewer-polish": {
        command: "vp test run test/viewer-polish",
        dependsOn: ["build:viewer"],
      },

      // Aggregates report only what their dependencies proved; the exit status
      // comes from the dependencies, which vite-plus fails fast on.
      check: {
        command: "echo check: type, board and host-install gates passed",
        dependsOn: ["types", "types:test", "types:viewer", "test:board", "test:host"],
      },
      coordination: {
        command: "echo coordination: viewer, service and consensus gates passed",
        dependsOn: [
          "test:viewer",
          "test:services",
          "types:viewer",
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

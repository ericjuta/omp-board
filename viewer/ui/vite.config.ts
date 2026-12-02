import { defineConfig } from "vite-plus"

// The production page is a single fixed bundle: viewer/server.mjs serves it as
// /live/app.js under script-src 'self', so no hashed assets, no HTML entry and no
// inline runtime. Fonts and style.css stay static files next to the server.
export default defineConfig({
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    minify: true,
    sourcemap: false,
    lib: { entry: "src/main.ts", formats: ["es"], fileName: () => "main.js" },
  },
  server: {
    // Development only: Vite serves the unbundled client with HMR on :5173 and
    // forwards the two read-only Board endpoints to the real local viewer, which
    // still owns Board reads. No production route, CSP or auth rule changes.
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:4101", changeOrigin: true },
      "/live/style.css": { target: "http://127.0.0.1:4101", changeOrigin: true },
      "/live/geist.woff2": { target: "http://127.0.0.1:4101", changeOrigin: true },
      "/live/nebula-sans.woff2": { target: "http://127.0.0.1:4101", changeOrigin: true },
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
  },
})

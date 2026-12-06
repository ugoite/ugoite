import { defineConfig } from "vitest/config";
import solidPlugin from "vite-plugin-solid";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const frontendRoot = fileURLToPath(new URL(".", import.meta.url));
const mitaseEvidenceRoot = process.env.UGOITE_MITASE_EVIDENCE_DIR;
const mitaseEvidenceLane = process.env.UGOITE_MITASE_EVIDENCE_LANE;
if (mitaseEvidenceRoot && (!mitaseEvidenceLane || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(mitaseEvidenceLane))) {
  throw new Error("UGOITE_MITASE_EVIDENCE_LANE must name the current CI lane");
}
const mitaseEvidenceDir = mitaseEvidenceRoot && mitaseEvidenceLane
  ? join(mitaseEvidenceRoot, mitaseEvidenceLane)
  : undefined;
if (mitaseEvidenceDir) mkdirSync(mitaseEvidenceDir, { recursive: true });
const mitaseReporters = mitaseEvidenceDir
  ? [
    "default",
    ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : []),
    ["json", { outputFile: join(mitaseEvidenceDir, "vitest-frontend.json") }] as [
      "json",
      { outputFile: string },
    ],
  ]
  : undefined;
const frontendTestOrigin = process.env.FRONTEND_TEST_ORIGIN ??
  "http://localhost:3000";
const materializedSolidJs = fileURLToPath(
  new URL("./node_modules/solid-js/dist/dev.js", import.meta.url),
);
const materializedSolidJsWeb = fileURLToPath(
  new URL("./node_modules/solid-js/web/dist/dev.js", import.meta.url),
);
const materializedSolidJsStore = fileURLToPath(
  new URL("./node_modules/solid-js/store/dist/dev.js", import.meta.url),
);

// The production build materializes Solid under frontend/node_modules. Keep
// npm dependencies on that same runtime when tests run after the build.
const solidAliases = existsSync(materializedSolidJs)
  ? [
    { find: "solid-js/web", replacement: materializedSolidJsWeb },
    { find: "solid-js/store", replacement: materializedSolidJsStore },
    { find: "solid-js", replacement: materializedSolidJs },
  ]
  : [];

export default defineConfig({
  root: frontendRoot,
  plugins: [solidPlugin() as never],
  define: {
    "process.env.NODE_ENV": JSON.stringify("test"),
    "process.env.FRONTEND_TEST_ORIGIN": JSON.stringify(frontendTestOrigin),
  },
  test: {
    environment: "jsdom",
    globals: true,
    ...(mitaseReporters ? { reporters: mitaseReporters } : {}),
    ...(mitaseEvidenceDir ? { includeTaskLocation: true } : {}),
    setupFiles: ["./src/test/setup.ts"],
    env: {
      FRONTEND_TEST_ORIGIN: frontendTestOrigin,
    },
    include: ["src/**/*.{test,spec}.{js,ts,tsx}", "scripts/**/*.test.ts"],
    // The UI owns shared browser-global state (locale, document attributes,
    // and localStorage). Running files concurrently makes that state leak
    // across otherwise isolated tests.
    fileParallelism: false,
    testTimeout: 10000,
    server: {
      deps: {
        inline: ["@solidjs/router", "@solidjs/testing-library", "msw"],
      },
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      // The portable protocol is the frontend's product-critical boundary:
      // Rust/WASM owns operation encoding/decoding while the UI remains a
      // replaceable adapter. UI rendering is covered by behavior tests and
      // E2E; keep this gate focused on the protocol contract itself.
      include: ["src/lib/ugoite-client/protocol.ts"],
      exclude: [
        "src/test/**",
        "src/**/*.test.*",
        "src/**/*.spec.*",
        // Framework boilerplate - cannot be unit-tested in isolation
        "src/entry-client.tsx",
        "src/entry-server.tsx",
        "src/global.d.ts",
        "src/error-handler.ts",
        "src/app.tsx",
        // Route components - SolidStart SSR framework glue
        "src/routes/**",
        // Type-only and barrel re-export files
        "src/lib/types.ts",
        "src/lib/index.ts",
        "src/components/index.ts",
      ],
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100,
      },
    },
  },
  resolve: {
    conditions: ["development", "browser"],
    alias: [{ find: "~", replacement: "/src" }, ...solidAliases],
    dedupe: [
      "@solidjs/router",
      "@solidjs/start",
      "@codemirror/autocomplete",
      "@codemirror/lang-sql",
      "@codemirror/lint",
      "@codemirror/state",
      "@codemirror/view",
      "solid-js",
      "solid-js/web",
    ],
  },
});

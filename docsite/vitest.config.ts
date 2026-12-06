import { defineConfig } from "vitest/config";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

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
    ["json", { outputFile: join(mitaseEvidenceDir, "vitest-docsite.json") }] as [
      "json",
      { outputFile: string },
    ],
  ]
  : undefined;

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    ...(mitaseReporters ? { reporters: mitaseReporters } : {}),
    ...(mitaseEvidenceDir ? { includeTaskLocation: true } : {}),
    include: ["src/**/*.{test,spec}.{js,mjs,ts,tsx}"],
    testTimeout: 10000,
    coverage: {
      // Coverage stays available as developer convenience (`deno task coverage`).
      // It is not a required merge gate: documentation navigation changes must
      // not fail the repository quality lane on uncovered docsite shell lines.
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["src/**/*.{js,mjs,ts,tsx}"],
      exclude: [
        "src/**/*.test.*",
        "src/**/*.spec.*",
        "src/env.d.ts",
        // Astro's virtual-module wiring is outside this unit-coverage scope.
        "src/content.config.ts",
      ],
    },
  },
});

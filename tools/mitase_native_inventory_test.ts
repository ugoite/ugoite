import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  graphScopes,
  playwrightRecords,
  type RunnerScope,
  snapshotFingerprint,
  validateTestRecords,
  vitestRecords,
} from "./mitase_native_inventory.ts";

async function fixtureRoot(): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "ugoite-native-inventory-" });
  await Deno.mkdir(`${root}/frontend`, { recursive: true });
  await Deno.mkdir(`${root}/e2e`, { recursive: true });
  await Deno.writeTextFile(`${root}/frontend/test.ts`, "line 1\nline 2\n");
  await Deno.writeTextFile(`${root}/e2e/test.ts`, "line 1\nline 2\n");
  return root;
}

Deno.test("snapshot fingerprint sorts unique paths and encodes lengths as big-endian u64", async () => {
  const collections = [
    {
      source_files: [{
        path: "frontend/z.ts",
        sha256: `sha256:${"a".repeat(64)}`,
      }],
      inputs: [{ path: "deno.lock", sha256: `sha256:${"b".repeat(64)}` }],
    },
    {
      source_files: [],
      inputs: [{ path: "frontend/z.ts", sha256: `sha256:${"a".repeat(64)}` }],
    },
  ];
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for (
    const [path, digest] of [
      ["deno.lock", `sha256:${"b".repeat(64)}`],
      ["frontend/z.ts", `sha256:${"a".repeat(64)}`],
    ]
  ) {
    const bytes = encoder.encode(path);
    const length = new Uint8Array(8);
    new DataView(length.buffer).setBigUint64(0, BigInt(bytes.length), false);
    chunks.push(length, bytes, encoder.encode(digest));
  }
  const all = new Uint8Array(
    chunks.reduce((size, chunk) => size + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  const expected = `sha256:${
    [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  }`;
  assertEquals(await snapshotFingerprint(collections), expected);
});

Deno.test("snapshot fingerprint rejects conflicting bytes for a repeated input", async () => {
  await assertRejects(
    () =>
      snapshotFingerprint([
        {
          source_files: [{
            path: "deno.lock",
            sha256: `sha256:${"a".repeat(64)}`,
          }],
          inputs: [],
        },
        {
          source_files: [],
          inputs: [{ path: "deno.lock", sha256: `sha256:${"b".repeat(64)}` }],
        },
      ]),
    Error,
    "conflicting input bytes",
  );
});

Deno.test("collection validation rejects empty and duplicate exact identities", () => {
  const record = {
    path: "frontend/test.ts",
    name: "outer > keeps identity",
    suite: [],
    project: null,
    harness: null,
    location: { start_line: 2, end_line: 2 },
    applicability: "active" as const,
  };
  assertThrows(
    () => validateTestRecords("vitest", "frontend/vitest.config.ts", []),
    Error,
    "returned no tests",
  );
  assertThrows(
    () =>
      validateTestRecords("vitest", "frontend/vitest.config.ts", [record, {
        ...record,
      }]),
    Error,
    "duplicate exact identities",
  );
});

Deno.test("Vitest records retain native full title and validate the source line", async () => {
  const root = await fixtureRoot();
  try {
    const scope: RunnerScope = {
      provider: "vitest",
      scope: "frontend/vitest.config.ts",
      root: "frontend",
    };
    const records = await vitestRecords(root, scope, [{
      file: `${root}/frontend/test.ts`,
      name: "outer > inner > retains identity",
      location: { line: 2 },
    }]);
    assertEquals(records[0].name, "outer > inner > retains identity");
    assertEquals(records[0].suite, []);
    assertEquals(records[0].location, { start_line: 2, end_line: 2 });
    assertEquals(records[0].applicability, "active");
    await assertRejects(
      () =>
        vitestRecords(root, scope, [{
          file: `${root}/frontend/test.ts`,
          name: "frontend/test.ts > outside",
          location: { line: 3 },
        }]),
      Error,
      "exceeds",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Playwright keeps nested suite identity and recognizes native skips", async () => {
  const root = await fixtureRoot();
  try {
    const scope: RunnerScope = {
      provider: "playwright",
      scope: "e2e/playwright.config.ts",
      root: "e2e",
    };
    const file = new URL(`file://${root}/e2e/test.ts`).href;
    const records = await playwrightRecords(root, scope, {
      suites: [{
        title: "File suite",
        line: 0,
        specs: [],
        suites: [{
          title: "Nested suite",
          line: 1,
          specs: [
            {
              file,
              title: "visible test",
              line: 2,
              tests: [{ expectedStatus: "passed", projectName: "" }],
            },
            {
              file: "test.ts",
              title: "relative-root test",
              line: 2,
              tests: [{
                expectedStatus: "passed",
                status: "skipped",
                projectName: "",
              }],
            },
            {
              file: "e2e/test.ts",
              title: "repository-relative test",
              line: 2,
              tests: [{ expectedStatus: "passed", projectName: "" }],
            },
            {
              file,
              title: "static skip",
              line: 2,
              tests: [{ expectedStatus: "skipped", projectName: "" }],
            },
          ],
          suites: [],
        }],
      }],
    });
    assertEquals(records[0].suite, ["Nested suite"]);
    assertEquals(records[0].applicability, "active");
    assertEquals(records.map((record) => record.path), [
      "e2e/test.ts",
      "e2e/test.ts",
      "e2e/test.ts",
      "e2e/test.ts",
    ]);
    assertEquals(records[1].applicability, "active");
    assertEquals(records[3].applicability, "inactive");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Playwright path aliases converge before exact identity validation", async () => {
  const root = await fixtureRoot();
  try {
    const scope: RunnerScope = {
      provider: "playwright",
      scope: "e2e/playwright.config.ts",
      root: "e2e",
    };
    const records = await playwrightRecords(root, scope, {
      suites: [{
        title: "",
        line: 0,
        specs: [
          {
            file: "test.ts",
            title: "same native identity",
            line: 1,
            tests: [{ expectedStatus: "passed", projectName: "" }],
          },
          {
            file: new URL(`file://${root}/e2e/test.ts`).href,
            title: "same native identity",
            line: 1,
            tests: [{ expectedStatus: "passed", projectName: "" }],
          },
        ],
        suites: [],
      }],
    });
    assertThrows(
      () => validateTestRecords("playwright", scope.scope, records),
      Error,
      "duplicate exact identities",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Playwright relative paths cannot escape the configured root", async () => {
  const root = await fixtureRoot();
  try {
    const scope: RunnerScope = {
      provider: "playwright",
      scope: "e2e/playwright.config.ts",
      root: "e2e",
    };
    await assertRejects(
      () =>
        playwrightRecords(root, scope, {
          suites: [{
            title: "",
            line: 0,
            specs: [{
              file: "../frontend/test.ts",
              title: "outside root",
              line: 1,
              tests: [{ expectedStatus: "passed", projectName: "" }],
            }],
            suites: [],
          }],
        }),
      Error,
      "invalid repository-relative path",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Playwright project expansion fails closed", async () => {
  const root = await fixtureRoot();
  try {
    const scope: RunnerScope = {
      provider: "playwright",
      scope: "e2e/playwright.config.ts",
      root: "e2e",
    };
    await assertRejects(
      () =>
        playwrightRecords(root, scope, {
          suites: [{
            title: "",
            line: 0,
            specs: [{
              file: new URL(`file://${root}/e2e/test.ts`).href,
              title: "projected test",
              line: 1,
              tests: [{ expectedStatus: "passed", projectName: "chromium" }],
            }],
            suites: [],
          }],
        }),
      Error,
      "project identity",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("graph scopes are bounded, deduplicated, and provider limited", () => {
  const denoScope = {
    provider: "deno",
    scope: "deno.json",
    root: "tools",
    status: "missing",
  };
  const scopes = graphScopes({
    inventory: {
      scopes: [
        denoScope,
        {
          provider: "playwright",
          scope: "e2e/playwright.config.ts",
          root: "e2e",
          status: "complete",
        },
        {
          provider: "vitest",
          scope: "frontend/vitest.config.ts",
          root: "frontend",
          status: "complete",
        },
        {
          provider: "vitest",
          scope: "frontend/vitest.config.ts",
          root: "frontend",
          status: "complete",
        },
      ],
    },
  });
  assertEquals(scopes.map((scope) => scope.provider), ["playwright", "vitest"]);
  assertThrows(
    () =>
      graphScopes({
        inventory: {
          scopes: [
            { provider: "unknown", scope: "tools/config.ts", root: "tools" },
          ],
        },
      }),
    Error,
    "no native collector",
  );
  assertThrows(
    () =>
      graphScopes({
        inventory: {
          scopes: [
            { provider: "vitest", scope: "../config.ts", root: "frontend" },
          ],
        },
      }),
    Error,
    "invalid repository-relative path",
  );
  assertThrows(
    () => graphScopes({ inventory: { scopes: [] } }),
    Error,
    "exactly one supported Deno scope",
  );
  assertThrows(
    () =>
      graphScopes({
        inventory: {
          scopes: [denoScope, { ...denoScope }],
        },
      }),
    Error,
    "exactly one supported Deno scope",
  );
  assertThrows(
    () =>
      graphScopes({
        inventory: {
          scopes: [{ ...denoScope, scope: "another/deno.json" }],
        },
      }),
    Error,
    "supported missing scope deno.json",
  );
  assertThrows(
    () =>
      graphScopes({
        inventory: {
          scopes: [{ ...denoScope, root: "another" }],
        },
      }),
    Error,
    "supported missing scope deno.json",
  );
  assertThrows(
    () =>
      graphScopes({
        inventory: {
          scopes: [{ ...denoScope, status: "partial" }],
        },
      }),
    Error,
    "supported missing scope deno.json",
  );
  assertThrows(
    () =>
      graphScopes({
        inventory: {
          scopes: [{ ...denoScope, status: "complete" }],
        },
      }),
    Error,
    "supported missing scope deno.json",
  );
});

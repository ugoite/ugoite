import { assert } from "@std/assert/assert";
import { assertEquals } from "@std/assert/equals";
import { bundleInventories } from "./mitase_inventory_bundle.ts";

const encoder = new TextEncoder();

async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(value)),
  );
  return `sha256:${
    [...bytes].map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  }`;
}

async function snapshot(
  revision: string,
  provider: string,
  sourcePath: string,
  source: string,
): Promise<Record<string, unknown>> {
  const sourceFile = { path: sourcePath, sha256: await sha256(source) };
  const configFile = {
    path: "tools/deno.json",
    sha256: await sha256("config"),
  };
  return {
    schema: "mitase/test-inventory/v2",
    snapshots: [{
      revision,
      profile: "default",
      fingerprint: "",
      collections: [{
        provider,
        provider_version: "1.0.0",
        scope: "tools/deno.json",
        root: "tools",
        selection: "full",
        completeness: "complete",
        source_files: [sourceFile],
        inputs: [configFile],
        tests: [{
          path: sourcePath,
          name: "works",
          suite: [],
          project: null,
          harness: null,
          location: { start_line: 1, end_line: 1 },
          applicability: "active",
        }],
      }],
      checkers: [],
    }],
  };
}

async function seal(
  inventory: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const snapshots = inventory.snapshots as Array<Record<string, unknown>>;
  const item = snapshots[0];
  const collections = item.collections as Array<Record<string, unknown>>;
  const files = new Map<string, string>();
  for (const collection of collections) {
    for (const field of ["source_files", "inputs"]) {
      for (const file of collection[field] as Array<Record<string, string>>) {
        files.set(file.path, file.sha256);
      }
    }
  }
  const chunks: Uint8Array[] = [];
  for (
    const [path, digest] of [...files.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    )
  ) {
    const pathBytes = encoder.encode(path);
    const length = new Uint8Array(8);
    new DataView(length.buffer).setBigUint64(
      0,
      BigInt(pathBytes.length),
      false,
    );
    chunks.push(length, pathBytes, encoder.encode(digest));
  }
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  item.fingerprint = await sha256Bytes(bytes);
  return inventory;
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
  );
  return `sha256:${
    [...digest].map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  }`;
}

Deno.test("bundles provider fragments into one revision-bound snapshot", async () => {
  const revision = "a".repeat(40);
  const deno = await seal(
    await snapshot(revision, "deno", "tools/a_test.ts", "a"),
  );
  const vitest = await seal(
    await snapshot(revision, "vitest", "frontend/a.test.ts", "b"),
  );
  const result = await bundleInventories([deno, vitest]);
  const snapshots = result.snapshots as Array<Record<string, unknown>>;
  assertEquals(snapshots.length, 1);
  assertEquals(snapshots[0].revision, revision);
  assertEquals((snapshots[0].collections as unknown[]).length, 2);
  assertEquals(typeof snapshots[0].fingerprint, "string");
});

Deno.test("keeps different revisions separate for base and head evidence", async () => {
  const base = await seal(
    await snapshot("a".repeat(40), "deno", "tools/a_test.ts", "a"),
  );
  const head = await seal(
    await snapshot("b".repeat(40), "deno", "tools/a_test.ts", "b"),
  );
  const result = await bundleInventories([base, head]);
  assertEquals((result.snapshots as unknown[]).length, 2);
});

Deno.test("rejects a stale input fragment instead of resealing it", async () => {
  const fragment = await snapshot(
    "a".repeat(40),
    "deno",
    "tools/a_test.ts",
    "a",
  );
  let rejected = false;
  try {
    await bundleInventories([fragment]);
  } catch (error) {
    rejected = error instanceof Error && error.message.includes("fingerprint");
  }
  assert(rejected);
});

/**
 * Combine Mitase v2 inventory fragments and revision snapshots.
 *
 * This utility only unions the official native-collector contract. It does
 * not infer test identity, applicability, proof ownership, or execution.
 *
 * Usage:
 *   deno run -A tools/mitase_inventory_bundle.ts --output <path> <fragment>...
 */

const INVENTORY_SCHEMA = "mitase/test-inventory/v2";

type JsonObject = Record<string, unknown>;
export type InventoryFileDigest = { path: string; sha256: string };
type TestCollection = JsonObject & {
  provider: string;
  scope: string;
  root: string | null;
  source_files: InventoryFileDigest[];
  inputs: InventoryFileDigest[];
};
type CheckerCollection = JsonObject & {
  provider: string;
  inputs: InventoryFileDigest[];
  checkers: JsonObject[];
};
type Snapshot = {
  revision: string;
  profile: string;
  fingerprint: string;
  collections: TestCollection[];
  checkers: CheckerCollection[];
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (isObject(value)) {
    const entries = Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson(value[key])}`
    );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function validateFileDigest(
  value: unknown,
  field: string,
): InventoryFileDigest {
  if (!isObject(value)) throw new Error(`${field} entry must be an object`);
  const path = requiredString(value.path, `${field}.path`);
  const sha256 = requiredString(value.sha256, `${field}.sha256`);
  if (!/^sha256:[0-9a-f]{64}$/i.test(sha256)) {
    throw new Error(`${field}.sha256 must be a sha256 digest`);
  }
  return { path, sha256 };
}

function mergeDigests(
  lists: InventoryFileDigest[][],
): InventoryFileDigest[] {
  const byPath = new Map<string, string>();
  for (const list of lists) {
    for (const entry of list) {
      const previous = byPath.get(entry.path);
      if (previous !== undefined && previous !== entry.sha256) {
        throw new Error(`conflicting inventory digests for ${entry.path}`);
      }
      byPath.set(entry.path, entry.sha256);
    }
  }
  return [...byPath.entries()]
    .sort(([left], [right]) => compareUtf8(left, right))
    .map(([path, sha256]) => ({ path, sha256 }));
}

function compareUtf8(left: string, right: string): number {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

export async function inventoryFingerprint(
  files: InventoryFileDigest[],
): Promise<string> {
  const encoder = new TextEncoder();
  const sorted = [...files].sort((left, right) =>
    compareUtf8(left.path, right.path)
  );
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (const file of sorted) {
    const path = encoder.encode(file.path);
    const digest = encoder.encode(file.sha256);
    const pathLength = new Uint8Array(8);
    new DataView(pathLength.buffer).setBigUint64(0, BigInt(path.length), false);
    chunks.push(pathLength, path, digest);
    totalBytes += pathLength.length + path.length + digest.length;
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${
    [...hash].map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  }`;
}

function collectionKey(collection: TestCollection): string {
  return `${collection.provider}\0${collection.scope}\0${
    collection.root ?? ""
  }`;
}

function mergeCollections(snapshots: Snapshot[]): TestCollection[] {
  const byScope = new Map<string, TestCollection>();
  for (const snapshot of snapshots) {
    for (const collection of snapshot.collections) {
      const key = collectionKey(collection);
      const previous = byScope.get(key);
      if (previous && stableJson(previous) !== stableJson(collection)) {
        throw new Error(
          `multiple different collections claim ${collection.provider} scope ${collection.scope}`,
        );
      }
      if (!previous) byScope.set(key, collection);
    }
  }
  return [...byScope.values()].sort((left, right) =>
    compareUtf8(collectionKey(left), collectionKey(right))
  );
}

function checkerKey(checker: JsonObject): string {
  return `${requiredString(checker.manifest, "checker.manifest")}\0${
    requiredString(checker.name, "checker.name")
  }`;
}

function mergeCheckers(snapshots: Snapshot[]): CheckerCollection[] {
  const byProvider = new Map<string, CheckerCollection>();
  const checkerOwners = new Map<string, string>();
  for (const snapshot of snapshots) {
    for (const collection of snapshot.checkers) {
      const provider = requiredString(collection.provider, "checker provider");
      const previous = byProvider.get(provider);
      if (
        previous && previous.provider_version !== collection.provider_version
      ) {
        throw new Error(
          `conflicting versions for checker provider ${provider}`,
        );
      }
      const target = previous ?? {
        ...collection,
        inputs: [],
        checkers: [],
      };
      target.inputs = mergeDigests([target.inputs, collection.inputs]);
      for (const checker of collection.checkers) {
        const key = checkerKey(checker);
        const encoded = stableJson(checker);
        const owner = checkerOwners.get(`${provider}\0${key}`);
        if (owner !== undefined && owner !== encoded) {
          throw new Error(`conflicting checker identity ${key}`);
        }
        if (owner === undefined) {
          checkerOwners.set(`${provider}\0${key}`, encoded);
          target.checkers.push(checker);
        }
      }
      target.checkers.sort((left, right) =>
        compareUtf8(checkerKey(left), checkerKey(right))
      );
      byProvider.set(provider, target);
    }
  }
  return [...byProvider.values()].sort((left, right) =>
    compareUtf8(left.provider, right.provider)
  );
}

async function parseInventory(
  value: unknown,
  source: string,
): Promise<Snapshot[]> {
  if (!isObject(value) || value.schema !== INVENTORY_SCHEMA) {
    throw new Error(`${source} must use ${INVENTORY_SCHEMA}`);
  }
  if (!Array.isArray(value.snapshots) || value.snapshots.length === 0) {
    throw new Error(`${source} must contain at least one snapshot`);
  }
  const snapshots = value.snapshots.map((raw, index) => {
    const label = `${source}.snapshots[${index}]`;
    if (!isObject(raw)) throw new Error(`${label} must be an object`);
    const collections = raw.collections;
    const checkers = raw.checkers ?? [];
    if (!Array.isArray(collections) || !Array.isArray(checkers)) {
      throw new Error(`${label} collections and checkers must be arrays`);
    }
    return {
      revision: requiredString(raw.revision, `${label}.revision`),
      profile: requiredString(raw.profile, `${label}.profile`),
      fingerprint: requiredString(raw.fingerprint, `${label}.fingerprint`),
      collections: collections.map((item, collectionIndex) => {
        if (!isObject(item)) {
          throw new Error(
            `${label}.collections[${collectionIndex}] must be an object`,
          );
        }
        if (!Array.isArray(item.source_files) || !Array.isArray(item.inputs)) {
          throw new Error(
            `${label}.collections[${collectionIndex}] needs source_files and inputs`,
          );
        }
        return {
          ...item,
          provider: requiredString(
            item.provider,
            `${label}.collection.provider`,
          ),
          scope: requiredString(item.scope, `${label}.collection.scope`),
          root: item.root === null
            ? null
            : requiredString(item.root, `${label}.collection.root`),
          source_files: item.source_files.map((file, fileIndex) =>
            validateFileDigest(
              file,
              `${label}.collection.source_files[${fileIndex}]`,
            )
          ),
          inputs: item.inputs.map((file, fileIndex) =>
            validateFileDigest(file, `${label}.collection.inputs[${fileIndex}]`)
          ),
        } as TestCollection;
      }),
      checkers: checkers.map((item, checkerIndex) => {
        if (
          !isObject(item) || !Array.isArray(item.inputs) ||
          !Array.isArray(item.checkers)
        ) {
          throw new Error(
            `${label}.checkers[${checkerIndex}] must have inputs and checkers arrays`,
          );
        }
        return {
          ...item,
          provider: requiredString(item.provider, `${label}.checker.provider`),
          inputs: item.inputs.map((file, fileIndex) =>
            validateFileDigest(file, `${label}.checker.inputs[${fileIndex}]`)
          ),
          checkers: item.checkers.map((checker, recordIndex) => {
            if (!isObject(checker)) {
              throw new Error(
                `${label}.checker[${recordIndex}] must be an object`,
              );
            }
            return checker;
          }),
        } as CheckerCollection;
      }),
    };
  });
  for (const [index, snapshot] of snapshots.entries()) {
    const files = mergeDigests([
      ...snapshot.collections.flatMap((collection) => [
        collection.source_files,
        collection.inputs,
      ]),
      ...snapshot.checkers.map((collection) => collection.inputs),
    ]);
    if (await inventoryFingerprint(files) !== snapshot.fingerprint) {
      throw new Error(
        `${source}.snapshots[${index}] fingerprint does not match its files`,
      );
    }
  }
  return snapshots;
}

export async function bundleInventories(
  inputs: unknown[],
): Promise<JsonObject> {
  const grouped = new Map<string, Snapshot[]>();
  for (const [index, input] of inputs.entries()) {
    for (const snapshot of await parseInventory(input, `input[${index}]`)) {
      const key = `${snapshot.revision}\0${snapshot.profile}`;
      const group = grouped.get(key) ?? [];
      group.push(snapshot);
      grouped.set(key, group);
    }
  }
  const snapshots: Snapshot[] = [];
  for (const group of grouped.values()) {
    const first = group[0];
    const collections = mergeCollections(group);
    const checkers = mergeCheckers(group);
    const files = mergeDigests([
      ...collections.flatMap((collection) => [
        collection.source_files,
        collection.inputs,
      ]),
      ...checkers.map((collection) => collection.inputs),
    ]);
    snapshots.push({
      revision: first.revision,
      profile: first.profile,
      fingerprint: await inventoryFingerprint(files),
      collections,
      checkers,
    });
  }
  snapshots.sort((left, right) =>
    compareUtf8(
      `${left.revision}\0${left.profile}`,
      `${right.revision}\0${right.profile}`,
    )
  );
  return { schema: INVENTORY_SCHEMA, snapshots };
}

async function main(args: string[]): Promise<void> {
  if (args.length === 0 || args.includes("--help")) {
    console.log(
      "Usage: deno run -A tools/mitase_inventory_bundle.ts --output <path> <inventory-fragment>...",
    );
    return;
  }
  const outputIndex = args.indexOf("--output");
  if (outputIndex < 0 || !args[outputIndex + 1]) {
    throw new Error("--output <path> is required");
  }
  const output = args[outputIndex + 1];
  const inputPaths = args.filter((_, index) =>
    index !== outputIndex && index !== outputIndex + 1
  );
  if (inputPaths.length === 0) {
    throw new Error("at least one inventory fragment is required");
  }
  const inventories = await Promise.all(
    inputPaths.map(async (path) => JSON.parse(await Deno.readTextFile(path))),
  );
  const bundled = await bundleInventories(inventories);
  await Deno.mkdir(dirname(output), { recursive: true });
  await Deno.writeTextFile(output, `${JSON.stringify(bundled, null, 2)}\n`);
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}
import { dirname } from "node:path";

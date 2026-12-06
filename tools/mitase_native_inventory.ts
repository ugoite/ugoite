import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { rustTestSelectionsForLane } from "./mitase_rust_test_selection.ts";

export const NATIVE_INVENTORY_SCHEMA = "mitase/test-inventory/v2";
export const GRAPH_SCHEMA = "mitase/graph-report/v2";

export type RunnerScope = {
  provider: "vitest" | "playwright";
  scope: string;
  root: string;
};
type JsonObject = Record<string, unknown>;
type TestRecord = {
  path: string;
  name: string;
  suite: string[];
  project: null;
  harness: null;
  location: { start_line: number; end_line: number };
  applicability: "active" | "inactive" | "unknown";
};

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function safeRepoPath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\")) {
    throw new Error(`invalid repository-relative path: ${String(value)}`);
  }
  const path = value.split("/");
  if (
    value.startsWith("/") ||
    path.some((part) => part === ".." || part === ".") ||
    path.join("/") !== value
  ) {
    throw new Error(`invalid repository-relative path: ${value}`);
  }
  return value;
}

function pathKey(value: string): string[] {
  return value.split("/");
}

function comparePath(left: string, right: string): number {
  const a = pathKey(left);
  const b = pathKey(right);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return a.length - b.length;
}

async function sha256(data: Uint8Array): Promise<string> {
  const owned = new Uint8Array(data.length);
  owned.set(data);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", owned));
  return `sha256:${
    [...digest].map((value) => value.toString(16).padStart(2, "0")).join("")
  }`;
}

async function digestFile(
  root: string,
  relativePath: string,
): Promise<{ path: string; sha256: string }> {
  const path = safeRepoPath(relativePath);
  const workspace = await Deno.realPath(root);
  const resolved = await Deno.realPath(resolve(root, path));
  if (!isWithin(workspace, resolved)) {
    throw new Error(
      `repository input escapes through a symlink: ${relativePath}`,
    );
  }
  const info = await Deno.stat(resolved);
  if (!info.isFile) {
    throw new Error(`repository input is not a file: ${relativePath}`);
  }
  return { path, sha256: await sha256(await Deno.readFile(resolved)) };
}

function isWithin(parent: string, child: string): boolean {
  const childRelative = relative(parent, child);
  return childRelative === "" ||
    (!childRelative.startsWith(`..${sep}`) && childRelative !== ".." &&
      !isAbsolute(childRelative));
}

function sortedFileRecords(
  records: Map<string, string>,
): Array<{ path: string; sha256: string }> {
  return [...records].sort(([left], [right]) => comparePath(left, right)).map((
    [path, sha256],
  ) => ({ path, sha256 }));
}

export async function snapshotFingerprint(
  collections: JsonObject[],
): Promise<string> {
  const files = new Map<string, string>();
  for (const collection of collections) {
    for (const field of ["source_files", "inputs"]) {
      const records = collection[field];
      if (!Array.isArray(records)) {
        throw new Error(`collection ${field} must be an array`);
      }
      for (const raw of records) {
        const record = object(raw, `collection ${field} record`);
        const path = safeRepoPath(record.path);
        const digest = record.sha256;
        if (
          typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)
        ) {
          throw new Error(`invalid SHA-256 digest for ${path}`);
        }
        const previous = files.get(path);
        if (previous !== undefined && previous !== digest) {
          throw new Error(`conflicting input bytes for ${path}`);
        }
        files.set(path, digest);
      }
    }
  }
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for (
    const [path, digest] of [...files].sort(([left], [right]) =>
      comparePath(left, right)
    )
  ) {
    const bytes = encoder.encode(path);
    const length = new Uint8Array(8);
    new DataView(length.buffer).setBigUint64(0, BigInt(bytes.length), false);
    chunks.push(length, bytes, encoder.encode(digest));
  }
  const bytes = new Uint8Array(
    chunks.reduce((size, chunk) => size + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return await sha256(bytes);
}

async function runJson(
  label: string,
  command: string[],
  cwd: string,
  env?: Record<string, string>,
): Promise<unknown> {
  let output: Deno.CommandOutput;
  try {
    output = await new Deno.Command(command[0], {
      args: command.slice(1),
      cwd,
      env,
      stdout: "piped",
      stderr: "piped",
    }).output();
  } catch (error) {
    throw new Error(
      `could not start ${label} native listing: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!output.success) {
    throw new Error(
      `${label} native listing failed with exit status ${output.code}`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(output.stdout),
    );
  } catch {
    throw new Error(`${label} native listing did not return valid JSON`);
  }
  if (value === null || typeof value !== "object") {
    throw new Error(`${label} native listing must be a JSON object or array`);
  }
  return value;
}

async function gitRevision(root: string): Promise<string> {
  const result = await new Deno.Command("git", {
    args: ["rev-parse", "HEAD"],
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error("could not read the checked-out revision");
  }
  const revision = new TextDecoder().decode(result.stdout).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
    throw new Error("Git did not return a full lowercase object ID");
  }
  return revision;
}

async function ensureCleanCheckout(root: string): Promise<void> {
  const result = await new Deno.Command("git", {
    args: ["status", "--porcelain", "--untracked-files=all", "--", "."],
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error("could not verify that the checkout matches its revision");
  }
  if (new TextDecoder().decode(result.stdout).trim()) {
    throw new Error("inventory collection requires a clean checkout");
  }
}

async function outputOutsideWorkspace(
  root: string,
  path: string,
): Promise<string> {
  const workspace = await Deno.realPath(root);
  const absolute = resolve(path);
  const parent = dirname(absolute);
  await Deno.mkdir(parent, { recursive: true });
  const realParent = await Deno.realPath(parent);
  const output = resolve(realParent, basename(absolute));
  if (isWithin(workspace, output)) {
    throw new Error("inventory output must be outside the repository checkout");
  }
  return output;
}

export async function graphProfile(
  root: string,
  requested: string,
): Promise<JsonObject> {
  const env = Deno.env.toObject();
  delete env.MITASE_TEST_INVENTORY;
  const graph = object(
    await runJson(
      "Mitase graph",
      [resolve(root, "scripts/mitase"), "report", "graph", root],
      root,
      env,
    ),
    "Mitase graph",
  );
  if (
    graph.schema_version !== "mitase/cli/v2" ||
    graph.operation !== "report graph"
  ) {
    throw new Error("Mitase returned an unsupported graph contract");
  }
  const data = object(graph.data, "Mitase graph data");
  if (data.contract_version !== GRAPH_SCHEMA) {
    throw new Error("Mitase graph omitted the v2 profile inventory contract");
  }
  if (!Array.isArray(data.profiles)) {
    throw new Error("Mitase graph omitted configured profile records");
  }
  const matches = data.profiles.filter((raw) => {
    const profile = raw as JsonObject;
    const inventory = profile?.inventory as JsonObject | undefined;
    return inventory?.profile === requested;
  });
  if (matches.length !== 1) {
    throw new Error(
      `Mitase graph did not report exactly one configured profile ${
        JSON.stringify(requested)
      }`,
    );
  }
  return object(matches[0], "Mitase profile");
}

export function graphScopes(profile: JsonObject): RunnerScope[] {
  const inventory = object(profile.inventory, "Mitase profile inventory");
  if (!Array.isArray(inventory.scopes)) {
    throw new Error("Mitase profile omitted its discovered runner scopes");
  }
  const scopes = new Map<string, RunnerScope>();
  let denoScopeCount = 0;
  for (const raw of inventory.scopes) {
    const entry = object(raw, "Mitase runner scope");
    if (entry.provider === "deno") {
      denoScopeCount += 1;
      if (
        entry.scope !== "deno.json" || entry.root !== "tools" ||
        entry.status !== "missing"
      ) {
        throw new Error(
          "Deno inventory collection requires the supported missing scope deno.json under tools/",
        );
      }
      continue;
    }
    if (entry.provider !== "vitest" && entry.provider !== "playwright") {
      throw new Error(
        `no native collector is implemented for provider ${
          String(entry.provider)
        }`,
      );
    }
    const scope = safeRepoPath(entry.scope);
    if (typeof entry.root !== "string") {
      throw new Error(`runner scope ${scope} does not have a bounded root`);
    }
    const root = entry.root === "" || entry.root === "."
      ? "."
      : safeRepoPath(entry.root);
    const key = `${entry.provider}\0${scope}\0${root}`;
    scopes.set(key, { provider: entry.provider, scope, root });
  }
  if (denoScopeCount !== 1) {
    throw new Error(
      `Mitase graph must report exactly one supported Deno scope; found ${denoScopeCount}`,
    );
  }
  return [...scopes.values()].sort((left, right) =>
    left.provider.localeCompare(right.provider) ||
    comparePath(left.scope, right.scope) || comparePath(left.root, right.root)
  );
}

function packageManifest(scope: RunnerScope): string {
  return scope.root === "."
    ? "deno.json"
    : safeRepoPath(`${scope.root}/deno.json`);
}

async function loadJson(path: string, label: string): Promise<JsonObject> {
  try {
    return object(JSON.parse(await Deno.readTextFile(path)), label);
  } catch (error) {
    throw new Error(
      `could not parse ${label}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function packageVersion(
  root: string,
  scope: RunnerScope,
  packageName: string,
  requireTestTask: boolean,
): Promise<string> {
  const manifestPath = packageManifest(scope);
  const manifest = await loadJson(
    resolve(root, manifestPath),
    `runner manifest ${manifestPath}`,
  );
  if (requireTestTask) {
    const tasks = object(manifest.tasks, `${manifestPath}.tasks`);
    const task = tasks.test;
    if (
      typeof task !== "string" ||
      task.split(/\s+/).join(" ") !== `deno run -A ${packageName} run`
    ) {
      throw new Error(
        `runner task in ${manifestPath} is not the expected ${packageName} run task`,
      );
    }
  }
  const imports = object(manifest.imports, `${manifestPath}.imports`);
  const specifier = imports[packageName];
  if (typeof specifier !== "string" || !specifier.startsWith("npm:")) {
    throw new Error(
      `runner manifest ${manifestPath} does not pin ${packageName}`,
    );
  }
  const lock = await loadJson(resolve(root, "deno.lock"), "deno.lock");
  const locked = object(lock.specifiers, "deno.lock.specifiers")[specifier];
  if (typeof locked !== "string" || !locked) {
    throw new Error(
      `deno.lock does not resolve ${packageName} from ${manifestPath}`,
    );
  }
  const version = locked.split("_", 1)[0];
  if (!version || !/^\d/.test(version)) {
    throw new Error(`deno.lock has no exact version for ${packageName}`);
  }
  return version;
}

async function listingForScope(
  root: string,
  scope: RunnerScope,
): Promise<{ provider: string; version: string; listing: unknown }> {
  const parent = scope.scope.split("/").slice(0, -1).join("/") || ".";
  if (parent !== scope.root) {
    throw new Error(
      `runner scope ${scope.scope} is not directly under root ${scope.root}`,
    );
  }
  const cwd = resolve(root, scope.root);
  if (scope.provider === "vitest") {
    if (scope.scope.split("/").at(-1) !== "vitest.config.ts") {
      throw new Error(`unsupported Vitest configuration scope ${scope.scope}`);
    }
    const version = await packageVersion(root, scope, "vitest", true);
    const listing = await runJson("Vitest", [
      "deno",
      "run",
      "-A",
      "vitest",
      "list",
      "--json",
      "--includeTaskLocation",
      "--no-allowOnly",
    ], cwd);
    return { provider: "vitest", version, listing };
  }
  if (scope.scope.split("/").at(-1) !== "playwright.config.ts") {
    throw new Error(
      `unsupported Playwright configuration scope ${scope.scope}`,
    );
  }
  if (scope.root !== "e2e") {
    throw new Error(
      `Playwright listing is not configured for root ${scope.root}`,
    );
  }
  const version = await packageVersion(root, scope, "@playwright/test", false);
  const listing = await runJson("Playwright", [
    "deno",
    "run",
    "--node-modules-dir=none",
    "-A",
    "@playwright/test",
    "test",
    "--config",
    "playwright.config.ts",
    "--list",
    "--forbid-only",
    "--reporter=json",
  ], cwd);
  object(listing, "Playwright listing");
  return { provider: "playwright", version, listing };
}

async function testRecord(
  root: string,
  scope: RunnerScope,
  value: {
    path: unknown;
    name: unknown;
    suite?: unknown;
    project?: unknown;
    line: unknown;
    applicability: unknown;
  },
  lineCounts: Map<string, number>,
): Promise<TestRecord> {
  const path = await testRecordPath(root, value.path);
  if (
    scope.root !== "." &&
    !isWithin(resolve(root, scope.root), resolve(root, path))
  ) {
    throw new Error(
      `native test source ${path} is outside collection root ${scope.root}`,
    );
  }
  if (typeof value.name !== "string" || !value.name.trim()) {
    throw new Error("native runner returned a test with an empty name");
  }
  if (
    typeof value.line !== "number" || !Number.isSafeInteger(value.line) ||
    value.line < 1
  ) {
    throw new Error(
      `native runner returned an invalid source line for ${path}`,
    );
  }
  if (
    !(["active", "inactive", "unknown"] as unknown[]).includes(
      value.applicability,
    )
  ) {
    throw new Error("native runner returned an invalid applicability value");
  }
  if (
    value.project !== null && value.project !== undefined &&
    value.project !== ""
  ) {
    throw new Error(
      "native project identity cannot be represented by the configured Mitase project path field",
    );
  }
  let lineCount = lineCounts.get(path);
  if (lineCount === undefined) {
    const source = await Deno.readTextFile(resolve(root, path));
    const lines = source.split(/\r\n|\n|\r/);
    if (lines.at(-1) === "") lines.pop();
    lineCount = lines.length;
    lineCounts.set(path, lineCount);
  }
  if (value.line > lineCount) {
    throw new Error(`native source line exceeds ${path} length`);
  }
  const suite = Array.isArray(value.suite) ? value.suite : [];
  if (!suite.every((part) => typeof part === "string")) {
    throw new Error("native runner returned an invalid suite path");
  }
  return {
    path,
    name: value.name,
    suite: suite as string[],
    project: null,
    harness: null,
    location: { start_line: value.line, end_line: value.line },
    applicability: value.applicability as TestRecord["applicability"],
  };
}

async function testRecordPath(root: string, raw: unknown): Promise<string> {
  if (typeof raw !== "string" || !raw) {
    throw new Error("native runner omitted its exact source file");
  }
  let candidate = raw;
  if (raw.startsWith("file:")) {
    const uri = new URL(raw);
    if (
      uri.protocol !== "file:" ||
      (uri.hostname !== "" && uri.hostname !== "localhost")
    ) {
      throw new Error("native runner returned an unsupported source file URI");
    }
    candidate = decodeURIComponent(uri.pathname);
  }
  if (isAbsolute(candidate)) {
    const workspace = await Deno.realPath(root);
    const resolved = await Deno.realPath(candidate);
    if (!isWithin(workspace, resolved)) {
      throw new Error("native runner source escapes the workspace");
    }
    return safeRepoPath(relative(workspace, resolved).split(sep).join("/"));
  }
  return safeRepoPath(candidate.replace(/^\.\//, ""));
}

function stringRecord(value: unknown, label: string): JsonObject {
  return object(value, label);
}

export async function vitestRecords(
  root: string,
  scope: RunnerScope,
  value: unknown,
): Promise<TestRecord[]> {
  const listing = Array.isArray(value)
    ? value
    : object(value, "Vitest listing").records;
  if (!Array.isArray(listing)) {
    throw new Error(`Vitest ${scope.root} output omitted native records`);
  }
  const lineCounts = new Map<string, number>();
  const result: TestRecord[] = [];
  for (const raw of listing) {
    const native = stringRecord(raw, "Vitest native record");
    const path = await testRecordPath(root, native.file ?? native.path);
    if (typeof native.name !== "string" || !native.name) {
      throw new Error("Vitest output omitted its exact native fullName");
    }
    const [prefix, ...rest] = native.name.split(" > ");
    if (rest.length === 0) {
      throw new Error("Vitest fullName does not include its source file");
    }
    const name = rest.join(" > ");
    const variants = new Set([path, path.split("/").at(-1)!]);
    if (path.startsWith(`${scope.root}/`)) {
      variants.add(path.slice(scope.root.length + 1));
    }
    const normalizedPrefix = prefix.replaceAll("\\", "/");
    if (
      ![...variants].some((candidate) =>
        normalizedPrefix === candidate ||
        normalizedPrefix.endsWith(`/${candidate}`)
      )
    ) {
      throw new Error(
        "Vitest fullName does not bind to its native source file",
      );
    }
    if (!name) {
      throw new Error(
        "Vitest fullName omitted the test name after its source file",
      );
    }
    const location = object(native.location ?? {}, "Vitest source location");
    result.push(
      await testRecord(root, scope, {
        path,
        name,
        project: native.projectName || native.project || null,
        line: location.line ?? native.line,
        applicability: "active",
      }, lineCounts),
    );
  }
  return result;
}

export async function playwrightRecords(
  root: string,
  scope: RunnerScope,
  value: unknown,
): Promise<TestRecord[]> {
  const listing = object(value, "Playwright listing");
  if (!Array.isArray(listing.suites)) {
    throw new Error("Playwright output omitted its native suite tree");
  }
  const result: TestRecord[] = [];
  const lineCounts = new Map<string, number>();
  const walk = async (suites: unknown[], parents: string[]): Promise<void> => {
    for (const raw of suites) {
      const suite = object(raw, "Playwright suite");
      const line = suite.line || 0;
      if (typeof line !== "number" || !Number.isSafeInteger(line)) {
        throw new Error("Playwright output contains an invalid suite line");
      }
      const title = suite.title ?? "";
      if (typeof title !== "string") {
        throw new Error("Playwright output contains an invalid suite title");
      }
      const current = line === 0 ? parents : [...parents, title];
      const specs = suite.specs ?? [];
      if (!Array.isArray(specs)) {
        throw new Error("Playwright output contains an invalid spec list");
      }
      for (const rawSpec of specs) {
        const spec = object(rawSpec, "Playwright spec");
        if (!Array.isArray(spec.tests) || spec.tests.length !== 1) {
          throw new Error(
            "Playwright project expansion cannot be represented as an exact project path",
          );
        }
        const native = object(spec.tests[0], "Playwright project test");
        const applicability = native.expectedStatus === "passed"
          ? "active"
          : native.expectedStatus === "skipped"
          ? "inactive"
          : "unknown";
        result.push(
          await testRecord(root, scope, {
            path: spec.path ?? spec.file ?? suite.file,
            name: spec.title,
            suite: current,
            project: native.projectName || null,
            line: spec.line,
            applicability,
          }, lineCounts),
        );
      }
      if (!Array.isArray(suite.suites ?? [])) {
        throw new Error(
          "Playwright output contains an invalid nested suite list",
        );
      }
      await walk((suite.suites ?? []) as unknown[], current);
    }
  };
  await walk(listing.suites, []);
  return result;
}

export function validateTestRecords(
  provider: string,
  scope: string,
  tests: TestRecord[],
): void {
  if (tests.length === 0) {
    throw new Error(
      `native ${provider} collection for ${scope} returned no tests`,
    );
  }
  const keys = tests.map((test) =>
    JSON.stringify([
      test.path,
      test.name,
      test.suite,
      test.project,
      test.harness,
      test.location.start_line,
    ])
  );
  if (new Set(keys).size !== keys.length) {
    throw new Error(
      `native ${provider} collection contains duplicate exact identities`,
    );
  }
}

async function collectionInputs(
  root: string,
  scope: RunnerScope,
): Promise<Array<{ path: string; sha256: string }>> {
  const paths = [
    "deno.json",
    "mise.toml",
    packageManifest(scope),
    "deno.lock",
    scope.scope,
  ];
  const records = new Map<string, string>();
  for (const path of paths) {
    records.set(path, (await digestFile(root, path)).sha256);
  }
  return sortedFileRecords(records);
}

async function collectionForScope(
  root: string,
  scope: RunnerScope,
): Promise<JsonObject> {
  const { provider, version, listing } = await listingForScope(root, scope);
  const tests = provider === "vitest"
    ? await vitestRecords(root, scope, listing)
    : await playwrightRecords(root, scope, listing);
  validateTestRecords(provider, scope.scope, tests);
  const paths = [...new Set(tests.map((test) => test.path))].sort(comparePath);
  const sourceFiles = await Promise.all(
    paths.map((path) => digestFile(root, path)),
  );
  return {
    provider,
    provider_version: version,
    scope: scope.scope,
    root: scope.root === "." ? null : scope.root,
    selection: "full",
    completeness: "complete",
    source_files: sourceFiles,
    inputs: await collectionInputs(root, scope),
    tests,
  };
}

export function staticRustTests(profile: JsonObject): JsonObject[] {
  const proofs = object(profile.proofs, "Mitase profile proofs");
  if (!Array.isArray(proofs.native_tests)) {
    throw new Error("Mitase graph omitted native test identities");
  }
  return proofs.native_tests.flatMap((raw) => {
    const test = object(raw, "Mitase native test");
    const native = test.native_test as JsonObject | undefined;
    if (!native || native.provider !== "rust") return [];
    if (typeof native.harness !== "string" || !native.harness) {
      throw new Error(
        "Mitase Rust inventory omitted the native Cargo harness required to reconcile Nextest",
      );
    }
    if (!Array.isArray(test.sources) || test.sources.length !== 1) {
      throw new Error(
        "Mitase Rust identity does not resolve to one exact source span",
      );
    }
    const source = object(test.sources[0], "Mitase Rust source");
    const span = object(source.span, "Mitase Rust source span");
    const start = span.line_start;
    const end = span.line_end;
    if (
      typeof start !== "number" || !Number.isSafeInteger(start) ||
      typeof end !== "number" || !Number.isSafeInteger(end) || start < 1 ||
      end < start
    ) {
      throw new Error("Mitase Rust identity contains an invalid source span");
    }
    if (typeof native.name !== "string" || !native.name) {
      throw new Error("Mitase Rust identity omitted its native name");
    }
    if (
      !["active", "inactive", "unknown"].includes(String(test.applicability))
    ) throw new Error("Mitase Rust identity contains invalid applicability");
    return [{
      path: safeRepoPath(source.path),
      name: native.name,
      harness: native.harness,
      start_line: start,
      end_line: end,
      applicability: test.applicability,
      identity: test.identity,
    }];
  });
}

export async function cargoMetadata(root: string): Promise<JsonObject> {
  const value = object(
    await runJson("Cargo metadata", [
      "cargo",
      "metadata",
      "--no-deps",
      "--locked",
      "--format-version",
      "1",
    ], root),
    "Cargo metadata",
  );
  if (!Array.isArray(value.packages)) {
    throw new Error("Cargo metadata omitted workspace package information");
  }
  return value;
}

export async function workspaceTargets(
  root: string,
  metadata: JsonObject,
): Promise<Map<string, string>> {
  if (!Array.isArray(metadata.packages)) {
    throw new Error("Cargo metadata omitted workspace package information");
  }
  const grouped = new Map<string, string[]>();
  for (const raw of metadata.packages) {
    const pkg = object(raw, "Cargo package");
    if (typeof pkg.name !== "string" || typeof pkg.manifest_path !== "string") {
      throw new Error("Cargo metadata omitted package name or manifest path");
    }
    const manifest = await Deno.realPath(pkg.manifest_path);
    const workspace = await Deno.realPath(root);
    if (!isWithin(workspace, manifest)) continue;
    grouped.set(pkg.name, [
      ...(grouped.get(pkg.name) ?? []),
      relative(workspace, manifest).split(sep).join("/"),
    ]);
  }
  return new Map(
    [...grouped].filter(([, paths]) => paths.length === 1).map((
      [name, paths],
    ) => [name, paths[0]]),
  );
}

async function nextestListing(root: string): Promise<JsonObject> {
  return object(
    await runJson("Nextest", [
      "cargo",
      "nextest",
      "list",
      "--workspace",
      "--locked",
      "--message-format",
      "json",
    ], root),
    "Nextest listing",
  );
}

async function reconcileNextest(
  root: string,
  profile: JsonObject,
  listing: JsonObject,
  metadata: JsonObject,
): Promise<number> {
  const staticTests = staticRustTests(profile);
  if (staticTests.length === 0) return 0;
  const suites = object(listing["rust-suites"], "Nextest rust suites");
  const packageManifests = new Map<string, string[]>();
  for (const raw of metadata.packages as unknown[]) {
    const pkg = object(raw, "Cargo package");
    if (typeof pkg.name !== "string" || typeof pkg.manifest_path !== "string") {
      throw new Error("Cargo metadata omitted package name or manifest path");
    }
    const manifest = await Deno.realPath(pkg.manifest_path);
    const workspace = await Deno.realPath(root);
    if (!isWithin(workspace, manifest)) continue;
    const path = relative(workspace, manifest).split(sep).join("/");
    packageManifests.set(pkg.name, [
      ...(packageManifests.get(pkg.name) ?? []),
      path,
    ]);
  }
  const mapped = new Set<number>();
  const effectiveApplicability = staticTests.map((test) => test.applicability);
  const selectedIgnored: Array<{ harness: string; filter: string }> = [];
  for (const selection of await rustTestSelectionsForLane(root, "rust-test")) {
    if (!selection.selected || !selection.ignored || !selection.filter) {
      continue;
    }
    const manifests = packageManifests.get(selection.package) ?? [];
    if (manifests.length !== 1) {
      throw new Error(
        `Mise selected Cargo package ${selection.package} without one workspace manifest`,
      );
    }
    selectedIgnored.push({
      harness: `${manifests[0]}::${selection.target}`,
      filter: selection.filter,
    });
  }
  for (const [index, test] of staticTests.entries()) {
    const matches = selectedIgnored.filter((selection) =>
      selection.harness === test.harness &&
      (selection.filter === test.name ||
        selection.filter.endsWith(`::${test.name}`))
    );
    if (matches.length > 1) {
      throw new Error(
        `multiple Mise selections target the Rust identity ${test.harness}::${test.name}`,
      );
    }
    if (matches.length === 1) effectiveApplicability[index] = "active";
  }
  let count = 0;
  for (const [suiteId, rawSuite] of Object.entries(suites)) {
    const suite = object(rawSuite, `Nextest suite ${suiteId}`);
    const packageName = suite["package-name"];
    const binaryName = suite["binary-name"];
    if (typeof packageName !== "string" || typeof binaryName !== "string") {
      throw new Error("Nextest suite omitted target identity");
    }
    const manifests = packageManifests.get(packageName) ?? [];
    if (manifests.length !== 1) {
      throw new Error(
        `Nextest package ${
          JSON.stringify(packageName)
        } does not resolve to one workspace manifest`,
      );
    }
    const harness = `${manifests[0]}::${binaryName}`;
    const cases = object(suite.testcases, "Nextest testcases");
    for (const [name, rawStatus] of Object.entries(cases)) {
      const status = object(rawStatus, `Nextest test ${name}`);
      if (status.kind !== undefined && status.kind !== "test") {
        throw new Error("Nextest listed a non-test case");
      }
      const candidates = staticTests.flatMap((test, index) =>
        test.harness === harness &&
          (test.name === name || name.endsWith(`::${String(test.name)}`))
          ? [index]
          : []
      );
      if (candidates.length !== 1) {
        throw new Error(
          `Nextest identity ${suiteId}::${name} resolves to ${candidates.length} static Rust declarations`,
        );
      }
      const index = candidates[0];
      if (mapped.has(index)) {
        throw new Error(
          "multiple Nextest identities resolve to one static Rust declaration",
        );
      }
      let state = status.ignored === true ||
          object(status["filter-match"] ?? {}, "Nextest filter").status ===
            "does-not-match"
        ? "inactive"
        : status.ignored === false &&
            object(status["filter-match"] ?? {}, "Nextest filter").status ===
              "matches"
        ? "active"
        : "unknown";
      const selectedTaskTest = selectedIgnored.some((selection) =>
        selection.harness === harness &&
        (selection.filter === name || selection.filter.endsWith(`::${name}`))
      );
      if (selectedTaskTest && state === "inactive") state = "active";
      if (state === "unknown") {
        throw new Error(
          `Nextest did not establish applicability for ${suiteId}::${name}`,
        );
      }
      if (
        effectiveApplicability[index] !== "unknown" &&
        effectiveApplicability[index] !== state
      ) {
        throw new Error(
          `Nextest and Mitase disagree on applicability for ${suiteId}::${name}`,
        );
      }
      mapped.add(index);
      count += 1;
    }
  }
  if (listing["test-count"] !== count) {
    throw new Error(
      "Nextest listed count differs from its per-target test identities",
    );
  }
  const missing = staticTests.find((test, index) =>
    !mapped.has(index) && effectiveApplicability[index] === "active"
  );
  if (missing) {
    throw new Error(
      `Mitase marks an active Rust test absent from the full Nextest listing: ${
        String(missing.path)
      }:${String(missing.start_line)}`,
    );
  }
  const unresolved = staticTests.find((_, index) =>
    effectiveApplicability[index] === "unknown"
  );
  if (unresolved) {
    throw new Error(
      `Mitase Rust applicability remains unresolved after native Nextest listing: ${
        String(unresolved.path)
      }:${String(unresolved.start_line)}`,
    );
  }
  return count;
}

export async function buildInventoryFragment(
  root: string,
  revision: string,
  profileName: string,
): Promise<JsonObject> {
  const profile = await graphProfile(root, profileName);
  const scopes = graphScopes(profile);
  const collections = await Promise.all(
    scopes.map((scope) => collectionForScope(root, scope)),
  );
  if (staticRustTests(profile).length > 0) {
    const [metadata, listing] = await Promise.all([
      cargoMetadata(root),
      nextestListing(root),
    ]);
    await reconcileNextest(root, profile, listing, metadata);
  }
  return {
    schema: NATIVE_INVENTORY_SCHEMA,
    snapshots: [{
      revision,
      profile: profileName,
      fingerprint: await snapshotFingerprint(collections),
      collections,
      checkers: [],
    }],
  };
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  await Deno.mkdir(resolve(path, ".."), { recursive: true });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      createNew: true,
    });
    await Deno.rename(temporary, path);
  } catch (error) {
    await Deno.remove(temporary).catch(() => {});
    throw error;
  }
}

function parseArguments(
  args: string[],
): { workspace: string; revision: string; profile: string; output: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (
      !["--workspace", "--revision", "--profile", "--inventory-output"]
        .includes(key)
    ) throw new Error(`unknown argument ${key}`);
    const value = args[++index];
    if (!value || value.startsWith("--")) {
      throw new Error(`${key} requires a value`);
    }
    if (values.has(key)) throw new Error(`${key} may only be supplied once`);
    values.set(key, value);
  }
  const required = (key: string): string => {
    const value = values.get(key);
    if (!value) throw new Error(`${key} is required`);
    return value;
  };
  return {
    workspace: required("--workspace"),
    revision: required("--revision"),
    profile: required("--profile"),
    output: required("--inventory-output"),
  };
}

async function main(args: string[]): Promise<number> {
  try {
    const options = parseArguments(args);
    const root = await Deno.realPath(options.workspace);
    const revision = await gitRevision(root);
    if (options.revision !== revision) {
      throw new Error(
        "requested revision does not match the checked-out workspace",
      );
    }
    await ensureCleanCheckout(root);
    const output = await outputOutsideWorkspace(root, options.output);
    await atomicWrite(
      output,
      await buildInventoryFragment(root, revision, options.profile),
    );
    return 0;
  } catch (error) {
    console.error(
      `native inventory collection failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }
}

if (import.meta.main) Deno.exit(await main(Deno.args));

import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseXmlDocument } from "@std/xml/parse";
import type { XmlElement, XmlNode } from "@std/xml/types";
import ts from "typescript";

/**
 * Collect the native Deno Tools test inventory and execution result in one
 * unfiltered Deno test process. Inventory output follows Mitase's external
 * snapshot contract; execution details are written to a separate sidecar.
 */

export const DENO_INVENTORY_SCHEMA = "mitase/test-inventory/v2";
export const DENO_EXECUTION_SCHEMA = "mitase/test-execution/v1";
export const DENO_TOOLS_SCOPE = "deno.json";
export const DENO_TOOLS_ROOT = "tools";
export const DENO_TOOLS_PROJECT = "tools/deno.json";

export type DenoApplicability = "active" | "unknown";
export type DenoTestStatus = "passed" | "failed" | "skipped";

export interface InventoryFileDigest {
  path: string;
  sha256: string;
}

export interface DenoInventoryTest {
  path: string;
  name: string;
  suite: string[];
  project: typeof DENO_TOOLS_PROJECT;
  harness: null;
  location: { start_line: number; end_line: number };
  applicability: DenoApplicability;
}

export interface DenoToolsCollection {
  provider: "deno";
  provider_version: string;
  scope: string;
  root: string;
  selection: "full";
  completeness: "complete" | "partial";
  source_files: InventoryFileDigest[];
  inputs: InventoryFileDigest[];
  tests: DenoInventoryTest[];
}

export interface DenoInventorySnapshot {
  revision: string;
  profile: string;
  fingerprint: string;
  collections: DenoToolsCollection[];
  checkers: [];
}

export interface DenoInventoryFile {
  schema: typeof DENO_INVENTORY_SCHEMA;
  snapshots: DenoInventorySnapshot[];
}

export interface DenoExecutionTest {
  path: string;
  name: string;
  suite: string[];
  project: typeof DENO_TOOLS_PROJECT;
  harness: null;
  location: { start_line: number; end_line: number };
  status: DenoTestStatus;
  attempts: number;
  duration_ms: number;
}

export interface DenoExecutionReport {
  schema: typeof DENO_EXECUTION_SCHEMA;
  revision: string;
  run_id: string | null;
  run_attempt: number | null;
  profile: string;
  runs: [{
    provider: "deno";
    scope: string;
    project: null;
    lane: string;
    exit_code: number;
    tests: DenoExecutionTest[];
  }];
}

export interface DenoCollectionResult {
  inventory: DenoInventoryFile;
  execution: DenoExecutionReport;
}

export interface ParseDenoEvidenceOptions {
  expectedModules: readonly string[];
  tap: string;
  junit: string;
}

export interface ParsedDenoEvidence {
  completeness: "complete" | "partial";
  tests: DenoExecutionTest[];
}

interface TapCase {
  path: string;
  name: string;
  suite: string[];
  fullName: string;
  status: DenoTestStatus;
}

interface JunitCase {
  path: string;
  fullName: string;
  line: number;
  column: number;
  durationMs: number;
  status: DenoTestStatus;
  failure: boolean;
  error: boolean;
}

interface JunitSuite {
  path: string;
  cases: JunitCase[];
}

interface TapLine {
  indent: number;
  text: string;
}

/**
 * Run the repository's complete Deno Tools selection exactly once and return
 * both a Mitase inventory snapshot and sanitized result evidence.
 */
export async function collectDenoToolsInventory(options: {
  workspaceRoot: string;
  revision: string;
  profile: string;
  lane?: string;
  runId?: string | null;
  runAttempt?: number | null;
}): Promise<DenoCollectionResult> {
  const workspaceRoot = await Deno.realPath(options.workspaceRoot);
  validateSnapshotContext(options.revision, options.profile);
  validateRunContext(options.runId ?? null, options.runAttempt ?? null);
  await assertDenoWorkspaceRevision(workspaceRoot, options.revision);
  const lane = resolveDenoExecutionLane(options.lane);

  const pinnedVersion = await readPinnedDenoVersion(workspaceRoot);
  if (Deno.version.deno !== pinnedVersion) {
    throw new Error(
      `Deno collector runtime ${Deno.version.deno} does not match repository pin ${pinnedVersion}`,
    );
  }

  const expectedModules = await listDenoToolsTestModules(workspaceRoot);
  if (expectedModules.length === 0) {
    throw new Error("Deno Tools test selection resolved to no modules");
  }
  for (const path of expectedModules) {
    assertDenoTestRunIsCollectible(
      await Deno.readTextFile(`${workspaceRoot}/${path}`),
      path,
    );
  }
  const sourceFiles = await digestRepositoryFiles(
    workspaceRoot,
    expectedModules,
  );
  const inputPaths = await configuredDenoInputs(workspaceRoot);
  const inputs = await digestRepositoryFiles(workspaceRoot, inputPaths);

  const temporaryDirectory = await Deno.makeTempDir({
    prefix: "ugoite-deno-inventory-",
  });
  try {
    const junitPath = `${temporaryDirectory}/junit.xml`;
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "test",
        "-A",
        "--frozen-lockfile",
        ...expectedModules,
        "--reporter=tap",
        `--junit-path=${junitPath}`,
      ],
      cwd: workspaceRoot,
      stdout: "piped",
      stderr: "piped",
    }).output();

    let junit: string;
    try {
      junit = await Deno.readTextFile(junitPath);
    } catch {
      throw new Error(
        "Deno test did not produce its JUnit registration and execution report",
      );
    }
    const tap = new TextDecoder().decode(output.stdout);
    const parsed = parseDenoNativeEvidence({
      expectedModules,
      tap,
      junit,
    });
    const modulesAfterRun = await listDenoToolsTestModules(workspaceRoot);
    if (!sameStringArray(expectedModules, modulesAfterRun)) {
      throw new Error("Deno Tools test selection changed during collection");
    }
    const sourceFilesAfterRun = await digestRepositoryFiles(
      workspaceRoot,
      expectedModules,
    );
    const inputsAfterRun = await digestRepositoryFiles(
      workspaceRoot,
      await configuredDenoInputs(workspaceRoot),
    );
    const changedFiles = [
      ...fileDigestDifferences(sourceFiles, sourceFilesAfterRun),
      ...fileDigestDifferences(inputs, inputsAfterRun),
    ];
    if (changedFiles.length > 0) {
      throw new Error(
        `Deno inventory source or configuration changed during collection: ${
          changedFiles.join(", ")
        }`,
      );
    }
    await assertDenoWorkspaceRevision(workspaceRoot, options.revision);
    const collection: DenoToolsCollection = {
      provider: "deno",
      provider_version: pinnedVersion,
      scope: DENO_TOOLS_SCOPE,
      root: DENO_TOOLS_ROOT,
      selection: "full",
      completeness: parsed.completeness,
      source_files: sourceFiles,
      inputs,
      tests: parsed.tests.map((test) => ({
        path: test.path,
        name: test.name,
        suite: test.suite,
        project: DENO_TOOLS_PROJECT,
        harness: null,
        // Deno JUnit reports only the declaration start. The Mitase schema
        // requires an end line, so preserve that same known point there.
        location: {
          start_line: test.location.start_line,
          end_line: test.location.start_line,
        },
        applicability: test.status === "skipped" ? "unknown" : "active",
      })),
    };
    const snapshot: DenoInventorySnapshot = {
      revision: options.revision,
      profile: options.profile,
      fingerprint: await snapshotFingerprint([
        ...sourceFiles,
        ...inputs,
      ]),
      collections: [collection],
      checkers: [],
    };
    const inventory: DenoInventoryFile = {
      schema: DENO_INVENTORY_SCHEMA,
      snapshots: [snapshot],
    };
    const execution: DenoExecutionReport = {
      schema: DENO_EXECUTION_SCHEMA,
      revision: options.revision,
      run_id: options.runId ?? null,
      run_attempt: options.runAttempt ?? null,
      profile: options.profile,
      runs: [{
        provider: "deno",
        scope: DENO_TOOLS_SCOPE,
        project: null,
        lane,
        exit_code: output.code,
        tests: parsed.tests,
      }],
    };
    return { inventory, execution };
  } finally {
    await Deno.remove(temporaryDirectory, { recursive: true });
  }
}

/**
 * Join Deno's TAP hierarchy with its JUnit source locations. The two native
 * reporters must agree on every module, name, nesting path, and result.
 */
export function parseDenoNativeEvidence(
  options: ParseDenoEvidenceOptions,
): ParsedDenoEvidence {
  const expectedModules = canonicalizeExpectedModules(options.expectedModules);
  const tap = parseTap(options.tap);
  const junit = parseJunit(options.junit);
  assertSameModules(
    expectedModules,
    tap.modules,
    junit.suites.map((suite) => suite.path),
  );

  const junitCases = junit.suites.flatMap((suite) => suite.cases);
  if (tap.cases.length === 0 || junitCases.length === 0) {
    throw new Error("Deno native reports contain zero test records");
  }
  const tapByName = groupBy(
    tap.cases,
    (test) => JSON.stringify([test.path, test.fullName]),
  );
  const junitByName = groupBy(
    junitCases,
    (test) => JSON.stringify([test.path, test.fullName]),
  );
  if (!sameStringSet([...tapByName.keys()], [...junitByName.keys()])) {
    throw new Error("Deno TAP and JUnit reports list different native tests");
  }

  const tests: DenoExecutionTest[] = [];
  for (const [key, tapGroup] of tapByName) {
    const junitGroup = junitByName.get(key);
    if (!junitGroup || tapGroup.length !== junitGroup.length) {
      throw new Error("Deno TAP and JUnit native test multiplicities differ");
    }
    const structuralIdentities = new Set(
      tapGroup.map((test) => JSON.stringify([test.suite, test.name])),
    );
    if (structuralIdentities.size !== 1) {
      throw new Error(
        "Deno JUnit flattened distinct TAP identities to an ambiguous test name",
      );
    }
    const junitStatuses = junitGroup.map((test) => test.status).sort();
    const tapStatuses = tapGroup.map((test) => test.status).sort();
    if (!sameStringArray(tapStatuses, junitStatuses)) {
      throw new Error("Deno TAP and JUnit execution statuses differ");
    }
    if (
      new Set(junitGroup.map((test) => test.line)).size !== junitGroup.length
    ) {
      throw new Error(
        "Deno emitted indistinguishable native tests at the same source line",
      );
    }

    const identity = tapGroup[0];
    const orderedLocations = [...junitGroup].sort((left, right) =>
      left.line - right.line || left.column - right.column
    );
    const statusesUniform = new Set(tapStatuses).size === 1;
    if (junitGroup.length > 1 && !statusesUniform) {
      throw new Error(
        "Deno reports duplicate native names with results that cannot be joined to source locations",
      );
    }
    for (let index = 0; index < orderedLocations.length; index += 1) {
      const location = orderedLocations[index];
      const status = junitGroup.length === 1
        ? tapGroup[0].status
        : junitStatuses[index];
      tests.push({
        path: identity.path,
        name: identity.name,
        suite: identity.suite,
        project: DENO_TOOLS_PROJECT,
        harness: null,
        location: { start_line: location.line, end_line: location.line },
        status,
        attempts: 1,
        duration_ms: location.durationMs,
      });
    }
  }
  tests.sort(compareExecutionTests);
  return {
    completeness: tests.some((test) => test.status === "skipped")
      ? "partial"
      : "complete",
    tests,
  };
}

/** Compute the official Mitase snapshot fingerprint for unique file digests. */
export async function snapshotFingerprint(
  files: readonly InventoryFileDigest[],
): Promise<string> {
  const byPath = new Map<string, string>();
  for (const file of files) {
    if (!isValidDigest(file.sha256)) {
      throw new Error(`Invalid SHA-256 digest for ${file.path}`);
    }
    const previous = byPath.get(file.path);
    if (previous !== undefined && previous !== file.sha256) {
      throw new Error(`Conflicting SHA-256 digests for ${file.path}`);
    }
    byPath.set(file.path, file.sha256);
  }
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const ordered = [...byPath].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  );
  for (const [path, sha256] of ordered) {
    const pathBytes = encoder.encode(path);
    const length = new Uint8Array(8);
    new DataView(length.buffer).setBigUint64(
      0,
      BigInt(pathBytes.length),
      false,
    );
    chunks.push(length, pathBytes, encoder.encode(sha256));
  }
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${bytesToHex(new Uint8Array(digest))}`;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Resolve the one supported full Tools selection from the canonical Mise
 * task. Reject task drift instead of declaring a partial hard-coded glob full.
 */
export function denoToolsTestPattern(miseSource: string): string {
  const config = object(parseToml(miseSource));
  const tasks = object(config?.tasks);
  const task = object(tasks?.["test:tools"]);
  if (typeof task?.run !== "string") {
    throw new Error("Mise test:tools must be one direct Deno test command");
  }
  const words = task.run.trim().split(/\s+/);
  if (
    words.length !== 4 || words[0] !== "deno" || words[1] !== "test" ||
    words[2] !== "-A"
  ) {
    throw new Error(
      "Mise test:tools selection is unsupported by the collector",
    );
  }
  const pattern = words[3];
  const wildcard = pattern.indexOf("*");
  if (
    wildcard < "tools/".length ||
    pattern.indexOf("*", wildcard + 1) !== -1 ||
    pattern.slice(0, wildcard) !== "tools/" ||
    pattern.slice(wildcard + 1).includes("/") ||
    pattern.slice(wildcard + 1).length === 0
  ) {
    throw new Error("Mise test:tools must select direct files under tools/");
  }
  return pattern;
}

/** List exactly the direct test modules selected by the configured task. */
export async function listDenoToolsTestModules(
  workspaceRoot: string,
): Promise<string[]> {
  const miseSource = await Deno.readTextFile(`${workspaceRoot}/mise.toml`);
  const pattern = denoToolsTestPattern(miseSource);
  const prefix = pattern.slice(0, pattern.indexOf("*"));
  const suffix = pattern.slice(pattern.indexOf("*") + 1);
  const filenamePrefix = prefix.slice("tools/".length);
  const toolsRoot = `${workspaceRoot.replace(/[\\/]$/, "")}/tools`;
  const modules: string[] = [];
  for await (const entry of Deno.readDir(toolsRoot)) {
    if (
      entry.name.startsWith(".") || !entry.name.startsWith(filenamePrefix) ||
      !entry.name.endsWith(suffix)
    ) {
      continue;
    }
    if (!entry.isFile) {
      throw new Error("Deno Tools glob includes a non-file test module");
    }
    modules.push(`tools/${entry.name}`);
  }
  return modules.sort();
}

function parseTap(source: string): { modules: string[]; cases: TapCase[] } {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  if (lines[0] !== "TAP version 14") {
    throw new Error("Deno TAP reporter version is unsupported or missing");
  }
  const modules: string[] = [];
  const cases: TapCase[] = [];
  let currentModule: string | null = null;
  const tapLines = withoutTapDiagnostics(lines);
  let index = 1;
  let globalPlan: number | null = null;
  let rootCount = 0;
  while (index < tapLines.length) {
    const line = tapLines[index];
    if (line === "") {
      index += 1;
      continue;
    }
    const moduleName = parseTapModuleHeader(line);
    if (moduleName !== null) {
      if (globalPlan !== null) {
        throw new Error("Deno TAP contains a module after its global plan");
      }
      currentModule = moduleName;
      modules.push(moduleName);
      index += 1;
      continue;
    }
    if (line.startsWith("#") && !line.startsWith("# Subtest: ")) {
      index += 1;
      continue;
    }
    if (line.startsWith("1..")) {
      if (globalPlan !== null || currentModule === null) {
        throw new Error("Deno TAP global plan is duplicated or out of scope");
      }
      globalPlan = parsePlan(line, 0);
      index += 1;
      continue;
    }
    if (currentModule === null || globalPlan !== null) {
      throw new Error("Deno TAP contains a result outside a module block");
    }
    const rootLine = parseIndentedLine(line);
    if (rootLine.indent !== 0) {
      throw new Error("Deno TAP top-level result has unexpected indentation");
    }
    const parsed = parseTapScope(
      tapLines,
      index,
      0,
      currentModule,
      [],
      rootCount,
    );
    if (parsed.plan !== null) {
      throw new Error("Deno TAP unexpectedly declares a per-module plan");
    }
    cases.push(...parsed.cases);
    rootCount += parsed.directCount;
    index = parsed.nextIndex;
  }
  if (globalPlan === null) {
    throw new Error("Deno TAP omitted its final global plan");
  }
  if (globalPlan !== rootCount) {
    throw new Error(
      "Deno TAP global plan does not match its top-level results",
    );
  }
  if (new Set(modules).size !== modules.length) {
    throw new Error("Deno TAP repeats a test module block");
  }
  return { modules, cases };
}

function parseTapScope(
  lines: string[],
  startIndex: number,
  indent: number,
  path: string,
  suite: string[],
  startingNumber: number,
): {
  cases: TapCase[];
  nextIndex: number;
  plan: number | null;
  directCount: number;
} {
  const cases: TapCase[] = [];
  let index = startIndex;
  let plan: number | null = null;
  let directCount = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line === "") {
      index += 1;
      continue;
    }
    const parsedLine = parseIndentedLine(line);
    if (parsedLine.indent < indent) {
      break;
    }
    if (indent === 0 && parseTapModuleHeader(line) !== null) {
      break;
    }
    if (parsedLine.indent > indent) {
      throw new Error("Deno TAP result has unexpected nesting indentation");
    }
    const text = parsedLine.text;
    if (indent === 0 && text.startsWith("1..")) {
      break;
    }
    if (text.startsWith("#")) {
      const subtest = text.match(/^# Subtest: (.*)$/);
      if (!subtest || !subtest[1]) {
        index += 1;
        continue;
      }
      const parentName = subtest[1];
      const child = parseTapScope(
        lines,
        index + 1,
        indent + 4,
        path,
        [...suite, parentName],
        0,
      );
      if (child.plan === null) {
        throw new Error("Deno TAP nested subtest omitted its plan");
      }
      const parentLine = parseResultLine(lines[child.nextIndex], indent);
      if (parentLine.name !== parentName) {
        throw new Error("Deno TAP subtest label differs from its result name");
      }
      if (parentLine.number !== startingNumber + directCount + 1) {
        throw new Error("Deno TAP test point numbers are not sequential");
      }
      cases.push(...child.cases);
      cases.push({
        path,
        name: parentLine.name,
        suite,
        fullName: [...suite, parentLine.name].join(" > "),
        status: parentLine.status,
      });
      directCount += 1;
      index = child.nextIndex + 1;
      continue;
    }
    if (text.startsWith("1..")) {
      plan = parsePlan(line, indent);
      if (plan !== directCount) {
        throw new Error(
          "Deno TAP nested plan does not match its direct results",
        );
      }
      index += 1;
      break;
    }
    const result = parseResultLine(line, indent);
    if (result.number !== startingNumber + directCount + 1) {
      throw new Error("Deno TAP test point numbers are not sequential");
    }
    cases.push({
      path,
      name: result.name,
      suite,
      fullName: [...suite, result.name].join(" > "),
      status: result.status,
    });
    directCount += 1;
    index += 1;
  }
  return { cases, nextIndex: index, plan, directCount };
}

function parseResultLine(
  line: string | undefined,
  expectedIndent: number,
): { number: number; name: string; status: DenoTestStatus } {
  if (line === undefined) {
    throw new Error("Deno TAP subtest omitted its result");
  }
  const parsedLine = parseIndentedLine(line);
  if (parsedLine.indent !== expectedIndent) {
    throw new Error("Deno TAP test point has unexpected indentation");
  }
  const match = parsedLine.text.match(
    /^(not )?ok\s+(\d+)\s+-\s+(.+?)(?:\s+#\s+(SKIP|TODO)(?:\s+.*)?)?$/,
  );
  if (!match || match[4] === "TODO") {
    throw new Error("Deno TAP test point has an unsupported result shape");
  }
  const name = match[3];
  if (!name.trim()) throw new Error("Deno TAP test point has an empty name");
  const skipped = match[4] === "SKIP";
  return {
    number: Number(match[2]),
    name: skipped ? name.replace(/\s+#\s+SKIP(?:\s+.*)?$/, "") : name,
    status: skipped ? "skipped" : match[1] ? "failed" : "passed",
  };
}

function parsePlan(line: string, expectedIndent: number): number {
  const parsed = parseIndentedLine(line);
  const match = parsed.text.match(/^1\.\.(\d+)$/);
  if (parsed.indent !== expectedIndent || !match) {
    throw new Error("Deno TAP plan has an unsupported result shape");
  }
  return Number(match[1]);
}

function parseIndentedLine(line: string): TapLine {
  const match = line.match(/^( *)(.*)$/);
  if (!match) throw new Error("Deno TAP line has unsupported indentation");
  if (match[1].length % 4 !== 0) {
    throw new Error("Deno TAP indentation is not a multiple of four spaces");
  }
  return { indent: match[1].length, text: match[2] };
}

function parseTapModuleHeader(line: string): string | null {
  const match = line.match(/^# (\.\/tools\/[^\s]+_test\.ts)$/);
  return match ? normalizeModulePath(match[1]) : null;
}

function withoutTapDiagnostics(lines: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const start = lines[index].match(/^( +)---$/);
    if (!start) {
      result.push(lines[index]);
      continue;
    }
    const closing = new RegExp(`^${start[1]}\\.\\.\\.$`);
    while (index + 1 < lines.length && !closing.test(lines[index + 1])) {
      index += 1;
    }
    if (index + 1 >= lines.length) {
      throw new Error("Deno TAP diagnostic block is incomplete");
    }
    index += 1;
  }
  return result;
}

function parseJunit(source: string): { suites: JunitSuite[] } {
  const root = parseXmlDocument(source, { ignoreWhitespace: true }).root;
  if (root.name.local !== "testsuites") {
    throw new Error("Deno JUnit report root is not <testsuites>");
  }
  const suites = xmlElements(root).map((child) => parseJunitSuite(child));
  const allCases = suites.flatMap((suite) => suite.cases);
  assertMetric(root, "tests", allCases.length);
  assertMetric(
    root,
    "failures",
    allCases.filter((test) => test.failure).length,
  );
  assertMetric(root, "errors", allCases.filter((test) => test.error).length);
  if (suites.length === 0) {
    throw new Error("Deno JUnit report contains no module suites");
  }
  return { suites };
}

function parseJunitSuite(element: XmlElement): JunitSuite {
  if (element.name.local !== "testsuite") {
    throw new Error("Deno JUnit report contains an unexpected suite element");
  }
  const path = normalizeModulePath(requireAttribute(element, "name"));
  const cases = xmlElements(element).map((child) =>
    parseJunitCase(child, path)
  );
  assertMetric(element, "tests", cases.length);
  assertMetric(element, "disabled", countStatus(cases, "skipped"));
  assertMetric(
    element,
    "failures",
    cases.filter((test) => test.failure).length,
  );
  assertMetric(element, "errors", cases.filter((test) => test.error).length);
  return { path, cases };
}

function parseJunitCase(element: XmlElement, suitePath: string): JunitCase {
  if (element.name.local !== "testcase") {
    throw new Error("Deno JUnit suite contains an unexpected record element");
  }
  const path = normalizeModulePath(requireAttribute(element, "classname"));
  if (path !== suitePath) {
    throw new Error("Deno JUnit suite and testcase module paths differ");
  }
  const line = positiveInteger(requireAttribute(element, "line"), "line");
  const column = positiveInteger(requireAttribute(element, "col"), "col");
  const durationSeconds = Number(requireAttribute(element, "time"));
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
    throw new Error("Deno JUnit testcase duration is invalid");
  }
  const name = requireAttribute(element, "name");
  const statuses = xmlElements(element).map((child) => child.name.local);
  if (
    statuses.some((status) => !["skipped", "failure", "error"].includes(status))
  ) {
    throw new Error("Deno JUnit testcase has an unsupported result element");
  }
  if (statuses.length > 1) {
    throw new Error("Deno JUnit testcase reports conflicting outcomes");
  }
  const status: DenoTestStatus = statuses[0] === "skipped"
    ? "skipped"
    : statuses[0] === "failure" || statuses[0] === "error"
    ? "failed"
    : "passed";
  return {
    path,
    fullName: name,
    line,
    column,
    durationMs: Math.round(durationSeconds * 1000),
    status,
    failure: statuses[0] === "failure",
    error: statuses[0] === "error",
  };
}

function xmlElements(element: XmlElement): XmlElement[] {
  return element.children.filter((child: XmlNode): child is XmlElement =>
    child.type === "element"
  );
}

function assertMetric(
  element: XmlElement,
  key: string,
  expected: number,
): void {
  const actual = positiveOrZeroInteger(requireAttribute(element, key), key);
  if (actual !== expected) {
    throw new Error(`Deno JUnit ${key} metric does not match its records`);
  }
}

function requireAttribute(element: XmlElement, key: string): string {
  const value = element.attributes[key];
  if (value === undefined) {
    throw new Error(`Deno JUnit report omitted ${element.name.local}@${key}`);
  }
  return value;
}

function positiveInteger(value: string, label: string): number {
  const parsed = positiveOrZeroInteger(value, label);
  if (parsed === 0) throw new Error(`Deno JUnit ${label} must be positive`);
  return parsed;
}

function positiveOrZeroInteger(value: string, label: string): number {
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    throw new Error(`Deno JUnit ${label} must be an integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Deno JUnit ${label} is outside the safe integer range`);
  }
  return parsed;
}

function normalizeModulePath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !normalized.startsWith("tools/") || normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new Error("Deno native report references a module outside tools/");
  }
  return normalized;
}

/**
 * Reject focused registration and retry/repeat overrides so the one process
 * invocation represents the full test selection and every case has one
 * attempt, which Deno's reporters do not otherwise record.
 */
export function assertDenoTestRunIsCollectible(
  source: string,
  path = "<source>",
): void {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isDenoTestOnly(node.expression)) {
      throw new Error(
        `Deno.test.only in ${path} makes the full native inventory unavailable`,
      );
    }
    if (ts.isCallExpression(node) && isDenoTestRegistration(node.expression)) {
      const first = node.arguments[0];
      if (first && ts.isObjectLiteralExpression(first)) {
        for (const property of first.properties) {
          if (ts.isSpreadAssignment(property) || !property.name) {
            throw new Error("Deno test options contain unknown retry settings");
          }
          const propertyName = property.name;
          if (ts.isComputedPropertyName(propertyName)) {
            throw new Error(
              "Deno test options contain computed retry settings",
            );
          }
          const name =
            ts.isIdentifier(propertyName) || ts.isStringLiteral(propertyName)
              ? propertyName.text
              : "";
          if (name !== "retry" && name !== "repeats") continue;
          if (
            !ts.isPropertyAssignment(property) ||
            !ts.isNumericLiteral(property.initializer) ||
            property.initializer.text !== "0"
          ) {
            throw new Error(
              "Deno test retry and repeat overrides are unsupported",
            );
          }
        }
      } else if (
        first && !ts.isStringLiteral(first) &&
        !ts.isNoSubstitutionTemplateLiteral(first) &&
        !ts.isTemplateExpression(first)
      ) {
        throw new Error(
          "Deno test registration options are dynamic and unverified",
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
}

function isDenoTestOnly(expression: ts.LeftHandSideExpression): boolean {
  if (
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === "only"
  ) {
    return isDenoTestObject(expression.expression);
  }
  if (
    ts.isElementAccessExpression(expression) &&
    expression.argumentExpression &&
    ts.isStringLiteral(expression.argumentExpression) &&
    expression.argumentExpression.text === "only"
  ) {
    return isDenoTestObject(expression.expression);
  }
  return false;
}

function isDenoTestObject(expression: ts.Expression): boolean {
  if (
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === "test" &&
    ts.isIdentifier(expression.expression)
  ) {
    return expression.expression.text === "Deno";
  }
  return ts.isElementAccessExpression(expression) &&
    expression.argumentExpression !== undefined &&
    ts.isStringLiteral(expression.argumentExpression) &&
    expression.argumentExpression.text === "test" &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "Deno";
}

function isDenoTestRegistration(
  expression: ts.LeftHandSideExpression,
): boolean {
  if (ts.isPropertyAccessExpression(expression)) {
    const method = expression.name.text;
    if (method === "only" || method === "ignore") {
      return ts.isPropertyAccessExpression(expression.expression) &&
        expression.expression.expression.kind === ts.SyntaxKind.Identifier &&
        (expression.expression.expression as ts.Identifier).text === "Deno" &&
        expression.expression.name.text === "test";
    }
    return expression.expression.kind === ts.SyntaxKind.Identifier &&
      (expression.expression as ts.Identifier).text === "Deno" &&
      method === "test";
  }
  return false;
}

function canonicalizeExpectedModules(modules: readonly string[]): string[] {
  const canonical = modules.map(normalizeModulePath).sort();
  if (canonical.length === 0 || new Set(canonical).size !== canonical.length) {
    throw new Error(
      "Deno expected module list is empty or contains duplicates",
    );
  }
  return canonical;
}

function assertSameModules(
  expected: string[],
  tapModules: string[],
  junitModules: string[],
): void {
  const tap = tapModules.map(normalizeModulePath).sort();
  const junit = junitModules.map(normalizeModulePath).sort();
  if (!sameStringArray(expected, tap) || !sameStringArray(expected, junit)) {
    throw new Error(
      "Deno native reports do not cover the requested test modules",
    );
  }
}

function groupBy<T>(
  items: readonly T[],
  key: (item: T) => string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const value = key(item);
    const group = groups.get(value) ?? [];
    group.push(item);
    groups.set(value, group);
  }
  return groups;
}

function sameStringSet(left: string[], right: string[]): boolean {
  return left.length === right.length &&
    new Set(left).size === left.length &&
    new Set(right).size === right.length &&
    left.every((value) => right.includes(value));
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

function countStatus(cases: JunitCase[], status: DenoTestStatus): number {
  return cases.filter((test) => test.status === status).length;
}

function compareExecutionTests(
  left: DenoExecutionTest,
  right: DenoExecutionTest,
): number {
  return compareText(left.path, right.path) ||
    compareTextArray(left.suite, right.suite) ||
    compareText(left.name, right.name) ||
    left.location.start_line - right.location.start_line;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareTextArray(left: string[], right: string[]): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const result = compareText(left[index], right[index]);
    if (result !== 0) return result;
  }
  return left.length - right.length;
}

function validateSnapshotContext(revision: string, profile: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) {
    throw new Error(
      "Inventory revision must be a full lowercase Git object ID",
    );
  }
  if (!profile.trim()) throw new Error("Inventory profile must not be empty");
}

/** Bind inventory claims to a clean checkout of the stated Git revision. */
export async function assertDenoWorkspaceRevision(
  workspaceRoot: string,
  revision: string,
): Promise<void> {
  const checkedOut = await new Deno.Command("git", {
    args: ["rev-parse", "HEAD"],
    cwd: workspaceRoot,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!checkedOut.success) {
    throw new Error("could not read the checked-out Deno inventory revision");
  }
  const checkedOutRevision = new TextDecoder().decode(checkedOut.stdout).trim();
  if (checkedOutRevision !== revision.toLowerCase()) {
    throw new Error(
      "Deno inventory revision does not match the checked-out revision",
    );
  }
  const status = await new Deno.Command("git", {
    args: ["status", "--porcelain", "--untracked-files=all", "--", "."],
    cwd: workspaceRoot,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!status.success) {
    throw new Error("could not verify the Deno inventory checkout state");
  }
  if (new TextDecoder().decode(status.stdout).trim()) {
    throw new Error("Deno inventory collection requires a clean checkout");
  }
}

function validateRunContext(
  runId: string | null,
  runAttempt: number | null,
): void {
  if ((runId === null) !== (runAttempt === null)) {
    throw new Error("Execution run ID and attempt must be supplied together");
  }
  if (runId !== null && !runId.trim()) {
    throw new Error("Execution run ID must not be empty");
  }
  if (
    runAttempt !== null && (!Number.isSafeInteger(runAttempt) || runAttempt < 1)
  ) {
    throw new Error("Execution run attempt must be a positive integer");
  }
}

export function resolveDenoExecutionLane(lane?: string): string {
  const resolved = lane ?? "web";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(resolved)) {
    throw new Error("Deno execution lane must be a non-empty lane identifier");
  }
  return resolved;
}

async function readPinnedDenoVersion(workspaceRoot: string): Promise<string> {
  const mise = await Deno.readTextFile(`${workspaceRoot}/mise.toml`);
  const match = mise.match(/^\s*deno\s*=\s*"([^"]+)"\s*$/m);
  if (!match) {
    throw new Error("Repository Mise configuration omitted its Deno pin");
  }
  return match[1];
}

async function configuredDenoInputs(workspaceRoot: string): Promise<string[]> {
  const candidates = [
    "deno.json",
    "deno.jsonc",
    DENO_TOOLS_PROJECT,
    "tools/deno.jsonc",
    "deno.lock",
    "mise.toml",
  ];
  const inputs: string[] = [];
  for (const path of candidates) {
    try {
      const metadata = await Deno.stat(`${workspaceRoot}/${path}`);
      if (metadata.isFile) inputs.push(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  if (
    !inputs.includes(DENO_TOOLS_SCOPE) ||
    !inputs.includes(DENO_TOOLS_PROJECT) ||
    !inputs.includes("mise.toml")
  ) {
    throw new Error("Deno Tools selection inputs are incomplete");
  }
  return inputs;
}

async function digestRepositoryFiles(
  workspaceRoot: string,
  paths: string[],
): Promise<InventoryFileDigest[]> {
  const records: InventoryFileDigest[] = [];
  for (const path of [...new Set(paths)].sort()) {
    const bytes = await Deno.readFile(`${workspaceRoot}/${path}`);
    records.push({ path, sha256: await sha256Digest(bytes) });
  }
  return records;
}

function fileDigestDifferences(
  left: InventoryFileDigest[],
  right: InventoryFileDigest[],
): string[] {
  const leftByPath = new Map(left.map((file) => [file.path, file.sha256]));
  const rightByPath = new Map(right.map((file) => [file.path, file.sha256]));
  return [...new Set([...leftByPath.keys(), ...rightByPath.keys()])].sort()
    .filter((path) => leftByPath.get(path) !== rightByPath.get(path));
}

async function sha256Digest(bytes: Uint8Array): Promise<string> {
  const arrayBuffer = new Uint8Array(bytes.byteLength);
  arrayBuffer.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", arrayBuffer.buffer);
  return `sha256:${bytesToHex(new Uint8Array(digest))}`;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isValidDigest(value: string): boolean {
  return /^sha256:[a-fA-F0-9]{64}$/.test(value);
}

function parseArguments(args: string[]): {
  workspaceRoot: string;
  revision: string;
  profile: string;
  lane: string;
  runId: string | null;
  runAttempt: number | null;
  inventoryOutput: string;
  executionOutput: string;
} {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (
      !option?.startsWith("--") || value === undefined || values.has(option)
    ) {
      throw new Error("Expected unique Deno inventory option/value pairs");
    }
    values.set(option, value);
  }
  const required = [
    "--workspace",
    "--revision",
    "--profile",
    "--inventory-output",
    "--execution-output",
  ];
  for (const option of required) {
    if (!values.has(option)) {
      throw new Error(`Missing required option ${option}`);
    }
  }
  const allowed = new Set([
    ...required,
    "--lane",
    "--run-id",
    "--run-attempt",
  ]);
  if ([...values.keys()].some((option) => !allowed.has(option))) {
    throw new Error("Unknown Deno inventory option");
  }
  const runId = values.get("--run-id") ?? null;
  const runAttemptValue = values.get("--run-attempt");
  const runAttempt = runAttemptValue === undefined
    ? null
    : positiveInteger(runAttemptValue, "run-attempt");
  return {
    workspaceRoot: values.get("--workspace")!,
    revision: values.get("--revision")!,
    profile: values.get("--profile")!,
    lane: resolveDenoExecutionLane(values.get("--lane")),
    runId,
    runAttempt,
    inventoryOutput: values.get("--inventory-output")!,
    executionOutput: values.get("--execution-output")!,
  };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await Deno.writeTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const pathFromParent = relative(parent, candidate);
  return pathFromParent === "" ||
    (!isAbsolute(pathFromParent) && pathFromParent !== ".." &&
      !pathFromParent.startsWith(`..${sep}`));
}

async function ensureOutputsOutsideWorkspace(
  workspaceRoot: string,
  ...outputs: string[]
): Promise<void> {
  const resolvedRoot = resolve(workspaceRoot);
  const resolvedOutputs = outputs.map((output) => {
    if (!isAbsolute(output)) {
      throw new Error("Deno inventory output paths must be absolute");
    }
    const resolvedOutput = resolve(output);
    if (pathIsWithin(resolvedRoot, resolvedOutput)) {
      throw new Error(
        "Deno inventory outputs must be outside the repository checkout",
      );
    }
    return resolvedOutput;
  });
  if (new Set(resolvedOutputs).size !== resolvedOutputs.length) {
    throw new Error("Inventory and execution output paths must differ");
  }
  for (const output of resolvedOutputs) {
    const outputDirectory = await Deno.realPath(dirname(output));
    if (pathIsWithin(resolvedRoot, outputDirectory)) {
      throw new Error(
        "Deno inventory output directory resolves inside the checkout",
      );
    }
    try {
      const existing = await Deno.realPath(output);
      if (pathIsWithin(resolvedRoot, existing)) {
        throw new Error("Deno inventory output resolves inside the checkout");
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

function isMainModule(): boolean {
  if (!import.meta.main) return false;
  return true;
}

if (isMainModule()) {
  try {
    const args = parseArguments(Deno.args);
    args.workspaceRoot = await Deno.realPath(args.workspaceRoot);
    await ensureOutputsOutsideWorkspace(
      args.workspaceRoot,
      args.inventoryOutput,
      args.executionOutput,
    );
    const result = await collectDenoToolsInventory(args);
    await writeJson(args.inventoryOutput, result.inventory);
    await writeJson(args.executionOutput, result.execution);
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "Deno inventory collection failed",
    );
    Deno.exit(1);
  }
}

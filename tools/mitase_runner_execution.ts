import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { parse as parseXml } from "@std/xml/parse";
import type { XmlElement, XmlNode } from "@std/xml/types";
import {
  cargoMetadata,
  graphProfile,
  staticRustTests,
  workspaceTargets,
} from "./mitase_native_inventory.ts";
import { rustTestSelectionsForLane } from "./mitase_rust_test_selection.ts";

export const EXECUTION_SCHEMA = "mitase/test-execution/v1";
const VITEST_SCOPES: Record<string, string> = {
  "vitest-frontend.json": "frontend/vitest.config.ts",
  "vitest-docsite.json": "docsite/vitest.config.ts",
};
type JsonObject = Record<string, unknown>;
type NativeRustTest = {
  path: string;
  name: string;
  harness: string;
  start_line: number;
  end_line: number;
  applicability: string;
};
type RunnerRun = {
  provider: string;
  scope: string;
  project: string | null;
  lane: string;
  exit_code: number;
  tests: JsonObject[];
};

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function integer(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be an integer`);
  }
  return value;
}

function safeRepoPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.includes("\\")) {
    throw new Error(`invalid repository-relative path: ${String(value)}`);
  }
  const parts = value.split("/");
  if (
    value.startsWith("/") ||
    parts.some((part) => part === ".." || part === ".") ||
    parts.join("/") !== value
  ) {
    throw new Error(`invalid repository-relative path: ${value}`);
  }
  return value;
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const child = relative(parent, candidate);
  return child === "" ||
    (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

export async function resolveReportPath(
  root: string,
  raw: unknown,
  collectionRoot?: string,
): Promise<string> {
  if (typeof raw !== "string" || !raw) {
    throw new Error("native runner report omitted a test source path");
  }
  let candidate = raw;
  if (raw.startsWith("file:")) {
    const uri = new URL(raw);
    if (
      uri.protocol !== "file:" ||
      (uri.hostname !== "" && uri.hostname !== "localhost")
    ) {
      throw new Error("native runner report contains an unsupported file URI");
    }
    candidate = decodeURIComponent(uri.pathname);
  }
  let relativePath: string;
  if (isAbsolute(candidate)) {
    const workspace = await Deno.realPath(root);
    const path = await Deno.realPath(candidate);
    if (!pathIsWithin(workspace, path)) {
      throw new Error("native runner report source escapes the workspace");
    }
    relativePath = relative(workspace, path).split(sep).join("/");
  } else {
    relativePath = safeRepoPath(candidate.replace(/^\.\//, ""));
  }
  relativePath = safeRepoPath(relativePath);
  if (
    collectionRoot && collectionRoot !== "." &&
    !pathIsWithin(resolve(root, collectionRoot), resolve(root, relativePath))
  ) {
    relativePath = safeRepoPath(`${collectionRoot}/${relativePath}`);
  }
  const resolvedRoot = await Deno.realPath(root);
  const source = await Deno.realPath(resolve(root, relativePath));
  if (
    !pathIsWithin(resolvedRoot, source) || !(await Deno.stat(source)).isFile
  ) {
    throw new Error(
      `native runner report source is not a workspace file: ${relativePath}`,
    );
  }
  return relative(resolvedRoot, source).split(sep).join("/");
}

function positiveLine(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : null;
}

function sourceLocation(line: number | null): JsonObject | null {
  return line === null ? null : { start_line: line, end_line: line };
}

export function normalizedDuration(
  value: unknown,
  unit: "ms" | "seconds" = "ms",
): number | null {
  if (value === null || value === undefined) return null;
  let numeric: number;
  if (typeof value === "string") numeric = Number(value);
  else if (typeof value === "number" && Number.isFinite(value)) numeric = value;
  else throw new Error("native runner returned an invalid duration");
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new Error("native runner returned an invalid duration");
  }
  return Math.round(numeric * (unit === "seconds" ? 1000 : 1));
}

function testIdentityKey(
  path: string,
  suite: string[],
  name: string,
  project: string | null,
  location: JsonObject | null,
): string {
  return JSON.stringify([
    path,
    suite,
    name,
    project,
    location ? [location.start_line, location.end_line] : null,
  ]);
}

function mapArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

export async function vitestRun(
  root: string,
  report: JsonObject,
  options: { scope: string; lane: string; exitCode: number },
): Promise<RunnerRun> {
  if (!Array.isArray(report.testResults)) {
    throw new Error(`Vitest report for ${options.scope} omitted testResults`);
  }
  const collectionRoot = options.scope.split("/").slice(0, -1).join("/") || ".";
  const tests: JsonObject[] = [];
  const seen = new Set<string>();
  for (const rawFile of report.testResults) {
    const file = object(rawFile, "Vitest file result");
    const path = await resolveReportPath(root, file.name, collectionRoot);
    const projectValue = file.displayName || file.project || null;
    if (projectValue !== null && typeof projectValue !== "string") {
      throw new Error("Vitest report contains an invalid project identity");
    }
    const assertions = mapArray(file.assertionResults, "Vitest assertion list");
    for (const rawAssertion of assertions) {
      const assertion = object(rawAssertion, "Vitest assertion");
      const title = assertion.title;
      const ancestors = assertion.ancestorTitles ?? [];
      if (
        typeof title !== "string" || !title || !Array.isArray(ancestors) ||
        !ancestors.every((part) => typeof part === "string")
      ) {
        throw new Error(
          "Vitest assertion omitted its exact title or suite path",
        );
      }
      const suite = ancestors.filter((part): part is string => Boolean(part));
      const name = [...suite, title].join(" > ");
      const locationRecord = object(
        assertion.location ?? {},
        "Vitest assertion location",
      );
      const line = positiveLine(locationRecord.line);
      const location = sourceLocation(line);
      const key = testIdentityKey(
        path,
        [],
        name,
        projectValue as string | null,
        location,
      );
      if (seen.has(key)) {
        throw new Error(
          "Vitest report contains an ambiguous duplicate exact test identity",
        );
      }
      seen.add(key);
      const statuses: Record<string, string> = {
        passed: "passed",
        failed: "failed",
        pending: "skipped",
        todo: "skipped",
        skipped: "skipped",
      };
      const status = statuses[String(assertion.status)];
      if (!status) {
        throw new Error(
          `Vitest returned unsupported assertion status ${
            String(assertion.status)
          }`,
        );
      }
      tests.push({
        path,
        name,
        suite: [],
        project: projectValue,
        harness: null,
        location,
        status,
        attempts: status === "skipped" ? 0 : 1,
        duration_ms: normalizedDuration(assertion.duration),
      });
    }
  }
  return {
    provider: "vitest",
    scope: options.scope,
    project: null,
    lane: options.lane,
    exit_code: options.exitCode,
    tests,
  };
}

function playwrightStatus(value: unknown): string {
  const statuses: Record<string, string> = {
    passed: "passed",
    failed: "failed",
    skipped: "skipped",
    timedOut: "timed_out",
    interrupted: "interrupted",
  };
  const status = statuses[String(value)];
  if (!status) {
    throw new Error(
      `Playwright returned unsupported result status ${String(value)}`,
    );
  }
  return status;
}

export async function playwrightRun(
  root: string,
  report: JsonObject,
  options: { lane: string; exitCode: number },
): Promise<RunnerRun> {
  if (!Array.isArray(report.suites)) {
    throw new Error("Playwright JSON report omitted its suite tree");
  }
  const tests: JsonObject[] = [];
  const seen = new Set<string>();
  const walk = async (suites: unknown[], parents: string[]): Promise<void> => {
    for (const rawSuite of suites) {
      const suite = object(rawSuite, "Playwright suite");
      const suiteLine = suite.line || 0;
      if (typeof suiteLine !== "number" || !Number.isInteger(suiteLine)) {
        throw new Error("Playwright report contains an invalid suite line");
      }
      if (typeof (suite.title ?? "") !== "string") {
        throw new Error("Playwright report contains an invalid suite title");
      }
      const current = suiteLine === 0
        ? parents
        : [...parents, String(suite.title)];
      const specs = mapArray(suite.specs ?? [], "Playwright spec list");
      for (const rawSpec of specs) {
        const spec = object(rawSpec, "Playwright spec");
        const path = await resolveReportPath(
          root,
          spec.path || spec.file || suite.file,
          "e2e",
        );
        if (typeof spec.title !== "string" || !spec.title) {
          throw new Error("Playwright report omitted the native test title");
        }
        const line = positiveLine(spec.line);
        if (line === null) {
          throw new Error("Playwright report omitted the native test line");
        }
        const nativeTests = mapArray(spec.tests, "Playwright project tests");
        if (nativeTests.length === 0) {
          throw new Error("Playwright report omitted project-specific results");
        }
        for (const rawNative of nativeTests) {
          const native = object(rawNative, "Playwright project test");
          const project = native.projectName || null;
          if (project !== null && typeof project !== "string") {
            throw new Error(
              "Playwright report contains an invalid project identity",
            );
          }
          const key = JSON.stringify([
            path,
            current,
            spec.title,
            project,
            line,
          ]);
          if (seen.has(key)) {
            throw new Error(
              "Playwright report contains an ambiguous duplicate exact test identity",
            );
          }
          seen.add(key);
          const results = mapArray(
            native.results ?? [],
            "Playwright attempt list",
          );
          const statuses: string[] = [];
          let durationTotal = 0;
          let hasAllDurations = true;
          for (const rawResult of results) {
            const result = object(rawResult, "Playwright attempt");
            statuses.push(playwrightStatus(result.status));
            const duration = normalizedDuration(result.duration);
            if (duration === null) hasAllDurations = false;
            else durationTotal += duration;
          }
          let status: string;
          if (statuses.length === 0) {
            const unattempted = native.status;
            if (unattempted !== undefined && unattempted !== "skipped") {
              throw new Error(
                `Playwright omitted attempts for status ${String(unattempted)}`,
              );
            }
            status = unattempted === "skipped" ? "skipped" : "not_run";
          } else if (
            statuses.at(-1) === "passed" &&
            statuses.slice(0, -1).some((item) => item !== "passed")
          ) status = "flaky";
          else status = statuses.at(-1)!;
          tests.push({
            path,
            name: spec.title,
            suite: current,
            project,
            harness: null,
            location: sourceLocation(line),
            status,
            attempts: statuses.length,
            duration_ms: statuses.length > 0 && hasAllDurations
              ? durationTotal
              : null,
          });
        }
      }
      await walk(
        mapArray(suite.suites ?? [], "Playwright nested suite list"),
        current,
      );
    }
  };
  await walk(report.suites, []);
  return {
    provider: "playwright",
    scope: "e2e/playwright.config.ts",
    project: null,
    lane: options.lane,
    exit_code: options.exitCode,
    tests,
  };
}

function xmlChildren(element: XmlElement): XmlElement[] {
  return element.children.filter((child: XmlNode): child is XmlElement =>
    child.type === "element"
  );
}

function allXmlDescendants(element: XmlElement): XmlElement[] {
  const result: XmlElement[] = [];
  for (const child of xmlChildren(element)) {
    result.push(child, ...allXmlDescendants(child));
  }
  return result;
}

function parseNextestStatus(testcase: XmlElement): string {
  const children = xmlChildren(testcase).map((child) => child.name.local);
  if (children.includes("skipped")) return "skipped";
  if (children.includes("failure") || children.includes("error")) {
    return "failed";
  }
  if (
    children.some((name) =>
      ["flakyFailure", "flakyError", "rerunFailure", "rerunError"].includes(
        name,
      )
    )
  ) return "flaky";
  return "passed";
}

function nextestAttempts(testcase: XmlElement): number {
  const retries =
    xmlChildren(testcase).filter((child) =>
      ["flakyFailure", "flakyError", "rerunFailure", "rerunError"].includes(
        child.name.local,
      )
    ).length;
  return parseNextestStatus(testcase) === "skipped" && retries === 0
    ? 0
    : 1 + retries;
}

export function nextestRun(
  xml: string,
  options: { lane: string; exitCode: number },
): RunnerRun {
  let root: XmlElement;
  try {
    root = parseXml(xml, { ignoreWhitespace: true }).root;
  } catch {
    throw new Error("Nextest JUnit report is not valid XML");
  }
  const tests: JsonObject[] = [];
  const seen = new Set<string>();
  for (const element of [root, ...allXmlDescendants(root)]) {
    if (element.name.local !== "testsuite") continue;
    const suiteName = element.attributes.name;
    for (const testcase of xmlChildren(element)) {
      if (testcase.name.local !== "testcase") continue;
      const harness = testcase.attributes.classname || suiteName;
      const name = testcase.attributes.name;
      if (!harness || !name) {
        throw new Error(
          "Nextest JUnit case omitted its exact harness or test name",
        );
      }
      const key = `${harness}\0${name}`;
      if (seen.has(key)) {
        throw new Error(
          "Nextest JUnit has duplicate testcase names in one harness",
        );
      }
      seen.add(key);
      tests.push({
        path: null,
        name,
        suite: [],
        project: null,
        harness,
        location: null,
        status: parseNextestStatus(testcase),
        attempts: nextestAttempts(testcase),
        duration_ms: normalizedDuration(testcase.attributes.time, "seconds"),
      });
    }
  }
  return {
    provider: "rust",
    scope: "workspace",
    project: null,
    lane: options.lane,
    exit_code: options.exitCode,
    tests,
  };
}

const LIBTEST_CASE = /^test ([^\s]+) \.\.\. (ok|FAILED|ignored)(?:,.*)?$/;
const LIBTEST_SUMMARY =
  /^test result: (ok|FAILED)\. ([0-9]+) passed; ([0-9]+) failed; ([0-9]+) ignored; ([0-9]+) measured; ([0-9]+) filtered out; finished in ([0-9]+(?:\.[0-9]+)?)s$/;

export function libtestRun(
  output: string,
  options: {
    lane: string;
    harness: string;
    exitCode: number;
    selectedFilter?: string;
  },
): RunnerRun {
  const counts = { passed: 0, failed: 0, ignored: 0 };
  const tests: JsonObject[] = [];
  const seen = new Set<string>();
  const summaries: RegExpExecArray[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = LIBTEST_CASE.exec(line);
    if (match) {
      const [, name, statusText] = match;
      if (seen.has(name)) {
        throw new Error(
          "Cargo libtest output contains a duplicate test identity",
        );
      }
      seen.add(name);
      const status = statusText === "ok"
        ? "passed"
        : statusText === "FAILED"
        ? "failed"
        : "skipped";
      counts[status === "skipped" ? "ignored" : status] += 1;
      tests.push({
        path: null,
        name,
        suite: [],
        project: null,
        harness: options.harness,
        location: null,
        status,
        attempts: status === "skipped" ? 0 : 1,
        duration_ms: null,
      });
      continue;
    }
    const summary = LIBTEST_SUMMARY.exec(line);
    if (summary) summaries.push(summary);
  }
  if (summaries.length !== 1) {
    throw new Error(
      "Cargo libtest output must contain exactly one complete harness summary",
    );
  }
  const [, result, passed, failed, ignored, measured, filtered] = summaries[0];
  const expected = {
    passed: Number(passed),
    failed: Number(failed),
    ignored: Number(ignored),
  };
  if (Number(measured) !== 0) {
    throw new Error("Cargo libtest output reports measured cases");
  }
  if (Number(filtered) !== 0 && !options.selectedFilter) {
    throw new Error(
      "Cargo libtest output reports filtered cases without an exact task selection",
    );
  }
  if (
    JSON.stringify(counts) !== JSON.stringify(expected) ||
    Object.values(counts).reduce((sum, value) => sum + value, 0) !==
      tests.length
  ) {
    throw new Error(
      "Cargo libtest case lines do not reconcile with the harness summary",
    );
  }
  if (tests.length === 0) {
    throw new Error("Cargo libtest output did not report any test cases");
  }
  if ((result === "ok") !== (counts.failed === 0)) {
    throw new Error(
      "Cargo libtest result label conflicts with the case counts",
    );
  }
  if ((options.exitCode === 0) !== (result === "ok")) {
    throw new Error(
      "Cargo libtest exit code conflicts with the harness summary",
    );
  }
  if (options.selectedFilter) {
    const selected = tests.filter((test) =>
      test.name === options.selectedFilter ||
      String(test.name).endsWith(`::${options.selectedFilter}`)
    );
    if (selected.length !== tests.length || selected.length === 0) {
      throw new Error(
        "Cargo libtest output does not match its exact task selection",
      );
    }
  }
  return {
    provider: "rust",
    scope: options.harness,
    project: null,
    lane: options.lane,
    exit_code: options.exitCode,
    tests,
  };
}

function canonicalHarness(
  reported: string,
  tests: NativeRustTest[],
  manifests: Map<string, string>,
): string {
  if (tests.some((test) => test.harness === reported)) return reported;
  const parts = reported.split("::");
  if (parts.length !== 2 || !parts.every(Boolean)) {
    throw new Error(
      `Rust runner returned an unmappable harness ${JSON.stringify(reported)}`,
    );
  }
  const [packageName, target] = parts;
  const manifest = manifests.get(packageName);
  if (!manifest) {
    throw new Error(
      `Nextest package ${
        JSON.stringify(packageName)
      } is not one workspace package`,
    );
  }
  const canonical = `${manifest}::${target}`;
  if (!tests.some((test) => test.harness === canonical)) {
    throw new Error(
      `Nextest harness ${
        JSON.stringify(reported)
      } does not resolve to official Rust target ${JSON.stringify(canonical)}`,
    );
  }
  return canonical;
}

export function joinRustIdentity(
  run: RunnerRun,
  staticTests: NativeRustTest[],
  manifestMap: Map<string, string>,
  selectedFilter?: string,
): void {
  const mapped = new Set<string>();
  const statuses = new Map<string, string>();
  for (const test of run.tests) {
    const harness = canonicalHarness(
      String(test.harness),
      staticTests,
      manifestMap,
    );
    const name = String(test.name);
    const candidates = staticTests.filter((native) =>
      native.harness === harness &&
      (name === native.name || name.endsWith(`::${native.name}`))
    );
    if (candidates.length !== 1) {
      throw new Error(
        `Rust result ${harness}::${name} resolves to ${candidates.length} official native identities`,
      );
    }
    const native = candidates[0];
    const key = JSON.stringify([
      native.path,
      native.harness,
      native.name,
      native.start_line,
      native.end_line,
    ]);
    if (mapped.has(key)) {
      throw new Error(
        "multiple Rust runner results resolve to one official native identity",
      );
    }
    mapped.add(key);
    statuses.set(key, String(test.status));
    test.name = native.name;
    test.harness = native.harness;
    test.path = native.path;
    test.location = {
      start_line: native.start_line,
      end_line: native.end_line,
    };
  }
  const target = run.scope;
  let expected = staticTests.filter((native) =>
    target === "workspace" || native.harness === target
  );
  if (selectedFilter) {
    expected = expected.filter((native) =>
      native.name === selectedFilter ||
      selectedFilter.endsWith(`::${native.name}`)
    );
    if (expected.length !== 1) {
      throw new Error(
        `Mise exact Rust selection resolves to ${expected.length} official native identities`,
      );
    }
  }
  if (expected.length === 0) {
    throw new Error(`official graph contains no Rust identities for ${target}`);
  }
  const expectedKeys = new Set(
    expected.map((native) =>
      JSON.stringify([
        native.path,
        native.harness,
        native.name,
        native.start_line,
        native.end_line,
      ])
    ),
  );
  if (
    mapped.size !== expectedKeys.size ||
    [...mapped].some((key) => !expectedKeys.has(key))
  ) {
    throw new Error(
      `Rust runner observations cover ${mapped.size} of ${expectedKeys.size} official native identities for ${target}`,
    );
  }
  for (const native of expected) {
    const key = JSON.stringify([
      native.path,
      native.harness,
      native.name,
      native.start_line,
      native.end_line,
    ]);
    const status = statuses.get(key)!;
    const isSelectedTaskTest = selectedFilter !== undefined &&
      (native.name === selectedFilter ||
        selectedFilter.endsWith(`::${native.name}`));
    const applicability = isSelectedTaskTest ? "active" : native.applicability;
    if (applicability !== "active" && applicability !== "inactive") {
      throw new Error(
        `official Rust identity has unknown applicability: ${native.name}`,
      );
    }
    if ((applicability === "inactive") !== (status === "skipped")) {
      throw new Error(
        `Rust runner status conflicts with official applicability for ${native.harness}::${native.name}`,
      );
    }
  }
}

function xmlAttributes(element: XmlElement): Record<string, string> {
  return element.attributes;
}

export function checkerRuns(text: string, lane: string): RunnerRun[] {
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("checker evidence JSONL is empty");
  return lines.map((line, index) => {
    let row: JsonObject;
    try {
      row = object(JSON.parse(line), `checker evidence line ${index + 1}`);
    } catch {
      throw new Error(`checker evidence line ${index + 1} is not JSON`);
    }
    const task = row.task;
    const status = row.status;
    const exitCode = row.exit_code;
    const duration = row.duration;
    if (typeof task !== "string" || !task) {
      throw new Error(
        `checker evidence line ${index + 1} omitted its exact task`,
      );
    }
    if (status !== "passed" && status !== "failed") {
      throw new Error(
        `checker evidence line ${index + 1} has an invalid status`,
      );
    }
    if (
      typeof exitCode !== "number" || !Number.isSafeInteger(exitCode) ||
      exitCode < 0 || exitCode > 255
    ) {
      throw new Error(
        `checker evidence line ${index + 1} has an invalid exit code`,
      );
    }
    if ((status === "passed") !== (exitCode === 0)) {
      throw new Error(
        `checker evidence line ${
          index + 1
        } status conflicts with its exit code`,
      );
    }
    if (
      typeof duration !== "number" || !Number.isSafeInteger(duration) ||
      duration < 0
    ) {
      throw new Error(
        `checker evidence line ${index + 1} has an invalid duration`,
      );
    }
    return {
      provider: "mise",
      scope: "mise.toml",
      project: null,
      lane,
      exit_code: exitCode,
      tests: [{
        path: "mise.toml",
        name: task,
        suite: [],
        project: null,
        harness: null,
        location: null,
        status,
        attempts: 1,
        duration_ms: duration,
      }],
    };
  });
}

export async function denoRuns(
  value: unknown,
  options: {
    root: string;
    lane: string;
    revision: string;
    runId: string;
    runAttempt: number;
    profile: string;
  },
): Promise<RunnerRun[]> {
  const document = object(value, "Deno execution report");
  if (document.schema !== EXECUTION_SCHEMA) {
    throw new Error("Deno execution report has an unsupported schema");
  }
  for (
    const [field, expected] of Object.entries({
      revision: options.revision,
      run_id: options.runId,
      run_attempt: options.runAttempt,
      profile: options.profile,
    })
  ) {
    if (document[field] !== expected) {
      throw new Error(
        `Deno execution report ${field} does not match the requested run`,
      );
    }
  }
  if (!Array.isArray(document.runs) || document.runs.length === 0) {
    throw new Error(
      "Deno execution report omitted its native runner observation",
    );
  }
  const result: RunnerRun[] = [];
  for (const rawRun of document.runs) {
    const run = object(rawRun, "Deno provider run");
    if (run.provider !== "deno") {
      throw new Error("Deno execution report contains an invalid provider run");
    }
    if (run.lane !== options.lane) {
      throw new Error(
        "Deno execution report lane does not match its evidence directory",
      );
    }
    if (typeof run.scope !== "string" || !run.scope) {
      throw new Error("Deno execution report omitted its exact native scope");
    }
    if (run.project !== null && typeof run.project !== "string") {
      throw new Error(
        "Deno execution report contains an invalid project identity",
      );
    }
    const exitCode = integer(run.exit_code, "Deno runner exit code");
    if (exitCode < 0 || exitCode > 255) {
      throw new Error("Deno execution report contains an invalid exit code");
    }
    if (!Array.isArray(run.tests)) {
      throw new Error(
        "Deno execution report contains an invalid native test list",
      );
    }
    const seen = new Set<string>();
    const tests: JsonObject[] = [];
    for (const rawTest of run.tests) {
      const test = object(rawTest, "Deno native test");
      const path = await resolveReportPath(options.root, test.path);
      if (
        typeof test.name !== "string" || !test.name ||
        !Array.isArray(test.suite) || !test.suite.every((part) =>
          typeof part === "string"
        )
      ) {
        throw new Error(
          "Deno execution report omitted its exact test identity",
        );
      }
      if (!["passed", "failed", "skipped"].includes(String(test.status))) {
        throw new Error(
          "Deno execution report contains an invalid test status",
        );
      }
      if (test.project !== null && typeof test.project !== "string") {
        throw new Error(
          "Deno execution report contains an invalid test project",
        );
      }
      if (test.harness !== null && typeof test.harness !== "string") {
        throw new Error(
          "Deno execution report contains an invalid test harness",
        );
      }
      const attempts = integer(test.attempts, "Deno attempt count");
      if (attempts < 0) {
        throw new Error(
          "Deno execution report contains an invalid attempt count",
        );
      }
      const duration = test.duration_ms === null
        ? null
        : integer(test.duration_ms, "Deno duration");
      if (duration !== null && duration < 0) {
        throw new Error("Deno execution report contains an invalid duration");
      }
      let location: JsonObject | null = null;
      if (test.location !== null) {
        const loc = object(test.location, "Deno source location");
        const start = positiveLine(loc.start_line);
        const end = positiveLine(loc.end_line);
        if (start === null || end === null || end < start) {
          throw new Error(
            "Deno execution report contains an invalid source span",
          );
        }
        location = { start_line: start, end_line: end };
      }
      const key = testIdentityKey(
        path,
        test.suite as string[],
        test.name,
        test.project as string | null,
        location,
      );
      if (seen.has(key)) {
        throw new Error(
          "Deno execution report contains a duplicate native identity",
        );
      }
      seen.add(key);
      tests.push({
        path,
        name: test.name,
        suite: test.suite,
        project: test.project,
        harness: test.harness,
        location,
        status: test.status,
        attempts,
        duration_ms: duration,
      });
    }
    result.push({
      provider: "deno",
      scope: run.scope,
      project: run.project as string | null,
      lane: options.lane,
      exit_code: exitCode,
      tests,
    });
  }
  return result;
}

export function reportKind(
  name: string,
): { provider: string; scope: string } | null {
  if (name === "cargo-doctest.exit-code") {
    return { provider: "rust-doctest", scope: "workspace-doctest" };
  }
  if (
    name === "nextest.xml" ||
    (name.startsWith("nextest-") && name.endsWith(".xml"))
  ) return { provider: "rust-nextest", scope: "workspace" };
  const libtest =
    /^rust-libtest-([A-Za-z0-9][A-Za-z0-9_-]*)~([A-Za-z0-9][A-Za-z0-9_-]*)\.txt$/
      .exec(name);
  if (libtest) {
    return { provider: "rust-libtest", scope: `${libtest[1]}::${libtest[2]}` };
  }
  if (VITEST_SCOPES[name]) {
    return { provider: "vitest", scope: VITEST_SCOPES[name] };
  }
  if (name === "deno-execution.json") {
    return { provider: "deno", scope: "deno.json" };
  }
  if (name.startsWith("playwright-") && name.endsWith(".json")) {
    return { provider: "playwright", scope: "e2e/playwright.config.ts" };
  }
  if (
    name === "checkers.jsonl" ||
    (name.startsWith("checker-") && name.endsWith(".jsonl"))
  ) return { provider: "mise", scope: "mise.toml" };
  return null;
}

async function readExitCode(path: string): Promise<number> {
  let value: string;
  try {
    value = (await Deno.readTextFile(`${path}.exit-code`)).trim();
  } catch {
    throw new Error(
      `runner report ${basename(path)} is missing its exit-code sidecar`,
    );
  }
  if (!/^(0|[1-9][0-9]{0,2})$/.test(value) || Number(value) > 255) {
    throw new Error(
      `runner report ${basename(path)} has an invalid exit-code sidecar`,
    );
  }
  return Number(value);
}

async function readStatusReport(path: string): Promise<number> {
  let value: string;
  try {
    value = (await Deno.readTextFile(path)).trim();
  } catch {
    throw new Error("runner status report is not readable ASCII");
  }
  if (!/^(0|[1-9][0-9]{0,2})$/.test(value) || Number(value) > 255) {
    throw new Error("runner status report contains an invalid exit code");
  }
  return Number(value);
}

function xmlDescendants(root: XmlElement): XmlElement[] {
  const result: XmlElement[] = [];
  for (const child of xmlChildren(root)) {
    result.push(child, ...xmlDescendants(child));
  }
  return result;
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8`);
  }
}

function staticNativeTests(profile: JsonObject): NativeRustTest[] {
  return staticRustTests(profile).map((raw) => {
    const test = object(raw, "official Rust identity");
    return {
      path: String(test.path),
      name: String(test.name),
      harness: String(test.harness),
      start_line: integer(test.start_line, "Rust source start line"),
      end_line: integer(test.end_line, "Rust source end line"),
      applicability: String(test.applicability),
    };
  });
}

function readLibtestSelections(
  root: string,
  lane: string,
): Promise<Awaited<ReturnType<typeof rustTestSelectionsForLane>>> {
  return rustTestSelectionsForLane(root, lane);
}

export async function collectRuns(options: {
  root: string;
  evidenceRoot: string;
  revision: string;
  runId: string;
  runAttempt: number;
  profile: string;
}): Promise<RunnerRun[]> {
  const evidenceInfo = await Deno.stat(options.evidenceRoot).catch(() => null);
  if (!evidenceInfo?.isDirectory) {
    throw new Error("lane-scoped runner evidence directory does not exist");
  }
  const reports: Array<
    { lane: string; path: string; provider: string; scope: string }
  > = [];
  for await (const laneEntry of Deno.readDir(options.evidenceRoot)) {
    if (!laneEntry.isDirectory) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(laneEntry.name)) {
      throw new Error(
        `invalid lane directory name ${JSON.stringify(laneEntry.name)}`,
      );
    }
    const lanePath = resolve(options.evidenceRoot, laneEntry.name);
    for await (const entry of Deno.readDir(lanePath)) {
      if (!entry.isFile) continue;
      const kind = reportKind(entry.name);
      if (kind) {
        reports.push({
          lane: laneEntry.name,
          path: resolve(lanePath, entry.name),
          ...kind,
        });
      }
    }
  }
  reports.sort((left, right) => left.path.localeCompare(right.path));
  if (reports.length === 0) {
    throw new Error("no recognized native runner reports were found");
  }
  let rustTests: NativeRustTest[] | null = null;
  let manifestMap: Map<string, string> | null = null;
  if (
    reports.some(({ provider }) =>
      provider === "rust-nextest" || provider === "rust-libtest"
    )
  ) {
    rustTests = staticNativeTests(
      await graphProfile(options.root, options.profile),
    );
    manifestMap = await workspaceTargets(
      options.root,
      await cargoMetadata(options.root),
    );
  }
  const runs: RunnerRun[] = [];
  for (const item of reports) {
    if (item.provider === "mise") {
      runs.push(
        ...checkerRuns(
          decodeUtf8(await Deno.readFile(item.path), "checker evidence"),
          item.lane,
        ),
      );
      continue;
    }
    if (item.provider === "deno") {
      const parsed = JSON.parse(
        decodeUtf8(await Deno.readFile(item.path), "Deno execution report"),
      );
      runs.push(
        ...await denoRuns(parsed, {
          root: options.root,
          lane: item.lane,
          revision: options.revision,
          runId: options.runId,
          runAttempt: options.runAttempt,
          profile: options.profile,
        }),
      );
      continue;
    }
    if (item.provider === "rust-doctest") {
      runs.push({
        provider: "rust",
        scope: item.scope,
        project: null,
        lane: item.lane,
        exit_code: await readStatusReport(item.path),
        tests: [],
      });
      continue;
    }
    const exitCode = await readExitCode(item.path);
    if (item.provider === "rust-nextest" || item.provider === "rust-libtest") {
      if (!rustTests || !manifestMap) {
        throw new Error("Rust inventory join was not initialized");
      }
      let run: RunnerRun;
      let selectedFilter: string | undefined;
      if (item.provider === "rust-nextest") {
        run = nextestRun(
          decodeUtf8(await Deno.readFile(item.path), "Nextest JUnit report"),
          { lane: item.lane, exitCode },
        );
      } else {
        const harness = await libtestHarness(
          options.root,
          item.scope,
          rustTests,
          manifestMap,
        );
        const selection = (await readLibtestSelections(options.root, item.lane))
          .find((candidate) =>
            candidate.selected && candidate.exact && candidate.filter &&
            `${manifestMap!.get(candidate.package)}::${candidate.target}` ===
              harness
          );
        selectedFilter = selection?.filter ?? undefined;
        run = libtestRun(
          decodeUtf8(await Deno.readFile(item.path), "Cargo libtest capture"),
          { lane: item.lane, harness, exitCode, selectedFilter },
        );
      }
      joinRustIdentity(run, rustTests, manifestMap, selectedFilter);
      runs.push(run);
      continue;
    }
    let report: JsonObject;
    try {
      report = object(
        JSON.parse(decodeUtf8(await Deno.readFile(item.path), item.path)),
        item.path,
      );
    } catch {
      throw new Error(`${basename(item.path)} is not valid JSON`);
    }
    if (item.provider === "vitest") {
      runs.push(
        await vitestRun(options.root, report, {
          scope: item.scope,
          lane: item.lane,
          exitCode,
        }),
      );
    } else {runs.push(
        await playwrightRun(options.root, report, {
          lane: item.lane,
          exitCode,
        }),
      );}
  }
  return runs;
}

async function libtestHarness(
  root: string,
  packageTarget: string,
  tests: NativeRustTest[],
  manifests: Map<string, string>,
): Promise<string> {
  const direct = tests.find((test) => test.harness === packageTarget);
  if (direct) return direct.harness;
  const parts = packageTarget.split("::");
  if (parts.length !== 2 || !parts.every(Boolean)) {
    throw new Error("Cargo libtest report name omitted its package or target");
  }
  const [packageName, target] = parts;
  const manifest = manifests.get(packageName);
  if (!manifest) {
    throw new Error(
      `Cargo libtest package ${
        JSON.stringify(packageName)
      } is not one workspace package`,
    );
  }
  return `${manifest}::${target}`;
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
    throw new Error("could not verify the checkout matches its revision");
  }
  if (new TextDecoder().decode(result.stdout).trim()) {
    throw new Error("execution normalization requires a clean checkout");
  }
}

async function outputOutsideWorkspace(
  root: string,
  path: string,
): Promise<string> {
  const workspace = await Deno.realPath(root);
  const output = resolve(path);
  await Deno.mkdir(dirname(output), { recursive: true });
  const parent = await Deno.realPath(dirname(output));
  const resolvedOutput = resolve(parent, basename(output));
  if (pathIsWithin(workspace, resolvedOutput)) {
    throw new Error("execution output must be outside the repository checkout");
  }
  return resolvedOutput;
}

export function executionDocument(
  options: {
    revision: string;
    runId: string;
    runAttempt: number;
    profile: string;
    runs: RunnerRun[];
  },
): JsonObject {
  return {
    schema: EXECUTION_SCHEMA,
    revision: options.revision,
    run_id: options.runId,
    run_attempt: options.runAttempt,
    profile: options.profile,
    runs: options.runs,
  };
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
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
): {
  workspace: string;
  revision: string;
  runId: string;
  runAttempt: number;
  profile: string;
  evidenceRoot: string;
  output: string;
} {
  const values = new Map<string, string>();
  const options = [
    "--workspace",
    "--revision",
    "--run-id",
    "--run-attempt",
    "--profile",
    "--evidence-root",
    "--output",
  ];
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!options.includes(key)) throw new Error(`unknown argument ${key}`);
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
  const attempt = Number(required("--run-attempt"));
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("--run-attempt must be a positive integer");
  }
  const revision = required("--revision");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
    throw new Error("--revision must be a full lowercase Git object ID");
  }
  return {
    workspace: required("--workspace"),
    revision,
    runId: required("--run-id"),
    runAttempt: attempt,
    profile: required("--profile"),
    evidenceRoot: required("--evidence-root"),
    output: required("--output"),
  };
}

async function main(args: string[]): Promise<number> {
  try {
    const options = parseArguments(args);
    const root = await Deno.realPath(options.workspace);
    if (options.revision !== await gitRevision(root)) {
      throw new Error(
        "requested revision does not match the checked-out workspace",
      );
    }
    if (!options.runId) throw new Error("run ID is required");
    await ensureCleanCheckout(root);
    const evidenceRoot = await outputOutsideWorkspace(
      root,
      options.evidenceRoot,
    );
    const output = await outputOutsideWorkspace(root, options.output);
    const runs = await collectRuns({ ...options, root, evidenceRoot });
    await atomicWrite(output, executionDocument({ ...options, runs }));
    return 0;
  } catch (error) {
    console.error(
      `runner execution normalization failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }
}

if (import.meta.main) Deno.exit(await main(Deno.args));

import { dirname, relative, resolve, sep } from "node:path";

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function parseArgs(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    const value = args[++index];
    if (!key?.startsWith("--") || !value || value.startsWith("--")) {
      throw new Error("invalid startup measurement arguments");
    }
    result.set(key, value);
  }
  return result;
}

function required(values: Map<string, string>, key: string): string {
  const value = values.get(key);
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join(
    "",
  );
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]),
  );
}

async function sha256(parts: Uint8Array[]): Promise<string> {
  const total = parts.reduce((size, part) => size + part.length, 0);
  const input = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    input.set(part, offset);
    offset += part.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return bytesToHex(digest);
}

async function fixtureDigest(root: string): Promise<string> {
  const workspace = await Deno.realPath(root);
  const spaces = resolve(root, "spaces");
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    for await (const entry of Deno.readDir(directory)) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory) await walk(path);
      else if (entry.isFile) files.push(path);
    }
  }
  await walk(spaces);
  files.sort((left, right) =>
    relative(workspace, left).localeCompare(relative(workspace, right))
  );
  const encoder = new TextEncoder();
  const content: Uint8Array[] = [];
  for (const path of files) {
    content.push(
      encoder.encode(relative(workspace, path).split(sep).join("/")),
    );
    content.push(new Uint8Array([0]));
    content.push(await Deno.readFile(path));
  }
  return await sha256(content);
}

async function verifyFixture(
  root: string,
  expectedText: string,
  reuse: boolean,
): Promise<void> {
  const expected = object(JSON.parse(expectedText), "fixture marker contract");
  const markerPath = resolve(root, ".ugoite-startup-measurement-fixture.json");
  const actualDigest = await fixtureDigest(root);
  if (reuse) {
    const marker = object(
      JSON.parse(await Deno.readTextFile(markerPath)),
      "startup fixture marker",
    );
    for (const [key, value] of Object.entries(expected)) {
      if (marker[key] !== value) {
        throw new Error(
          "Retained startup fixture does not match the expected seeds and counts",
        );
      }
    }
    if (marker.space_contents_sha256 !== actualDigest) {
      throw new Error(
        "Retained startup fixture contents changed since it was seeded",
      );
    }
  } else {
    const marker = { ...expected, space_contents_sha256: actualDigest };
    await Deno.writeTextFile(
      markerPath,
      `${JSON.stringify(sortKeys(marker))}\n`,
    );
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function writeReport(options: {
  output: string;
  sourceSha: string;
  runs: number;
  root: string;
  logDir: string;
  sourceCommitSha: string;
  sourceTreeSha: string;
  sourceIdKind: string;
}): Promise<void> {
  const measurements: Record<string, unknown>[] = [];
  const auditEventCountsBySpace: Record<string, number> = {};
  let auditEventCount = 0;
  const logNames: string[] = [];
  for await (const entry of Deno.readDir(options.logDir)) {
    if (entry.isFile && /^run-[0-9]+\.log$/.test(entry.name)) {
      logNames.push(entry.name);
    }
  }
  logNames.sort();
  for (const name of logNames) {
    const numberMatch = /^run-([0-9]+)\.log$/.exec(name)!;
    const events: Record<string, unknown>[] = [];
    for (
      const line of (await Deno.readTextFile(resolve(options.logDir, name)))
        .split(/\r?\n/)
    ) {
      try {
        const value = JSON.parse(line);
        if (isObject(value) && value.event === "ugoite.startup.phase") {
          events.push(value);
        }
      } catch {
        // Server diagnostics are not JSON and are excluded from the measurement report.
      }
    }
    const checkpoint = events.find((event) =>
      event.phase === "audit_chain_verification"
    );
    const used = checkpoint?.checkpoint_used;
    measurements.push({
      run: Number(numberMatch[1]),
      cache_state: Number(numberMatch[1]) === 1
        ? "first_process"
        : "subsequent_process",
      audit_checkpoint: used === true
        ? "verified"
        : used === false
        ? "full_verification"
        : "not_reported",
      phases: events,
    });
  }
  const spacesDir = resolve(options.root, "spaces");
  try {
    for await (const entry of Deno.readDir(spacesDir)) {
      if (!entry.isDirectory) continue;
      const auditPath = resolve(spacesDir, entry.name, "audit/events.jsonl");
      let text: string;
      try {
        text = await Deno.readTextFile(auditPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      const count = text.split(/\r?\n/).filter((line) => line.trim()).length;
      auditEventCount += count;
      auditEventCountsBySpace[entry.name] = count;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const report = {
    schema_version: 1,
    measured_at: new Date().toISOString(),
    command: "mise run measure:startup",
    source_sha: options.sourceSha,
    source_commit_sha: options.sourceCommitSha,
    source_tree_sha: options.sourceTreeSha,
    source_id_kind: options.sourceIdKind,
    fixture: {
      seed: { "startup-space-a": 3146001, "startup-space-b": 3144001 },
      entries: 10000,
      space_entry_counts: { "startup-space-a": 6000, "startup-space-b": 4000 },
      audit_event_count: auditEventCount,
      audit_event_counts_by_space_uid: auditEventCountsBySpace,
    },
    runner: {
      os: `${Deno.build.os}-${Deno.osRelease()}`,
      architecture: Deno.build.arch,
    },
    process_runs: measurements,
    scope:
      "Process-cold and subsequent-process timings; OS page cache is not controlled.",
  };
  await Deno.mkdir(dirname(options.output), { recursive: true });
  await Deno.writeTextFile(
    options.output,
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.error(`Wrote startup measurement: ${options.output}`);
}

async function main(args: string[]): Promise<void> {
  const [operation, ...rest] = args;
  const values = parseArgs(rest);
  if (operation === "verify-fixture") {
    await verifyFixture(
      required(values, "--root"),
      required(values, "--expected"),
      required(values, "--reuse") === "true",
    );
    return;
  }
  if (operation === "write-report") {
    await writeReport({
      output: required(values, "--output"),
      sourceSha: required(values, "--source-sha"),
      runs: Number(required(values, "--runs")),
      root: required(values, "--root"),
      logDir: required(values, "--log-dir"),
      sourceCommitSha: required(values, "--source-commit-sha"),
      sourceTreeSha: required(values, "--source-tree-sha"),
      sourceIdKind: required(values, "--source-id-kind"),
    });
    return;
  }
  throw new Error(`unknown startup measurement operation ${String(operation)}`);
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}

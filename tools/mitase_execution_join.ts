import { parse as parseToml, type TomlTable } from "smol-toml";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

const GRAPH_SCHEMA = "mitase/cli/v2";
const GRAPH_CONTRACT = "mitase/graph-report/v2";
const INVENTORY_SCHEMA = "mitase/test-inventory/v2";
const EXECUTION_SCHEMA = "mitase/test-execution/v1";
const OUTPUT_SCHEMA = "ugoite/mitase-execution-join/v1";

type JsonObject = Record<string, unknown>;
type NativeIdentity = {
  provider: string;
  name: string;
  suite: string[];
  project: string | null;
  harness: string | null;
  sources: Array<
    { path: string; startLine: number | null; endLine: number | null }
  >;
};
type Owner = {
  identity: string;
  kind: "native-test" | "checker";
  native?: NativeIdentity;
  checkerTask?: string;
  expectedLanes: string[];
};
type ExecutionEvent = {
  profile: string;
  revision: string;
  runId: string;
  attempt: number;
  lane: string;
  provider: string;
  scope: string;
  exitCode: number;
  identity: string;
  status: string;
  attempts: number;
  rawRun: JsonObject;
  rawTest: JsonObject;
};
type PlaywrightSelection = {
  lane: string;
  paths: string[];
  grep: RegExp | null;
  grepInvert: RegExp | null;
};

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function nullableString(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return string(value, label);
}

function asRecord(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function equalStrings(left: string[], right: string[]): boolean {
  return left.length === right.length &&
    left.every((item, index) => item === right[index]);
}

function identityForNative(record: NativeIdentity): string {
  return JSON.stringify([
    record.provider,
    record.name,
    record.suite,
    record.project,
    record.harness,
    record.sources.map((
      source,
    ) => [source.path, source.startLine, source.endLine]),
  ]);
}

function readSpan(
  value: unknown,
  label: string,
): { startLine: number | null; endLine: number | null } {
  if (value === null || value === undefined) {
    return { startLine: null, endLine: null };
  }
  const span = object(value, label);
  const start = span.start_line ?? span.line_start;
  const end = span.end_line ?? span.line_end;
  if (start === undefined && end === undefined) {
    return { startLine: null, endLine: null };
  }
  if (
    !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
    (start as number) < 1 || (end as number) < (start as number)
  ) {
    throw new Error(`${label} must contain a valid start_line and end_line`);
  }
  return { startLine: start as number, endLine: end as number };
}

function readNativeTest(
  value: unknown,
  label: string,
  sourcesValue: unknown,
): NativeIdentity {
  const record = object(value, label);
  const provider = string(record.provider, `${label}.provider`);
  const name = string(record.name, `${label}.name`);
  const suiteRaw = record.suite ?? [];
  const suite = array(suiteRaw, `${label}.suite`).map((part, index) =>
    string(part, `${label}.suite[${index}]`)
  );
  const project = nullableString(record.project, `${label}.project`);
  const harness = nullableString(record.harness, `${label}.harness`);
  const sources = array(sourcesValue, `${label} sources`).map((raw, index) => {
    const sourceLabel = `${label}.sources[${index}]`;
    const source = object(raw, sourceLabel);
    const path = string(source.path, `${sourceLabel}.path`);
    const span = readSpan(source.span, `${sourceLabel}.span`);
    return { path, ...span };
  });
  if (sources.length === 0) {
    throw new Error(`${label} has no exact source identity`);
  }
  return { provider, name, suite, project, harness, sources };
}

function validateGraph(
  value: unknown,
  expectedRevision: string,
): { snapshotId: string; profiles: JsonObject[] } {
  const envelope = object(value, "graph envelope");
  if (
    envelope.schema_version !== GRAPH_SCHEMA ||
    envelope.operation !== "report graph"
  ) {
    throw new Error(
      `graph must be the official ${GRAPH_SCHEMA} report graph envelope`,
    );
  }
  if (envelope.status !== "complete") {
    throw new Error("Mitase graph is not complete");
  }
  const data = object(envelope.data, "graph.data");
  if (data.contract_version !== GRAPH_CONTRACT) {
    throw new Error(`graph data must use ${GRAPH_CONTRACT}`);
  }
  const snapshotId = string(data.snapshot_id, "graph.data.snapshot_id");
  if (snapshotId !== expectedRevision) {
    throw new Error("graph snapshot does not match the plan head revision");
  }
  const profiles = array(data.profiles, "graph.data.profiles").map((
    entry,
    index,
  ) => object(entry, `graph.data.profiles[${index}]`));
  if (profiles.length === 0) {
    throw new Error("graph has no configured profiles");
  }
  const names = profiles.map((profile, index) =>
    string(profile.profile, `graph.data.profiles[${index}].profile`)
  );
  if (new Set(names).size !== names.length) {
    throw new Error("graph repeats a configured profile");
  }
  return { snapshotId, profiles };
}

function validatePlan(
  value: unknown,
): { headSha: string; groups: Set<string>; report: JsonObject } {
  const plan = object(value, "impact plan");
  if (plan.schemaVersion !== 1) {
    throw new Error("impact plan must use schemaVersion 1");
  }
  const headSha = string(plan.headSha, "impact plan.headSha");
  if (!/^[0-9a-f]{40,64}$/i.test(headSha)) {
    throw new Error("impact plan headSha is not a full Git object ID");
  }
  const candidates = array(plan.candidateLanes, "impact plan.candidateLanes")
    .map((item, index) => string(item, `candidateLanes[${index}]`));
  const valid = new Set([
    "native-inventory",
    "rust-check",
    "rust-test",
    "web",
    "artifacts",
    "docsite-nav",
    "cp1-acceptance",
  ]);
  for (const candidate of candidates) {
    if (!valid.has(candidate)) {
      throw new Error(
        `impact plan contains unknown candidate lane ${candidate}`,
      );
    }
  }
  if (new Set(candidates).size !== candidates.length) {
    throw new Error("impact plan repeats a candidate lane");
  }
  const groups = new Set(candidates);
  if (!groups.has("native-inventory")) {
    throw new Error(
      "impact plan omitted the always-running native-inventory lane",
    );
  }
  if (plan.scope === "all") {
    for (const lane of valid) {
      if (!groups.has(lane)) {
        throw new Error(`all-lanes plan omitted ${lane}`);
      }
    }
  } else if (plan.scope !== "scoped") {
    throw new Error("impact plan scope must be all or scoped");
  }
  return { headSha, groups, report: plan };
}

function parseNativeRecord(
  value: unknown,
  label: string,
): {
  identity: string;
  native: NativeIdentity;
  applicability: string;
  status: string;
} {
  const record = object(value, label);
  const identity = string(record.identity, `${label}.identity`);
  const native = readNativeTest(
    record.native_test,
    `${label}.native_test`,
    record.sources,
  );
  const applicability = string(record.applicability, `${label}.applicability`);
  const status = string(record.status, `${label}.status`);
  if (applicability === "unknown" || status === "unknown") {
    throw new Error(`${label} has unknown applicability or ownership`);
  }
  return { identity, native, applicability, status };
}

function validateInventory(
  value: unknown,
  revision: string,
  profileNames: string[],
): Map<string, JsonObject> {
  const inventory = object(value, "inventory");
  if (inventory.schema !== INVENTORY_SCHEMA) {
    throw new Error(`inventory must use ${INVENTORY_SCHEMA}`);
  }
  const snapshots = array(inventory.snapshots, "inventory.snapshots").map((
    item,
    index,
  ) => object(item, `inventory.snapshots[${index}]`));
  const byProfile = new Map<string, JsonObject>();
  for (const snapshot of snapshots) {
    const snapshotRevision = string(
      snapshot.revision,
      "inventory snapshot revision",
    );
    const profile = string(snapshot.profile, "inventory snapshot profile");
    if (snapshotRevision !== revision) continue;
    if (byProfile.has(profile)) {
      throw new Error(
        `inventory contains duplicate snapshots for profile ${profile}`,
      );
    }
    string(snapshot.fingerprint, `inventory ${profile}.fingerprint`);
    const collections = array(
      snapshot.collections,
      `inventory ${profile}.collections`,
    );
    for (const [index, raw] of collections.entries()) {
      const collection = object(
        raw,
        `inventory ${profile}.collections[${index}]`,
      );
      if (collection.completeness !== "complete") {
        throw new Error(`inventory ${profile} has an incomplete collection`);
      }
      if (
        collection.selection !== undefined && collection.selection !== "full"
      ) {
        throw new Error(
          `inventory ${profile} has a non-full collection selection`,
        );
      }
    }
    const checkers = array(
      snapshot.checkers ?? [],
      `inventory ${profile}.checkers`,
    );
    for (const [index, raw] of checkers.entries()) {
      const collection = object(raw, `inventory ${profile}.checkers[${index}]`);
      for (
        const checkerRaw of array(
          collection.checkers,
          `inventory ${profile}.checkers[${index}].checkers`,
        )
      ) {
        const checker = object(checkerRaw, `inventory ${profile} checker`);
        if (checker.applicability === "unknown") {
          throw new Error(
            `inventory ${profile} contains a checker with unknown applicability`,
          );
        }
      }
    }
    byProfile.set(profile, snapshot);
  }
  const actual = [...byProfile.keys()].sort();
  const expected = [...profileNames].sort();
  if (!equalStrings(actual, expected)) {
    throw new Error(
      "inventory snapshots do not exactly cover every configured graph profile at the requested revision",
    );
  }
  return byProfile;
}

function sourceFilesForNative(native: NativeIdentity): string[] {
  return [...new Set(native.sources.map((source) => source.path))];
}

function profileOwners(
  profile: JsonObject,
  inventory: JsonObject,
  groups: Set<string>,
  laneModel: LaneModel,
  observedLanes: Set<string>,
): Owner[] {
  const profileName = string(profile.profile, "profile.profile");
  const profileInventory = object(
    profile.inventory,
    `profile ${profileName}.inventory`,
  );
  if (profileInventory.completeness !== "complete") {
    throw new Error(`graph profile ${profileName} has incomplete inventory`);
  }
  for (
    const [index, raw] of array(
      profileInventory.scopes,
      `profile ${profileName}.inventory.scopes`,
    ).entries()
  ) {
    const scope = object(
      raw,
      `profile ${profileName} inventory scope ${index}`,
    );
    if (scope.status !== "complete") {
      throw new Error(
        `graph profile ${profileName} contains an incomplete inventory scope`,
      );
    }
  }

  const nativeTests = array(
    object(profile.proofs, `profile ${profileName}.proofs`).native_tests,
    `profile ${profileName}.proofs.native_tests`,
  )
    .map((raw, index) =>
      parseNativeRecord(
        raw,
        `profile ${profileName}.proofs.native_tests[${index}]`,
      )
    );
  if (
    new Set(nativeTests.map((record) => record.identity)).size !==
      nativeTests.length
  ) {
    throw new Error(`graph profile ${profileName} repeats a native identity`);
  }
  const nativeByIdentity = new Map(
    nativeTests.map((record) => [record.identity, record]),
  );
  const checkerByIdentity = new Map<
    string,
    { task: string; applicability: string }
  >();
  for (
    const collectionRaw of array(
      inventory.checkers ?? [],
      `inventory ${profileName}.checkers`,
    )
  ) {
    const collection = object(
      collectionRaw,
      `inventory ${profileName}.checker collection`,
    );
    if (collection.provider !== "mise") continue;
    for (
      const checkerRaw of array(
        collection.checkers,
        `inventory ${profileName}.mise.checkers`,
      )
    ) {
      const checker = object(checkerRaw, `inventory ${profileName}.checker`);
      const manifest = string(checker.manifest, "checker.manifest");
      const task = string(checker.name, "checker.name");
      const identity = `declared:${manifest}::check::${task}`;
      checkerByIdentity.set(identity, {
        task,
        applicability: string(checker.applicability, "checker.applicability"),
      });
    }
  }

  const obligations = array(
    object(profile.proofs, `profile ${profileName}.proofs`).obligations,
    `profile ${profileName}.proofs.obligations`,
  );
  const ownerIds = new Set<string>();
  for (const [obligationIndex, raw] of obligations.entries()) {
    const obligation = object(
      raw,
      `profile ${profileName}.obligations[${obligationIndex}]`,
    );
    const assessment = object(
      obligation.assessment,
      `profile ${profileName}.obligations[${obligationIndex}].assessment`,
    );
    for (
      const [proofIndex, proofRaw] of array(assessment.proofs, "proofs")
        .entries()
    ) {
      const proof = object(proofRaw, `proofs[${proofIndex}]`);
      for (
        const [ownerIndex, ownerRaw] of array(proof.owners, "proof.owners")
          .entries()
      ) {
        const owner = object(ownerRaw, `proof.owners[${ownerIndex}]`);
        ownerIds.add(string(owner.identity, "proof owner identity"));
      }
    }
  }

  const owners: Owner[] = [];
  for (const identity of ownerIds) {
    const nativeRecord = nativeByIdentity.get(identity);
    if (nativeRecord) {
      if (
        nativeRecord.status !== "owned" ||
        nativeRecord.applicability !== "active"
      ) {
        throw new Error(
          `official graph owner ${identity} is not an active owned native test in ${profileName}`,
        );
      }
      const lanes = inferNativeLanes(
        nativeRecord.native,
        profileName,
        laneModel,
      );
      const plannedLanes = lanes.filter((lane) =>
        isPlannedLane(lane, groups, laneModel)
      );
      const observedPlanned = plannedLanes.filter((lane) =>
        observedLanes.has(lane)
      );
      if (observedPlanned.length > 1) {
        throw new Error(
          `active owner ${identity} has multiple observed lane selections in ${profileName}`,
        );
      }
      if (observedPlanned.length === 0 && plannedLanes.length > 1) {
        throw new Error(
          `active owner ${identity} has ambiguous planned lanes in ${profileName}`,
        );
      }
      const expectedLanes = observedPlanned.length === 1
        ? observedPlanned
        : plannedLanes;
      if (expectedLanes.length > 0) {
        owners.push({
          identity,
          kind: "native-test",
          native: nativeRecord.native,
          expectedLanes,
        });
      }
      continue;
    }
    const checker = checkerByIdentity.get(identity);
    if (checker) {
      if (checker.applicability !== "active") {
        throw new Error(
          `official graph checker owner ${identity} is not active`,
        );
      }
      const ancestryLanes = laneModel.checkerLanes.get(checker.task) ?? [];
      if (ancestryLanes.length !== 1) {
        throw new Error(
          `checker owner ${identity} does not have one direct CI lane ancestry`,
        );
      }
      const plannedLanes = ancestryLanes.filter((lane) =>
        isPlannedLane(lane, groups, laneModel)
      );
      const selected = plannedLanes.filter((lane) => observedLanes.has(lane));
      if (selected.length > 1) {
        throw new Error(
          `checker owner ${identity} has multiple observed lane selections`,
        );
      }
      if (selected.length === 0 && plannedLanes.length > 1) {
        throw new Error(
          `checker owner ${identity} has ambiguous planned lanes`,
        );
      }
      const expectedLanes = selected.length === 1 ? selected : plannedLanes;
      if (expectedLanes.length > 0) {
        owners.push({
          identity,
          kind: "checker",
          checkerTask: checker.task,
          expectedLanes,
        });
      }
      continue;
    }
    throw new Error(
      `official graph owner ${identity} has no exact native or checker inventory identity in ${profileName}`,
    );
  }
  return owners;
}

type LaneModel = {
  workspaceRoot: string;
  laneGroups: Map<string, string[]>;
  checkerLanes: Map<string, string[]>;
  playwrightSelections: PlaywrightSelection[];
  rustWorkspaceLanes: string[];
  rustTargetLanes: Map<string, string[]>;
};

function candidateGroupsForJob(
  job: JsonObject,
  candidateGroups: Set<string>,
): string[] {
  const condition = typeof job.if === "string" ? job.if : "";
  const selected: string[] = [];
  for (const group of candidateGroups) {
    const flag = group.replaceAll("-", "_");
    if (condition.includes(`plan_${flag}`)) selected.push(group);
  }
  return selected;
}

function collectTaskNames(value: unknown, output: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectTaskNames(item, output);
  } else if (asRecord(value)) {
    const record = value as JsonObject;
    if (typeof record.task === "string") output.push(record.task);
    if (record.tasks !== undefined) collectTaskNames(record.tasks, output);
  }
}

function taskRunRoots(
  taskName: string,
  tasks: JsonObject,
  visited = new Set<string>(),
): string[] {
  if (visited.has(taskName)) return [];
  visited.add(taskName);
  const task = asRecord(tasks[taskName]);
  if (!task) return [];
  const roots: string[] = [];
  collectTaskNames(task.run, roots);
  for (const nested of roots) {
    roots.push(...taskRunRoots(nested, tasks, visited));
  }
  if (typeof task.run === "string") {
    for (
      const match of task.run.matchAll(
        /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
      )
    ) roots.push(match[1]);
  }
  return roots;
}

function taskDescendants(
  taskName: string,
  tasks: JsonObject,
  visited = new Set<string>(),
): string[] {
  if (visited.has(taskName)) return [];
  visited.add(taskName);
  const task = asRecord(tasks[taskName]);
  if (!task) return [];
  const direct: string[] = [];
  collectTaskNames(task.run, direct);
  for (const nested of direct) {
    direct.push(...taskDescendants(nested, tasks, visited));
  }
  if (typeof task.run === "string") {
    for (
      const match of task.run.matchAll(
        /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
      )
    ) {
      direct.push(match[1], ...taskDescendants(match[1], tasks, visited));
    }
  }
  return [...new Set(direct)];
}

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  const record = asRecord(value);
  return record ? Object.values(record).flatMap(collectStrings) : [];
}

function taskCommandClosure(
  root: string,
  taskName: string,
  tasks: JsonObject,
  visited = new Set<string>(),
): string[] {
  if (visited.has(taskName)) return [];
  visited.add(taskName);
  const task = asRecord(tasks[taskName]);
  if (!task) {
    throw new Error(`task ancestry references missing Mise task ${taskName}`);
  }
  const commands: string[] = [];
  const nested: string[] = [];
  collectTaskNames(task.run, nested);
  for (const child of nested) {
    commands.push(...taskCommandClosure(root, child, tasks, visited));
  }
  const strings = typeof task.run === "string"
    ? [task.run]
    : collectStrings(task.run);
  for (const command of strings) {
    commands.push(command);
    for (
      const match of command.matchAll(
        /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
      )
    ) {
      commands.push(...taskCommandClosure(root, match[1], tasks, visited));
    }
    for (
      const match of command.matchAll(/\bbash\s+([A-Za-z0-9_./-]+\.sh)/g)
    ) {
      const scriptPath = `${root}/${match[1]}`;
      try {
        const source = Deno.readTextFileSync(scriptPath);
        commands.push(source);
        for (
          const childTask of source.matchAll(
            /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
          )
        ) {
          commands.push(
            ...taskCommandClosure(root, childTask[1], tasks, visited),
          );
        }
        for (
          const nestedScript of source.matchAll(
            /\bbash\s+([A-Za-z0-9_./-]+\.sh)/g,
          )
        ) {
          const nestedPath = `${root}/${nestedScript[1]}`;
          try {
            const nestedSource = Deno.readTextFileSync(nestedPath);
            commands.push(nestedSource);
            for (
              const childTask of nestedSource.matchAll(
                /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
              )
            ) {
              commands.push(
                ...taskCommandClosure(root, childTask[1], tasks, visited),
              );
            }
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
  }
  return commands;
}

function cargoPackageManifests(root: string): Map<string, string> {
  const result = new Map<string, string>();
  let workspace: TomlTable;
  try {
    workspace = parseToml(
      Deno.readTextFileSync(`${root}/Cargo.toml`),
    ) as TomlTable;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return result;
    throw error;
  }
  const workspaceTable = asRecord(workspace.workspace);
  const members = Array.isArray(workspaceTable?.members)
    ? workspaceTable.members
    : [];
  for (const member of members) {
    if (
      typeof member !== "string" || member.includes("*") ||
      member.startsWith("!")
    ) continue;
    const manifestPath = `${member}/Cargo.toml`;
    try {
      const manifest = parseToml(
        Deno.readTextFileSync(`${root}/${manifestPath}`),
      ) as TomlTable;
      const packageTable = asRecord(manifest.package);
      if (typeof packageTable?.name === "string") {
        result.set(packageTable.name, manifestPath);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return result;
}

function cargoTestTargets(
  commands: string[],
  packageManifests: Map<string, string>,
): string[] {
  const harnesses = new Set<string>();
  for (const command of commands) {
    for (const line of command.split(/\r?\n/)) {
      if (!/\bcargo\s+test\b/.test(line)) continue;
      const words = shellWords(line);
      const cargoIndex = words.findIndex((word, index) =>
        word === "cargo" && words[index + 1] === "test"
      );
      if (cargoIndex < 0) continue;
      let packageName: string | undefined;
      let target: string | undefined;
      for (let index = cargoIndex + 2; index < words.length; index += 1) {
        if (words[index] === "-p" || words[index] === "--package") {
          packageName = words[++index];
        } else if (words[index] === "--test") {
          target = words[++index];
        }
      }
      if (packageName && target) {
        const manifest = packageManifests.get(packageName);
        if (!manifest) {
          throw new Error(
            `Mise CI lane invokes Cargo package ${packageName} without one workspace manifest`,
          );
        }
        harnesses.add(`${manifest}::${target}`);
      }
    }
  }
  return [...harnesses];
}

function hasWorkspaceRustTest(commands: string[]): boolean {
  return commands.some((command) =>
    /\bcargo\s+nextest\s+run\b[^\n]*--workspace/.test(command) ||
    /\bcargo\s+test\b[^\n]*--workspace/.test(command)
  );
}

function stringLiteral(node: ts.Expression | undefined): string | null {
  return node &&
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null;
}

function readTagValues(node: ts.Expression): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text];
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((entry) =>
      ts.isExpression(entry) ? readTagValues(entry) : []
    );
  }
  return [];
}

function optionTags(call: ts.CallExpression): string[] {
  const tags: string[] = [];
  for (const argument of call.arguments) {
    if (!ts.isObjectLiteralExpression(argument)) continue;
    for (const property of argument.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const name = property.name;
      const nameText = ts.isIdentifier(name) || ts.isStringLiteral(name)
        ? name.text
        : "";
      if (nameText === "tag" || nameText === "tags") {
        tags.push(...readTagValues(property.initializer));
      }
    }
  }
  return tags;
}

function playwrightTagsForNative(
  root: string,
  native: NativeIdentity,
): string[] {
  const locations = native.sources.filter((source) =>
    source.startLine !== null
  );
  if (locations.length !== 1) {
    throw new Error(
      `Playwright owner ${native.name} does not have one exact source location for tag selection`,
    );
  }
  const sourcePath = `${root}/${locations[0].path}`;
  const sourceText = Deno.readTextFileSync(sourcePath);
  const sourceFile = ts.createSourceFile(
    sourcePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const declarationLine = locations[0].startLine!;
  const matching: string[][] = [];
  const isTestIdentifier = (node: ts.Expression): boolean =>
    ts.isIdentifier(node) && node.text === "test";
  const walk = (
    node: ts.Node,
    parentSuite: string[],
    parentTags: string[],
  ): void => {
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      if (
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === "describe" &&
        isTestIdentifier(expression.expression)
      ) {
        const title = stringLiteral(node.arguments[0]);
        if (title !== null) {
          const callback = node.arguments.at(-1);
          const suite = [...parentSuite, title];
          const tags = [...parentTags, ...optionTags(node)];
          if (callback) walk(callback, suite, tags);
          return;
        }
      }
      const calleeIsTest = isTestIdentifier(expression) ||
        (ts.isPropertyAccessExpression(expression) &&
          ["only", "skip", "fixme"].includes(expression.name.text) &&
          isTestIdentifier(expression.expression));
      if (calleeIsTest) {
        const title = stringLiteral(node.arguments[0]);
        const line =
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1;
        if (
          title === native.name && equalStrings(parentSuite, native.suite) &&
          line === declarationLine
        ) {
          matching.push([...parentTags, ...optionTags(node)]);
        }
      }
    }
    ts.forEachChild(node, (child) => walk(child, parentSuite, parentTags));
  };
  walk(sourceFile, [], []);
  if (matching.length !== 1) {
    throw new Error(
      `Playwright owner ${native.name} resolves to ${matching.length} native tag declarations`,
    );
  }
  return [...new Set(matching[0])];
}

function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      current += char;
      escaped = false;
    } else if (char === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = "";
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current) words.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (quote || escaped) {
    throw new Error("runner selector has an unterminated shell quote");
  }
  if (current) words.push(current);
  return words;
}

function regexArgument(value: string, label: string): RegExp {
  try {
    return new RegExp(value);
  } catch (error) {
    throw new Error(
      `${label} is not a valid Playwright selector: ${errorMessage(error)}`,
    );
  }
}

function parsePlaywrightSelection(
  taskName: string,
  command: string,
  lane: string,
): PlaywrightSelection | null {
  if (!command.includes("@playwright/test") || !/\btest\b/.test(command)) {
    return null;
  }
  const words = shellWords(command);
  const packageIndex = words.indexOf("@playwright/test");
  const testIndex = words.indexOf("test", packageIndex + 1);
  if (packageIndex < 0 || testIndex < 0) {
    throw new Error(
      `cannot resolve Playwright task ${taskName} from its native command`,
    );
  }
  const paths: string[] = [];
  let grep: RegExp | null = null;
  let grepInvert: RegExp | null = null;
  for (let index = testIndex + 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--grep" || word === "--grep-invert") {
      const pattern = words[index + 1];
      if (!pattern) {
        throw new Error(
          `Playwright task ${taskName} has an empty ${word} selector`,
        );
      }
      if (word === "--grep") grep = regexArgument(pattern, taskName);
      else grepInvert = regexArgument(pattern, taskName);
      index += 1;
    } else if (word.startsWith("--")) {
      if (
        word === "--project" || word === "--config" || word === "--shard" ||
        word === "--workers"
      ) {
        if (!words[index + 1]) {
          throw new Error(
            `Playwright task ${taskName} has an incomplete ${word} option`,
          );
        }
        index += 1;
      }
    } else if (word.includes("${") || word.includes("*")) {
      throw new Error(
        `Playwright task ${taskName} uses a dynamic or glob selector that cannot be joined exactly`,
      );
    } else {
      paths.push(word.replace(/^\.\//, ""));
    }
  }
  return { lane, paths, grep, grepInvert };
}

function pathMatches(selector: string, source: string): boolean {
  const normalized = selector.startsWith("e2e/") ? selector : `e2e/${selector}`;
  if (normalized === source) return true;
  if (normalized.endsWith("/")) return source.startsWith(normalized);
  return false;
}

function resolvePlaywrightTaskCommand(
  root: string,
  name: string,
  rootTasks: JsonObject,
  e2eTasks: JsonObject,
  seen = new Set<string>(),
): string[] {
  if (seen.has(name)) return [];
  seen.add(name);
  const command = typeof e2eTasks[name] === "string"
    ? e2eTasks[name] as string
    : typeof rootTasks[name] === "string"
    ? rootTasks[name] as string
    : undefined;
  if (command === undefined) {
    throw new Error(`runner ancestry references missing Deno task ${name}`);
  }
  if (/@playwright\/test\s+test\b/.test(command)) return [command];
  const commands: string[] = [];
  const parity = command.match(
    /(?:^|\s)(?:bash\s+)?(?:e2e\/)?scripts\/run-e2e-parity\.sh\s+([A-Za-z0-9_-]+)/,
  );
  if (parity) {
    const selected = e2eTasks[parity[1]];
    if (typeof selected !== "string") {
      throw new Error(
        `runner parity selector ${parity[1]} has no e2e/deno.json task`,
      );
    }
    return resolvePlaywrightTaskCommand(
      root,
      parity[1],
      rootTasks,
      e2eTasks,
      seen,
    );
  }
  const scriptRefs = [...command.matchAll(/\bbash\s+([A-Za-z0-9_./-]+\.sh)/g)]
    .map((entry) => entry[1]);
  for (const scriptRef of scriptRefs) {
    const relativePath = scriptRef.startsWith("e2e/")
      ? scriptRef
      : `e2e/${scriptRef}`;
    const source = Deno.readTextFileSync(`${root}/${relativePath}`);
    const parityRef = source.match(/run-e2e-parity\.sh\s+([A-Za-z0-9_-]+)/);
    if (parityRef) {
      const selected = e2eTasks[parityRef[1]];
      if (typeof selected !== "string") {
        throw new Error(
          `runner script selector ${parityRef[1]} has no e2e/deno.json task`,
        );
      }
      commands.push(
        ...resolvePlaywrightTaskCommand(
          root,
          parityRef[1],
          rootTasks,
          e2eTasks,
          seen,
        ),
      );
    }
    for (
      const taskMatch of source.matchAll(
        /\bdeno\s+task\s+(?:--cwd\s+e2e\s+)?([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
      )
    ) {
      if (taskMatch[1] !== name) {
        commands.push(
          ...resolvePlaywrightTaskCommand(
            root,
            taskMatch[1],
            rootTasks,
            e2eTasks,
            seen,
          ),
        );
      }
    }
  }
  for (
    const taskMatch of command.matchAll(
      /\bdeno\s+task\s+(?:--cwd\s+e2e\s+)?([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
    )
  ) {
    if (taskMatch[1] !== name) {
      commands.push(
        ...resolvePlaywrightTaskCommand(
          root,
          taskMatch[1],
          rootTasks,
          e2eTasks,
          seen,
        ),
      );
    }
  }
  return commands;
}

function taskPlaywrightCommands(
  root: string,
  taskName: string,
  tasks: JsonObject,
  rootDenoTasks: JsonObject,
  e2eTasks: JsonObject,
  visited = new Set<string>(),
): string[] {
  if (visited.has(taskName)) return [];
  visited.add(taskName);
  const task = asRecord(tasks[taskName]);
  if (!task) {
    throw new Error(`workflow lane references missing Mise task ${taskName}`);
  }
  const nested: string[] = [];
  collectTaskNames(task.run, nested);
  const commands: string[] = [];
  if (typeof task.run === "string") {
    for (
      const match of task.run.matchAll(
        /\bdeno\s+task\s+(?:--cwd\s+e2e\s+)?([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
      )
    ) {
      const denoTask = match[1];
      commands.push(
        ...resolvePlaywrightTaskCommand(
          root,
          denoTask,
          rootDenoTasks,
          e2eTasks,
        ),
      );
    }
  }
  for (const child of nested) {
    commands.push(
      ...taskPlaywrightCommands(
        root,
        child,
        tasks,
        rootDenoTasks,
        e2eTasks,
        visited,
      ),
    );
  }
  if (typeof task.run === "string") {
    for (
      const match of task.run.matchAll(
        /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
      )
    ) {
      commands.push(
        ...taskPlaywrightCommands(
          root,
          match[1],
          tasks,
          rootDenoTasks,
          e2eTasks,
          visited,
        ),
      );
    }
  }
  return commands;
}

function buildLaneModel(
  root: string,
  groups: Set<string>,
  workflowValue: unknown,
  miseValue: unknown,
  rootDenoValue: unknown,
  e2eValue: unknown,
): LaneModel {
  const workflow = object(workflowValue, "CI workflow");
  const jobs = object(workflow.jobs, "CI workflow jobs");
  const mise = object(miseValue, "Mise manifest");
  const tasks = object(mise.tasks, "Mise tasks");
  const rootDeno = object(rootDenoValue, "root Deno config");
  const rootDenoTasks = object(rootDeno.tasks, "root Deno tasks");
  const e2eConfig = object(e2eValue, "E2E Deno config");
  const e2eTasks = object(e2eConfig.tasks, "E2E Deno tasks");
  const laneGroups = new Map<string, string[]>();
  const checkerLanes = new Map<string, string[]>();
  const playwrightSelections: PlaywrightSelection[] = [];
  const rustWorkspaceLanes = new Set<string>();
  const rustTargetLanes = new Map<string, string[]>();
  const packageManifests = cargoPackageManifests(root);
  const jobsArray = Object.entries(jobs);
  for (const [jobName, rawJob] of jobsArray) {
    const job = object(rawJob, `CI job ${jobName}`);
    const jobGroups = candidateGroupsForJob(job, groups);
    const isInventory = jobName === "native-inventory";
    const reusableInputs = asRecord(job.with) ?? {};
    const laneTaskValue = reusableInputs.lane_task;
    const laneNameValue = reusableInputs.lane_name;
    let roots: string[] = [];
    let laneName: string | null = null;
    if (typeof laneTaskValue === "string") {
      roots = [laneTaskValue];
      laneName = typeof laneNameValue === "string" ? laneNameValue : null;
    } else {
      const steps = Array.isArray(job.steps) ? job.steps : [];
      for (const stepRaw of steps) {
        const step = asRecord(stepRaw);
        if (typeof step?.run !== "string") continue;
        for (
          const match of step.run.matchAll(
            /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
          )
        ) roots.push(match[1]);
      }
      const env = asRecord(job.env) ?? {};
      if (typeof env.UGOITE_MITASE_LANE === "string") {
        laneName = env.UGOITE_MITASE_LANE;
      }
    }
    roots = [...new Set(roots)];
    if (isInventory) {
      const env = asRecord(job.env) ?? {};
      laneName = typeof env.UGOITE_MITASE_LANE === "string"
        ? env.UGOITE_MITASE_LANE
        : laneName;
    }
    roots = roots.filter((name) =>
      name.startsWith("ci:lane:") ||
      (laneName !== null && jobGroups.length > 0 &&
        asRecord(tasks[name]) !== undefined)
    );
    if (roots.length === 0 && typeof laneTaskValue === "string") {
      roots = [laneTaskValue];
    }
    for (const rootTask of roots) {
      const table = asRecord(tasks[rootTask]);
      if (!table) {
        throw new Error(
          `CI job ${jobName} references missing Mise lane task ${rootTask}`,
        );
      }
      if (!laneName && rootTask.startsWith("ci:lane:")) {
        laneName = rootTask.slice("ci:lane:".length);
      }
      if (laneName) {
        const previous = laneGroups.get(laneName) ?? [];
        laneGroups.set(laneName, [
          ...new Set([
            ...previous,
            ...jobGroups,
            ...(isInventory ? ["native-inventory"] : []),
          ]),
        ]);
      }
      const descendants = taskDescendants(rootTask, tasks);
      for (const taskName of [rootTask, ...descendants]) {
        const table = asRecord(tasks[taskName]);
        if (!table) continue;
        if (typeof table.run === "string" && /\bdeno\s+run\b/.test(table.run)) {
          // Direct checker ancestry is resolved from task edges, never by test file names.
          const names = checkerLanes.get(taskName) ?? [];
          checkerLanes.set(taskName, [
            ...new Set([...names, ...(laneName ? [laneName] : [])]),
          ]);
        }
      }
      const commands = taskCommandClosure(root, rootTask, tasks);
      if (laneName && hasWorkspaceRustTest(commands)) {
        rustWorkspaceLanes.add(laneName);
      }
      if (laneName) {
        for (const harness of cargoTestTargets(commands, packageManifests)) {
          const lanes = rustTargetLanes.get(harness) ?? [];
          rustTargetLanes.set(harness, [...new Set([...lanes, laneName])]);
        }
      }
      if (
        jobGroups.some((group) =>
          group === "artifacts" || group === "docsite-nav"
        )
      ) {
        if (!laneName) {
          throw new Error(
            `CI Playwright lane task ${rootTask} has no exact lane name`,
          );
        }
        for (
          const command of taskPlaywrightCommands(
            root,
            rootTask,
            tasks,
            rootDenoTasks,
            e2eTasks,
          )
        ) {
          const selection = parsePlaywrightSelection(
            rootTask,
            command,
            laneName,
          );
          if (selection) playwrightSelections.push(selection);
        }
      }
    }
  }

  // The collector's lane is a required always-running CI lane, independent of impact categories.
  if (!laneGroups.has("native-inventory")) {
    const job = asRecord(jobs["native-inventory"]);
    const env = asRecord(job?.env) ?? {};
    if (typeof env.UGOITE_MITASE_LANE !== "string") {
      throw new Error(
        "CI does not expose the always-running native-inventory lane",
      );
    }
    laneGroups.set(env.UGOITE_MITASE_LANE, ["native-inventory"]);
  }
  const localMergeTask = asRecord(tasks["ci:merge:checks"]);
  if (localMergeTask) {
    for (
      const taskName of [
        "ci:merge:checks",
        ...taskDescendants("ci:merge:checks", tasks),
      ]
    ) {
      const task = asRecord(tasks[taskName]);
      const env = asRecord(task?.env) ?? {};
      const lane = typeof env.UGOITE_MITASE_EVIDENCE_LANE === "string"
        ? env.UGOITE_MITASE_EVIDENCE_LANE
        : null;
      if (!lane || laneGroups.has(lane)) continue;
      const descendants = taskDescendants(taskName, tasks);
      const commands = taskCommandClosure(root, taskName, tasks);
      const localGroups: string[] = [];
      if (
        descendants.some((name) => name.startsWith("test:e2e:")) ||
        commands.some((command) => command.includes("@playwright/test"))
      ) localGroups.push("artifacts");
      if (descendants.some((name) => name.includes("docsite:e2e:navigation"))) {
        localGroups.push("docsite-nav");
      }
      if (localGroups.length === 0) continue;
      laneGroups.set(lane, localGroups);
      for (
        const command of taskPlaywrightCommands(
          root,
          taskName,
          tasks,
          rootDenoTasks,
          e2eTasks,
        )
      ) {
        const selection = parsePlaywrightSelection(taskName, command, lane);
        if (selection) playwrightSelections.push(selection);
      }
    }
  }
  for (const [taskName, lanes] of checkerLanes) {
    checkerLanes.set(taskName, [...new Set(lanes)]);
  }
  return {
    workspaceRoot: root,
    laneGroups,
    checkerLanes,
    playwrightSelections,
    rustWorkspaceLanes: [...rustWorkspaceLanes],
    rustTargetLanes,
  };
}

function inferNativeLanes(
  native: NativeIdentity,
  profile: string,
  model: LaneModel,
): string[] {
  switch (native.provider) {
    case "deno": {
      const lane = [...model.laneGroups].find(([, laneGroups]) =>
        laneGroups.includes("native-inventory")
      )?.[0];
      if (!lane) {
        throw new Error(
          `Deno owner in ${profile} has no always-running inventory lane`,
        );
      }
      return [lane];
    }
    case "rust": {
      const targeted = model.rustTargetLanes.get(native.harness ?? "") ?? [];
      const lanes = targeted.length > 0 ? targeted : model.rustWorkspaceLanes;
      if (lanes.length === 0) {
        throw new Error(
          `Rust owner ${
            native.harness ?? native.name
          } in ${profile} has no exact Cargo lane selection`,
        );
      }
      if (lanes.length !== 1) {
        throw new Error(
          `Rust owner ${
            native.harness ?? native.name
          } in ${profile} maps to ${lanes.length} Cargo execution lanes`,
        );
      }
      return lanes;
    }
    case "vitest": {
      const lanes = [...model.laneGroups].filter(([, laneGroups]) =>
        laneGroups.includes("web")
      ).map(([lane]) => lane);
      if (lanes.length !== 1) {
        throw new Error(
          `Vitest owner in ${profile} does not resolve to one web lane`,
        );
      }
      return lanes;
    }
    case "playwright": {
      const matches = model.playwrightSelections.filter((selection) => {
        if (
          !native.sources.some((source) =>
            selection.paths.length === 0 ||
            selection.paths.some((path) => pathMatches(path, source.path))
          )
        ) return false;
        const tags = playwrightTagsForNative(model.workspaceRoot, native);
        const title = [...native.suite, native.name, ...tags].join(" ");
        return (!selection.grep || selection.grep.test(title)) &&
          (!selection.grepInvert || !selection.grepInvert.test(title));
      });
      const lanes = [...new Set(matches.map((selection) => selection.lane))];
      if (lanes.length === 0) {
        throw new Error(
          `Playwright owner ${native.name} in ${profile} matches ${lanes.length} configured CI lane selections`,
        );
      }
      return lanes;
    }
    default:
      throw new Error(
        `active native owner provider ${native.provider} has no CI execution join adapter`,
      );
  }
}

function isPlannedLane(
  lane: string,
  groups: Set<string>,
  model: LaneModel,
): boolean {
  const laneGroups = model.laneGroups.get(lane) ?? [];
  return laneGroups.includes("native-inventory") ||
    laneGroups.some((group) => groups.has(group));
}

function eventNativeIdentity(
  run: JsonObject,
  test: JsonObject,
  nativeTests: Array<{ identity: string; native: NativeIdentity }>,
  label: string,
): string {
  const provider = string(run.provider, `${label}.provider`);
  const name = string(test.name, `${label}.name`);
  const suiteValue = array(test.suite ?? [], `${label}.suite`);
  const suite = suiteValue.map((part, index) =>
    string(part, `${label}.suite[${index}]`)
  );
  const project = nullableString(test.project, `${label}.project`);
  const harness = nullableString(test.harness, `${label}.harness`);
  const path = string(test.path, `${label}.path`);
  const span = readSpan(test.location, `${label}.location`);
  const matches = nativeTests.filter(({ native }) => {
    if (
      native.provider !== provider || native.name !== name ||
      !equalStrings(native.suite, suite) || native.project !== project ||
      native.harness !== harness
    ) return false;
    return native.sources.some((source) =>
      source.path === path &&
      (span.startLine === null ||
        (source.startLine === span.startLine &&
          source.endLine === span.endLine))
    );
  });
  if (matches.length !== 1) {
    throw new Error(
      `${label} resolves to ${matches.length} exact Mitase native identities`,
    );
  }
  return matches[0].identity;
}

function readExecutionReports(
  values: unknown[],
  headSha: string,
  snapshotId: string,
  expectedRunId?: string,
  expectedAttempt?: number,
): ExecutionEvent[] {
  const events: ExecutionEvent[] = [];
  const reportKeys = new Set<string>();
  let commonRunId: string | null = null;
  for (const [reportIndex, rawReport] of values.entries()) {
    const report = object(rawReport, `execution[${reportIndex}]`);
    if (report.schema !== EXECUTION_SCHEMA) {
      throw new Error(`execution[${reportIndex}] must use ${EXECUTION_SCHEMA}`);
    }
    const revision = string(
      report.revision,
      `execution[${reportIndex}].revision`,
    );
    if (revision !== headSha || revision !== snapshotId) {
      throw new Error(
        `execution[${reportIndex}] revision is stale or differs from the graph snapshot`,
      );
    }
    if (
      report.graph_snapshot_id !== undefined &&
      report.graph_snapshot_id !== snapshotId
    ) {
      throw new Error(
        `execution[${reportIndex}] is bound to a different graph snapshot`,
      );
    }
    const runId = string(report.run_id, `execution[${reportIndex}].run_id`);
    if (commonRunId !== null && commonRunId !== runId) {
      throw new Error("execution reports belong to different workflow runs");
    }
    commonRunId = runId;
    if (expectedRunId !== undefined && runId !== expectedRunId) {
      throw new Error(
        "execution report run_id does not match the current workflow run",
      );
    }
    const attempt = positiveInteger(
      report.run_attempt,
      `execution[${reportIndex}].run_attempt`,
    );
    if (expectedAttempt !== undefined && attempt > expectedAttempt) {
      throw new Error(
        "execution report run_attempt is newer than the current workflow attempt",
      );
    }
    const profile = string(report.profile, `execution[${reportIndex}].profile`);
    const runs = array(report.runs, `execution[${reportIndex}].runs`);
    if (runs.length === 0) {
      throw new Error(
        `execution[${reportIndex}] contains no native runner reports`,
      );
    }
    for (const [runIndex, rawRun] of runs.entries()) {
      const run = object(rawRun, `execution[${reportIndex}].runs[${runIndex}]`);
      const provider = string(run.provider, "execution provider");
      const lane = string(run.lane, "execution lane");
      const scope = string(run.scope, "execution scope");
      const exitCode = run.exit_code;
      if (
        !Number.isSafeInteger(exitCode) || (exitCode as number) < 0 ||
        (exitCode as number) > 255
      ) {
        throw new Error(
          `execution ${lane}/${provider} has an invalid exit code`,
        );
      }
      const checkerSuffix = provider === "mise" && Array.isArray(run.tests)
        ? `\0${run.tests.map((test) => asRecord(test)?.name ?? "").join(",")}`
        : "";
      const duplicateReportKey =
        `${profile}\0${attempt}\0${lane}\0${provider}\0${scope}${checkerSuffix}`;
      if (provider !== "playwright" && reportKeys.has(duplicateReportKey)) {
        throw new Error(
          `duplicate same-attempt runner report ${lane}/${provider}/${scope}`,
        );
      }
      reportKeys.add(duplicateReportKey);
      const tests = array(run.tests, `execution ${lane}/${provider}.tests`);
      if (
        tests.length === 0 && provider !== "rust-doctest" &&
        !(provider === "rust" && scope === "workspace-doctest")
      ) {
        throw new Error(
          `execution ${lane}/${provider}/${scope} reports zero native tests`,
        );
      }
      if (tests.length === 0) {
        events.push({
          profile,
          revision,
          runId,
          attempt,
          lane,
          provider: "rust-doctest",
          scope,
          exitCode: exitCode as number,
          identity: `__runner_report__:${lane}:${scope}`,
          status: exitCode === 0 ? "passed" : "failed",
          attempts: 1,
          rawRun: run,
          rawTest: {},
        });
        continue;
      }
      for (const [testIndex, rawTest] of tests.entries()) {
        const test = object(
          rawTest,
          `execution ${lane}/${provider}.tests[${testIndex}]`,
        );
        const status = string(test.status, "execution test status");
        const count = test.attempts;
        if (!Number.isSafeInteger(count) || (count as number) < 0) {
          throw new Error(
            `execution ${lane}/${provider} has an invalid attempt count`,
          );
        }
        const identity = provider === "mise"
          ? `declared:mise.toml::check::${
            string(test.name, "checker event name")
          }`
          : "";
        const event: ExecutionEvent = {
          profile,
          revision,
          runId,
          attempt,
          lane,
          provider,
          scope,
          exitCode: exitCode as number,
          identity,
          status,
          attempts: count as number,
          rawRun: run,
          rawTest: test,
        };
        events.push(event);
      }
    }
  }
  if (expectedAttempt !== undefined && expectedAttempt < 1) {
    throw new Error("current workflow run attempt must be positive");
  }
  return events;
}

function decodeExecutionEvents(
  values: unknown[],
  headSha: string,
  snapshotId: string,
  expectedRunId?: string,
  expectedAttempt?: number,
): ExecutionEvent[] {
  // This first pass validates envelope/run provenance. A second small pass resolves native identities against each profile graph.
  const events = readExecutionReports(
    values,
    headSha,
    snapshotId,
    expectedRunId,
    expectedAttempt,
  );
  return events;
}

export type JoinOptions = {
  graph: unknown;
  inventory: unknown;
  plan: unknown;
  executions: unknown[];
  workspaceRoot: string;
  workflow: unknown;
  mise: unknown;
  e2e: unknown;
  rootDeno: unknown;
  expectedRunId?: string;
  expectedAttempt?: number;
};

export function joinExecutionEvidence(options: JoinOptions): JsonObject {
  const { headSha, groups, report: plan } = validatePlan(options.plan);
  const { snapshotId, profiles } = validateGraph(options.graph, headSha);
  const profileNames = profiles.map((profile) =>
    string(profile.profile, "profile.profile")
  );
  const inventories = validateInventory(
    options.inventory,
    headSha,
    profileNames,
  );
  const allGroups = new Set([
    "native-inventory",
    "rust-check",
    "rust-test",
    "web",
    "artifacts",
    "docsite-nav",
    "cp1-acceptance",
  ]);
  const laneModel = buildLaneModel(
    options.workspaceRoot,
    allGroups,
    options.workflow,
    options.mise,
    options.rootDeno,
    options.e2e,
  );
  return joinWithLaneModel({
    ...options,
    snapshotId,
    headSha,
    groups,
    profiles,
    profileNames,
    inventories,
    laneModel,
    plan,
  });
}

type PreparedJoin = JoinOptions & {
  snapshotId: string;
  headSha: string;
  groups: Set<string>;
  profiles: JsonObject[];
  profileNames: string[];
  inventories: Map<string, JsonObject>;
  laneModel: LaneModel;
  plan: JsonObject;
};

function joinWithLaneModel(input: PreparedJoin): JsonObject {
  const allEvents = decodeExecutionEvents(
    input.executions,
    input.headSha,
    input.snapshotId,
    input.expectedRunId,
    input.expectedAttempt,
  );
  for (const event of allEvents) {
    if (!input.profileNames.includes(event.profile)) {
      throw new Error(
        `execution report references unconfigured profile ${event.profile}`,
      );
    }
  }
  const outputProfiles: JsonObject[] = [];
  const allOwnerKeys = new Set<string>();
  for (const profile of input.profiles) {
    const profileName = string(profile.profile, "profile.profile");
    const events = allEvents.filter((event) => event.profile === profileName);
    const observedLanes = new Set(events.map((event) => event.lane));
    const owners = profileOwners(
      profile,
      input.inventories.get(profileName)!,
      input.groups,
      input.laneModel,
      observedLanes,
    );
    const profileNative = array(
      object(profile.proofs, "profile.proofs").native_tests,
      "profile.proofs.native_tests",
    ).map((raw, index) => {
      const parsed = parseNativeRecord(
        raw,
        `profile ${profileName}.native_tests[${index}]`,
      );
      return { identity: parsed.identity, native: parsed.native };
    });
    const resolvedEvents = events.map((event) =>
      event.provider === "mise" || event.provider === "rust-doctest" ? event : {
        ...event,
        identity: eventNativeIdentity(
          event.rawRun,
          event.rawTest,
          profileNative,
          `${event.lane}/${event.provider}`,
        ),
      }
    );

    const eventDedupe = new Set<string>();
    for (const event of resolvedEvents) {
      const laneGroups = input.laneModel.laneGroups.get(event.lane) ?? [];
      const isAlwaysInventory = laneGroups.includes("native-inventory");
      const planned = isAlwaysInventory ||
        laneGroups.some((group) => input.groups.has(group));
      if (!planned) {
        throw new Error(
          `execution event came from unplanned CI lane ${event.lane}`,
        );
      }
      const key = `${event.profile}\0${event.attempt}\0${event.identity}`;
      if (eventDedupe.has(key)) {
        throw new Error(
          `duplicate same-attempt execution for ${event.identity} in ${profileName}`,
        );
      }
      eventDedupe.add(key);
      const native = profileNative.find((candidate) =>
        candidate.identity === event.identity
      );
      if (
        event.provider !== "mise" && event.provider !== "rust-doctest" &&
        !native
      ) {
        throw new Error(
          `execution event ${event.identity} is absent from the official graph`,
        );
      }
      if (event.provider === "mise") {
        const checkerSuite = event.rawTest.suite ?? [];
        if (
          event.scope !== "mise.toml" || event.rawTest.path !== "mise.toml" ||
          !Array.isArray(checkerSuite) || checkerSuite.length !== 0 ||
          event.rawTest.project !== null || event.rawTest.harness !== null
        ) {
          throw new Error(
            `checker event ${event.identity} does not have an exact Mise task identity`,
          );
        }
        const snapshot = input.inventories.get(profileName)!;
        const checkerRecords: string[] = [];
        for (
          const collectionRaw of array(
            snapshot.checkers ?? [],
            `inventory ${profileName}.checkers`,
          )
        ) {
          const collection = object(collectionRaw, "checker collection");
          if (collection.provider !== "mise") continue;
          for (
            const checkerRaw of array(collection.checkers, "Mise checkers")
          ) {
            const checker = object(checkerRaw, "Mise checker");
            checkerRecords.push(
              `declared:${
                string(checker.manifest, "checker.manifest")
              }::check::${string(checker.name, "checker.name")}`,
            );
          }
        }
        if (!checkerRecords.includes(event.identity)) {
          throw new Error(
            `checker execution ${event.identity} is absent from the official inventory`,
          );
        }
      }
      if (native) {
        const graphNative = array(
          object(profile.proofs, "profile.proofs").native_tests,
          "native tests",
        ).map((raw, index) => parseNativeRecord(raw, `native tests[${index}]`))
          .find((candidate) => candidate.identity === event.identity)!;
        if (graphNative.applicability === "inactive") {
          if (event.status !== "skipped") {
            throw new Error(
              `inactive native test ${event.identity} unexpectedly ran`,
            );
          }
        } else if (graphNative.applicability !== "active") {
          throw new Error(
            `native test ${event.identity} has unknown applicability`,
          );
        } else if (
          event.status === "skipped" || event.status === "timed_out" ||
          event.status === "interrupted" || event.status === "not_run"
        ) {
          throw new Error(
            `active native test ${event.identity} has status ${event.status}`,
          );
        } else if (event.status !== "passed" && event.status !== "flaky") {
          if (event.status !== "failed") {
            throw new Error(
              `active native test ${event.identity} has unsupported status ${event.status}`,
            );
          }
        } else if (event.attempts < 1) {
          throw new Error(
            `active native test ${event.identity} reports zero execution attempts`,
          );
        }
      } else if (event.provider === "rust-doctest") {
        // Cargo doctest can have no individual cases; its exact whole-suite report is still a required runner result.
      } else if (event.status !== "passed") {
        throw new Error(`checker ${event.identity} has status ${event.status}`);
      }
    }

    const reportExitCodes = new Map<string, Map<number, number>>();
    for (const event of resolvedEvents) {
      const key = `${event.lane}\0${event.provider}\0${event.scope}`;
      const attempts = reportExitCodes.get(key) ?? new Map<number, number>();
      const prior = attempts.get(event.attempt);
      if (prior !== undefined && prior !== event.exitCode) {
        throw new Error(
          `runner report ${event.lane}/${event.provider}/${event.scope} has conflicting exit codes`,
        );
      }
      attempts.set(event.attempt, event.exitCode);
      reportExitCodes.set(key, attempts);
    }
    for (const [key, attempts] of reportExitCodes) {
      const orderedAttempts = [...attempts.keys()].sort((left, right) =>
        left - right
      );
      if (orderedAttempts.length === 0) continue;
      const latestExit = attempts.get(orderedAttempts.at(-1)!)!;
      if (latestExit !== 0) {
        throw new Error(
          `latest runner report ${
            key.replaceAll("\0", "/")
          } exited ${latestExit}`,
        );
      }
    }
    const eventsByIdentity = new Map<string, ExecutionEvent[]>();
    for (const event of resolvedEvents) {
      const rows = eventsByIdentity.get(event.identity) ?? [];
      rows.push(event);
      eventsByIdentity.set(event.identity, rows);
    }
    for (const [identity, rows] of eventsByIdentity) {
      const ordered = [...rows].sort((left, right) =>
        left.attempt - right.attempt
      );
      const latest = ordered.at(-1)!;
      if (latest.status === "failed") {
        throw new Error(`latest execution for ${identity} failed`);
      }
      if (
        ordered.some((event) => event.status === "failed") &&
        latest.status !== "passed" && latest.status !== "flaky"
      ) {
        throw new Error(
          `failed rerun history for ${identity} has no later passing result`,
        );
      }
    }

    const ownerResults: JsonObject[] = [];
    for (const owner of owners) {
      allOwnerKeys.add(`${profileName}\0${owner.identity}`);
      const matching = resolvedEvents.filter((event) =>
        event.identity === owner.identity
      );
      if (matching.length === 0) {
        throw new Error(
          `active owner ${owner.identity} has no execution evidence in profile ${profileName}`,
        );
      }
      for (const event of matching) {
        if (!owner.expectedLanes.includes(event.lane)) {
          throw new Error(
            `owner ${owner.identity} ran in ${event.lane}, outside its derived lane selection`,
          );
        }
      }
      const byAttempt = new Map<number, ExecutionEvent[]>();
      for (const event of matching) {
        const attempts = byAttempt.get(event.attempt) ?? [];
        attempts.push(event);
        byAttempt.set(event.attempt, attempts);
      }
      for (const [attempt, attemptEvents] of byAttempt) {
        if (attemptEvents.length !== 1) {
          throw new Error(
            `owner ${owner.identity} has duplicate observations for run attempt ${attempt}`,
          );
        }
      }
      const ordered = [...matching].sort((left, right) =>
        left.attempt - right.attempt
      );
      const latest = ordered.at(-1)!;
      if (latest.status !== "passed" && latest.status !== "flaky") {
        throw new Error(
          `latest execution for owner ${owner.identity} did not pass`,
        );
      }
      if (
        ordered.some((event) =>
          event.status === "skipped" || event.status === "timed_out" ||
          event.status === "interrupted" || event.status === "not_run"
        )
      ) {
        throw new Error(
          `owner ${owner.identity} has a skipped or incomplete execution attempt`,
        );
      }
      const flaky = ordered.some((event) =>
        event.status === "failed" || event.status === "flaky"
      );
      ownerResults.push({
        identity: owner.identity,
        lane: latest.lane,
        latest_attempt: latest.attempt,
        status: latest.status,
        flaky_history: flaky,
      });
    }
    outputProfiles.push({
      profile: profileName,
      owner_count: owners.length,
      owners: ownerResults,
    });
  }

  const runId = allEvents[0]?.runId;
  if (!runId) throw new Error("no execution evidence was supplied");
  return {
    schema: OUTPUT_SCHEMA,
    status: "complete",
    graph_snapshot_id: input.snapshotId,
    revision: input.headSha,
    run_id: runId,
    planned_groups: [...input.groups].sort(),
    always_running_lanes: [...input.laneModel.laneGroups].filter(([, groups]) =>
      groups.includes("native-inventory")
    ).map(([lane]) => lane),
    profiles: outputProfiles,
    owner_count: allOwnerKeys.size,
  };
}

function parseArgs(
  args: string[],
): {
  graph: string;
  inventory: string;
  plan: string;
  executions: string[];
  output: string;
} {
  const result: {
    graph?: string;
    inventory?: string;
    plan?: string;
    executions: string[];
    output?: string;
  } = { executions: [] };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--execution") {
      result.executions.push(string(args[++index], "--execution path"));
    } else if (flag === "--graph") {
      result.graph = string(args[++index], "--graph path");
    } else if (flag === "--inventory") {
      result.inventory = string(args[++index], "--inventory path");
    } else if (flag === "--plan") {
      result.plan = string(args[++index], "--plan path");
    } else if (flag === "--output") {
      result.output = string(args[++index], "--output path");
    } else throw new Error(`unknown argument ${flag}`);
  }
  if (
    !result.graph || !result.inventory || !result.plan || !result.output ||
    result.executions.length === 0
  ) {
    throw new Error(
      "usage: deno run -A tools/mitase_execution_join.ts --graph <envelope> --inventory <v2 snapshots> --plan <ci-impact report> --execution <path>... --output <path>",
    );
  }
  return result as {
    graph: string;
    inventory: string;
    plan: string;
    executions: string[];
    output: string;
  };
}

async function main(args: string[]): Promise<void> {
  const parsed = parseArgs(args);
  const load = async (path: string) =>
    parseJson(await Deno.readTextFile(path), path);
  const [graph, inventory, plan, ...executions] = await Promise.all([
    load(parsed.graph),
    load(parsed.inventory),
    load(parsed.plan),
    ...parsed.executions.map(load),
  ]);
  const planReport = object(plan, "impact plan");
  const envRunId = Deno.env.get("GITHUB_RUN_ID") || undefined;
  const envAttempt = Deno.env.get("GITHUB_RUN_ATTEMPT");
  const result = joinExecutionEvidence({
    graph,
    inventory,
    plan: planReport,
    executions,
    workspaceRoot: Deno.cwd(),
    expectedRunId: envRunId,
    expectedAttempt: envAttempt ? Number(envAttempt) : undefined,
    workflow: parseYaml(
      await Deno.readTextFile(`${Deno.cwd()}/.github/workflows/ci.yml`),
    ),
    mise: parseToml(
      await Deno.readTextFile(`${Deno.cwd()}/mise.toml`),
    ) as TomlTable,
    e2e: parseJson(
      await Deno.readTextFile(`${Deno.cwd()}/e2e/deno.json`),
      "e2e/deno.json",
    ),
    rootDeno: parseJson(
      await Deno.readTextFile(`${Deno.cwd()}/deno.json`),
      "deno.json",
    ),
  });
  await Deno.writeTextFile(
    parsed.output,
    `${JSON.stringify(result, null, 2)}\n`,
  );
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error(errorMessage(error));
    Deno.exitCode = 1;
  }
}

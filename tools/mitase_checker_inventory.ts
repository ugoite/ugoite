import { parse as parseToml, type TomlTable } from "smol-toml";
import ts from "typescript";

export type CheckerApplicability = "active";

export type CheckerSourceSpan = {
  path: string;
  start_line: number;
  end_line: number;
};

export type CheckerInputDigest = {
  path: string;
  sha256: string;
};

export type MiseCheckerRecord = {
  manifest: "mise.toml";
  name: string;
  entrypoint: {
    adapter: "typescript";
    path: string;
    selector: { kind: "symbol"; name: string };
  };
  location: { start_line: number; end_line: number };
  applicability: CheckerApplicability;
};

export type MiseCheckerOrchestration = {
  name: string;
  reason:
    | "composed-task"
    | "task-wrapper"
    | "source-task-wrapper";
  location: { start_line: number; end_line: number };
};

export type MiseCheckerOmission = {
  name: string;
  reason:
    | "conditional-task"
    | "unsupported-launcher"
    | "unresolved-entrypoint";
  location: { start_line: number; end_line: number };
};

export type MiseCheckerCollection = {
  provider: "mise";
  provider_version: string;
  inputs: CheckerInputDigest[];
  checkers: MiseCheckerRecord[];
};

export type MiseCheckerInventory = {
  collection: MiseCheckerCollection;
  /** Source spans are retained for audit output; v2 has only a manifest location field. */
  entrypoint_spans: Array<{ task: string; span: CheckerSourceSpan }>;
  /** Non-checker task structure is reported separately and is not serialized into v2. */
  orchestration: MiseCheckerOrchestration[];
  /** Conditional and unsupported direct launchers are not claimed as checkers. */
  omissions: MiseCheckerOmission[];
};

export type MiseCheckerInventorySnapshot = {
  revision: string;
  profile: string;
  fingerprint: string;
  collections: [];
  checkers: [MiseCheckerCollection];
};

/** The official v2 fingerprint function accepts the unioned file digests. */
export type InventoryFingerprint = (
  files: CheckerInputDigest[],
) => string | Promise<string>;

type Table = Record<string, unknown>;

type SourceEntrypoint = {
  name: string;
  span: CheckerSourceSpan;
};

type DirectCommand = {
  path: string;
  args: string[];
};

const CHECK_VERBS = new Set(["check", "verify", "validate", "gate"]);
const CHECKER_RUNNER_PATH = "tools/mitase_checker_run.ts";
const SHELL_OPERATOR_CHARS = new Set(";&|$<>`'\"\\(){}[]!*?\n\r");

/**
 * Collect direct TypeScript checker task registrations from the root Mise
 * manifest. Task names only select conventional check/verify/validate/gate
 * registrations; the task-to-source identity comes from parsed TOML and the
 * source AST. No command string or task arguments enter the returned record.
 */
export async function collectMiseCheckerInventory(
  workspaceRoot: string,
  options: { providerVersion?: string } = {},
): Promise<MiseCheckerInventory> {
  const root = await Deno.realPath(workspaceRoot);
  const manifestPath = `${root}/mise.toml`;
  const canonicalManifest = await Deno.realPath(manifestPath);
  if (!canonicalManifest.startsWith(`${root}/`)) {
    throw new Error("mise.toml escapes the repository through a symlink");
  }
  const manifestSource = await Deno.readTextFile(manifestPath);
  const parsed = parseToml(manifestSource) as TomlTable;
  const taskTable = asRecord(parsed.tasks);
  if (!taskTable) throw new Error("mise.toml must define a [tasks] table");

  const manifestDigest = await digestFile(root, "mise.toml");
  const inputs = new Map<string, CheckerInputDigest>([
    [manifestDigest.path, manifestDigest],
  ]);
  const checkers: MiseCheckerRecord[] = [];
  const entrypointSpans: MiseCheckerInventory["entrypoint_spans"] = [];
  const orchestration: MiseCheckerOrchestration[] = [];
  const omissions: MiseCheckerOmission[] = [];

  for (
    const [name, task] of Object.entries(taskTable).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0
    )
  ) {
    if (!isCheckerTaskName(name)) continue;

    const location = findTaskTableSpan(manifestSource, name);
    if (!location) {
      throw new Error(`registered Mise task ${name} has no exact table span`);
    }

    const table = asRecord(task);
    if (!table || hasTaskComposition(table)) {
      orchestration.push({ name, reason: "composed-task", location });
      continue;
    }
    if (table.if !== undefined && table.if !== true) {
      omissions.push({ name, reason: "conditional-task", location });
      continue;
    }

    const direct = parseDirectDenoRun(table.run);
    if (!direct) {
      const reason = isTaskDelegation(table.run)
        ? "task-wrapper"
        : "unsupported-launcher";
      if (reason === "task-wrapper") {
        orchestration.push({ name, reason, location });
      } else {
        omissions.push({ name, reason, location });
      }
      continue;
    }

    let checkerCommand = direct;
    let wrapperPath: string | undefined;
    if (direct.path === CHECKER_RUNNER_PATH) {
      if (direct.args[0] !== name || direct.args[1] !== "--") {
        omissions.push({ name, reason: "unresolved-entrypoint", location });
        continue;
      }
      const unwrapped = parseDirectDenoArgv(direct.args.slice(2));
      if (!unwrapped) {
        omissions.push({ name, reason: "unresolved-entrypoint", location });
        continue;
      }
      checkerCommand = unwrapped;
      wrapperPath = direct.path;
    }

    const sourcePath = await resolveSourcePath(root, checkerCommand.path);
    const source = await Deno.readTextFile(`${root}/${sourcePath}`);
    const sourceFile = ts.createSourceFile(
      sourcePath,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    if (hasSyntaxErrors(sourcePath, source)) {
      omissions.push({ name, reason: "unresolved-entrypoint", location });
      continue;
    }
    if (hasTaskLauncher(sourceFile)) {
      orchestration.push({ name, reason: "source-task-wrapper", location });
      continue;
    }

    const symbol = resolveCheckerEntrypoint(
      sourceFile,
      source,
      checkerCommand.args,
    );
    if (!symbol) {
      omissions.push({ name, reason: "unresolved-entrypoint", location });
      continue;
    }

    const digest = await digestFile(root, sourcePath);
    inputs.set(digest.path, digest);
    if (wrapperPath) {
      const safeWrapperPath = await resolveSourcePath(root, wrapperPath);
      const wrapperDigest = await digestFile(root, safeWrapperPath);
      inputs.set(wrapperDigest.path, wrapperDigest);
    }
    checkers.push({
      manifest: "mise.toml",
      name,
      entrypoint: {
        adapter: "typescript",
        path: sourcePath,
        selector: { kind: "symbol", name: symbol.name },
      },
      location,
      applicability: "active",
    });
    entrypointSpans.push({ task: name, span: symbol.span });
  }

  const providerVersion = options.providerVersion ?? await readMiseVersion();
  return {
    collection: {
      provider: "mise",
      provider_version: providerVersion,
      inputs: [...inputs.values()].sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0
      ),
      checkers,
    },
    entrypoint_spans: entrypointSpans,
    orchestration,
    omissions,
  };
}

/**
 * Bind a Mise checker collection into one v2 snapshot. The fingerprint
 * implementation is injected so callers use the shared inventory bundle's
 * official path-length encoding instead of a provider-specific variant.
 */
export async function buildMiseCheckerInventorySnapshot(
  inventory: Pick<MiseCheckerInventory, "collection">,
  revision: string,
  profile: string,
  fingerprintFiles: InventoryFingerprint,
): Promise<MiseCheckerInventorySnapshot> {
  if (!revision || revision.trim() !== revision) {
    throw new Error("revision must be a non-empty trimmed string");
  }
  if (!profile || profile.trim() !== profile) {
    throw new Error("profile must be a non-empty trimmed string");
  }
  if (inventory.collection.provider !== "mise") {
    throw new Error("checker inventory provider must be mise");
  }

  const collection = structuredClone(inventory.collection);
  const fingerprint = await fingerprintFiles(
    collection.inputs.map((file) => ({ ...file })),
  );
  if (!/^sha256:[0-9a-f]{64}$/i.test(fingerprint)) {
    throw new Error("official inventory fingerprint must be a sha256 digest");
  }
  return {
    revision,
    profile,
    fingerprint,
    collections: [],
    checkers: [collection],
  };
}

function isCheckerTaskName(name: string): boolean {
  let start = 0;
  for (let index = 0; index <= name.length; index += 1) {
    if (index < name.length && !":._-".includes(name[index])) continue;
    if (CHECK_VERBS.has(name.slice(start, index))) return true;
    start = index + 1;
  }
  return false;
}

function hasTaskComposition(task: Table): boolean {
  return ["depends", "depends_post", "depends_order", "dir", "cwd", "shell"]
    .some((key) => task[key] !== undefined) ||
    Array.isArray(task.run) || asRecord(task.run) !== undefined;
}

/** Parse only a literal single-file `deno run` task. This finds a path; it does not claim checker semantics. */
function parseDirectDenoRun(value: unknown): DirectCommand | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if ([...value].some((character) => SHELL_OPERATOR_CHARS.has(character))) {
    return undefined;
  }

  return parseDirectDenoArgv(splitWords(value));
}

function parseDirectDenoArgv(words: string[]): DirectCommand | undefined {
  if (words.length < 3 || words[0] !== "deno" || words[1] !== "run") {
    return undefined;
  }

  let index = 2;
  while (index < words.length && words[index].startsWith("-")) {
    if (words[index] !== "-A" && words[index] !== "--allow-all") {
      return undefined;
    }
    index += 1;
  }
  const path = words[index];
  if (!path || !path.endsWith(".ts")) return undefined;
  const args = words.slice(index + 1);
  return { path, args };
}

function isTaskDelegation(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const words = splitWords(value);
  return (words[0] === "deno" && words[1] === "task") ||
    (words[0] === "mise" && words[1] === "run");
}

function splitWords(value: string): string[] {
  const words: string[] = [];
  let word = "";
  for (const character of value) {
    if (
      character === " " || character === "\t" || character === "\n" ||
      character === "\r"
    ) {
      if (word) words.push(word);
      word = "";
    } else {
      word += character;
    }
  }
  if (word) words.push(word);
  return words;
}

async function resolveSourcePath(
  root: string,
  commandPath: string,
): Promise<string> {
  const normalized = commandPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const components = normalized.split("/");
  if (
    normalized.startsWith("/") || components.some((part) => part === "..") ||
    components.some((part) => part === ".")
  ) {
    throw new Error(
      `Mise checker source path escapes the repository: ${commandPath}`,
    );
  }

  const relativePath = components.join("/");
  const absolute = await Deno.realPath(`${root}/${relativePath}`);
  if (!absolute.startsWith(`${root}/`)) {
    throw new Error(
      `Mise checker source path escapes the repository: ${commandPath}`,
    );
  }
  if (!relativePath.endsWith(".ts")) {
    throw new Error(`Mise checker source must be TypeScript: ${commandPath}`);
  }
  return relativePath;
}

function resolveCheckerEntrypoint(
  sourceFile: ts.SourceFile,
  source: string,
  args: string[],
): SourceEntrypoint | undefined {
  const mainDeclarations = sourceFile.statements.filter(isMainDeclaration);
  if (mainDeclarations.length !== 1) return undefined;
  const main = mainDeclarations[0];
  if (!hasImportMetaMainInvocation(sourceFile, main)) return undefined;

  const target = args.length === 0
    ? main
    : resolveCommandTarget(sourceFile, main, args[0]);
  if (!target) return undefined;
  const name = declarationName(target);
  if (!name) return undefined;
  const start = sourceFile.getLineAndCharacterOfPosition(
    target.getStart(sourceFile),
  );
  const end = sourceFile.getLineAndCharacterOfPosition(target.getEnd());
  return {
    name,
    span: {
      path: sourceFile.fileName,
      start_line: start.line + 1,
      end_line: end.line + 1,
    },
  };
}

function isMainDeclaration(
  statement: ts.Statement,
): statement is ts.FunctionDeclaration {
  return ts.isFunctionDeclaration(statement) &&
    statement.name?.text === "main" && statement.body !== undefined;
}

function declarationName(
  declaration: ts.FunctionDeclaration,
): string | undefined {
  return declaration.name?.text;
}

function hasImportMetaMainInvocation(
  sourceFile: ts.SourceFile,
  main: ts.FunctionDeclaration,
): boolean {
  let found = 0;
  const visit = (node: ts.Node): void => {
    if (
      ts.isIfStatement(node) && isImportMetaMain(node.expression) &&
      callsFunction(node.thenStatement, "main")
    ) {
      found += 1;
    }
    ts.forEachChild(node, visit);
  };
  for (const statement of sourceFile.statements) visit(statement);
  return found === 1 && main.name?.text === "main";
}

function isImportMetaMain(node: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === "main" &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === "meta";
}

function callsFunction(node: ts.Node, name: string): boolean {
  let found = false;
  const visit = (current: ts.Node): void => {
    if (
      ts.isCallExpression(current) && ts.isIdentifier(current.expression) &&
      current.expression.text === name
    ) {
      found = true;
    }
    if (!found) ts.forEachChild(current, visit);
  };
  visit(node);
  return found;
}

function resolveCommandTarget(
  sourceFile: ts.SourceFile,
  main: ts.FunctionDeclaration,
  command: string,
): ts.FunctionDeclaration | undefined {
  const functions = new Map<string, ts.FunctionDeclaration | undefined>();
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      if (functions.has(statement.name.text)) {
        functions.set(statement.name.text, undefined);
      } else {
        functions.set(statement.name.text, statement);
      }
    }
  }

  const dispatchCalls: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isSwitchStatement(node) && switchSelectsCommand(node, command)) {
      for (const clause of node.caseBlock.clauses) {
        if (
          ts.isCaseClause(clause) && isStringLiteral(clause.expression, command)
        ) {
          for (const statement of clause.statements) {
            collectLocalFunctionCalls(statement, functions, dispatchCalls);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  if (main.body) visit(main.body);
  const unique = [...new Set(dispatchCalls)];
  if (unique.length === 1) return functions.get(unique[0]);

  // Some entrypoints validate the selected command with a guard, then call
  // the command implementation directly instead of dispatching with switch.
  // Resolve only a unique source-local function whose identity matches the
  // parsed command verb; all other calls remain helper activity.
  const commandPrefix = command.split("-")[0];
  const commandCalls: string[] = [];
  if (main.body) collectLocalFunctionCalls(main.body, functions, commandCalls);
  const commandMatches = [...new Set(commandCalls)].filter((name) =>
    functions.get(name) !== undefined && name.startsWith(commandPrefix)
  );
  return commandMatches.length === 1
    ? functions.get(commandMatches[0])
    : undefined;
}

function switchSelectsCommand(
  node: ts.SwitchStatement,
  command: string,
): boolean {
  if (readsFirstCommandArgument(node.expression)) {
    return node.caseBlock.clauses.some((clause) =>
      ts.isCaseClause(clause) && isStringLiteral(clause.expression, command)
    );
  }
  if (!ts.isIdentifier(node.expression)) return false;
  const variable = node.expression.text;
  const sourceFile = node.getSourceFile();
  const main = sourceFile.statements.find(isMainDeclaration);
  if (!main?.body) return false;
  let isCommandVariable = false;
  const visit = (current: ts.Node): void => {
    if (
      ts.isVariableDeclaration(current) && current.initializer &&
      variableReadsCommand(current, variable)
    ) {
      isCommandVariable = true;
    }
    ts.forEachChild(current, visit);
  };
  visit(main.body);
  return isCommandVariable &&
    node.caseBlock.clauses.some((clause) =>
      ts.isCaseClause(clause) && isStringLiteral(clause.expression, command)
    );
}

function variableReadsCommand(
  declaration: ts.VariableDeclaration,
  variable: string,
): boolean {
  if (!declaration.initializer) return false;
  if (ts.isIdentifier(declaration.name)) {
    return declaration.name.text === variable &&
      readsFirstCommandArgument(declaration.initializer);
  }
  if (!ts.isArrayBindingPattern(declaration.name)) return false;
  const first = declaration.name.elements[0];
  return first !== undefined && ts.isBindingElement(first) &&
    ts.isIdentifier(first.name) && first.name.text === variable &&
    readsDenoArguments(declaration.initializer);
}

function readsFirstCommandArgument(node: ts.Expression): boolean {
  if (ts.isElementAccessExpression(node) && node.argumentExpression) {
    return isZeroLiteral(node.argumentExpression) &&
      readsDenoArguments(node.expression);
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text === "0") {
    return readsDenoArguments(node.expression);
  }
  return false;
}

function readsDenoArguments(node: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === "args" &&
    ts.isIdentifier(node.expression) && node.expression.text === "Deno";
}

function isZeroLiteral(node: ts.Expression): boolean {
  return ts.isNumericLiteral(node) && node.text === "0";
}

function isStringLiteral(node: ts.Expression, value: string): boolean {
  return (ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node)) &&
    node.text === value;
}

function collectLocalFunctionCalls(
  node: ts.Node,
  functions: Map<string, ts.FunctionDeclaration | undefined>,
  output: string[],
): void {
  if (
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
    functions.has(node.expression.text)
  ) {
    output.push(node.expression.text);
    return;
  }
  ts.forEachChild(
    node,
    (child) => collectLocalFunctionCalls(child, functions, output),
  );
}

function hasTaskLauncher(sourceFile: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) && isDenoCommand(node.expression) &&
      node.arguments?.[0] && ts.isStringLiteral(node.arguments[0]) &&
      ["deno", "mise"].includes(node.arguments[0].text)
    ) {
      found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function hasSyntaxErrors(path: string, source: string): boolean {
  const result = ts.transpileModule(source, {
    fileName: path,
    reportDiagnostics: true,
  });
  return (result.diagnostics ?? []).some((diagnostic) =>
    diagnostic.category === ts.DiagnosticCategory.Error
  );
}

function isDenoCommand(expression: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(expression) &&
    expression.name.text === "Command" &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "Deno";
}

function findTaskTableSpan(
  manifestSource: string,
  taskName: string,
): { start_line: number; end_line: number } | undefined {
  const lines = manifestSource.split(/\r?\n/);
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("[")) continue;
    if (isTaskTableHeader(lines[index], taskName)) {
      start = index;
      break;
    }
  }
  if (start < 0) return undefined;

  let end = lines.length - 1;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (
      lines[index].startsWith("[") &&
      !isTaskTableHeader(lines[index], taskName)
    ) {
      end = index - 1;
      break;
    }
  }
  while (end > start && lines[end].trim() === "") end -= 1;
  return { start_line: start + 1, end_line: end + 1 };
}

function isTaskTableHeader(line: string, taskName: string): boolean {
  const header = stripTomlComment(line).trim();
  if (!header.startsWith("[") || header.startsWith("[[")) return false;
  try {
    const table = parseToml(
      `${header}\n__mitase_inventory_marker__ = true`,
    ) as TomlTable;
    const tasks = asRecord(table.tasks);
    return tasks !== undefined && Object.hasOwn(tasks, taskName);
  } catch {
    return false;
  }
}

function stripTomlComment(line: string): string {
  let inBasicString = false;
  let inLiteralString = false;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inBasicString && character === "\\") {
      escaped = true;
      continue;
    }
    if (!inLiteralString && character === '"') {
      inBasicString = !inBasicString;
      continue;
    }
    if (!inBasicString && character === "'") {
      inLiteralString = !inLiteralString;
      continue;
    }
    if (!inBasicString && !inLiteralString && character === "#") {
      return line.slice(0, index);
    }
  }
  return line;
}

async function digestFile(
  root: string,
  path: string,
): Promise<CheckerInputDigest> {
  const content = await Deno.readFile(`${root}/${path}`);
  const digest = await crypto.subtle.digest("SHA-256", content);
  const hex = Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return { path, sha256: `sha256:${hex}` };
}

async function readMiseVersion(): Promise<string> {
  const configured = Deno.env.get("MISE_VERSION")?.trim();
  if (configured) return configured;
  const result = await new Deno.Command("mise", {
    args: ["--version"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(
      `could not determine Mise provider version: ${
        new TextDecoder().decode(result.stderr)
      }`,
    );
  }
  const version = new TextDecoder().decode(result.stdout).trim();
  if (!version) throw new Error("Mise returned an empty version");
  return version;
}

function asRecord(value: unknown): Table | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Table
    : undefined;
}

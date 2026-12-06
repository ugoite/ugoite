import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import ts from "typescript";

export type RustTestSelection = {
  lane: string;
  package: string;
  target: string;
  filter: string | null;
  exact: boolean;
  ignored: boolean;
  selected: boolean;
};

type RecordValue = Record<string, unknown>;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue
    : undefined;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  const record = object(value);
  return record ? Object.values(record).flatMap(strings) : [];
}

function taskRefs(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(taskRefs);
  const record = object(value);
  if (!record) return [];
  const output: string[] = [];
  if (typeof record.task === "string") output.push(record.task);
  if (record.tasks !== undefined) output.push(...taskRefs(record.tasks));
  return output;
}

function shellWords(source: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  for (const char of source) {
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
  if (current) words.push(current);
  return words;
}

function parseCargoTest(
  command: string[],
  lane: string,
): RustTestSelection | null {
  const index = command.findIndex((word, position) =>
    word === "cargo" && command[position + 1] === "test"
  );
  if (index < 0) return null;
  const args = command.slice(index + 2);
  const separator = args.indexOf("--");
  const cargoArgs = args.slice(0, separator < 0 ? undefined : separator);
  const testArgs = separator < 0 ? [] : args.slice(separator + 1);
  let packageName: string | undefined;
  let target: string | undefined;
  for (let cursor = 0; cursor < cargoArgs.length; cursor += 1) {
    const arg = cargoArgs[cursor];
    if (arg === "-p" || arg === "--package") packageName = cargoArgs[++cursor];
    else if (arg.startsWith("--package=")) {
      packageName = arg.slice("--package=".length);
    } else if (arg === "--test") target = cargoArgs[++cursor];
    else if (arg.startsWith("--test=")) target = arg.slice("--test=".length);
  }
  if (!packageName || !target) return null;
  const filter = testArgs.find((arg) => !arg.startsWith("-")) ?? null;
  const exact = testArgs.includes("--exact");
  const ignored = testArgs.includes("--ignored") ||
    testArgs.includes("--include-ignored");
  return {
    lane,
    package: packageName,
    target,
    filter,
    exact,
    ignored,
    selected: filter !== null && exact,
  };
}

function literalString(expression: ts.Expression): string | null {
  return ts.isStringLiteral(expression) ||
      ts.isNoSubstitutionTemplateLiteral(expression)
    ? expression.text
    : null;
}

function denoCommandArgv(source: string, filePath: string): string[][] {
  const file = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const result: string[][] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "Deno" &&
      node.expression.name.text === "Command" && node.arguments?.length
    ) {
      const program = literalString(node.arguments[0]);
      const options = objectLiteral(node.arguments[1]);
      const argsExpression = options?.get("args");
      if (
        program && argsExpression && ts.isArrayLiteralExpression(argsExpression)
      ) {
        const args = argsExpression.elements.map((element) =>
          ts.isExpression(element) ? literalString(element) : null
        );
        if (args.every((value): value is string => value !== null)) {
          if (program === "cargo") result.push([program, ...args]);
          if (program === "bash" || program === "sh") {
            const cargoIndex = args.indexOf("cargo");
            if (cargoIndex >= 0) result.push(args.slice(cargoIndex));
          }
        } else if (program === "cargo") {
          throw new Error(
            `Deno.Command Cargo argv is not literal in ${filePath}`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return result;
}

function objectLiteral(
  expression: ts.Expression | undefined,
): Map<string, ts.Expression> | undefined {
  if (!expression || !ts.isObjectLiteralExpression(expression)) {
    return undefined;
  }
  const result = new Map<string, ts.Expression>();
  for (const property of expression.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const name = property.name;
    const key = ts.isIdentifier(name) || ts.isStringLiteral(name)
      ? name.text
      : undefined;
    if (key) result.set(key, property.initializer);
  }
  return result;
}

function invokedTypescriptFiles(source: string): string[] {
  const result: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const index = rawLine.indexOf("deno run");
    if (index < 0) continue;
    const words = shellWords(rawLine.slice(index + "deno run".length));
    const file = words.find((word) =>
      word.endsWith(".ts") && !word.startsWith("-")
    );
    if (file) result.push(file);
  }
  return result;
}

async function taskClosure(
  root: string,
  taskName: string,
  tasks: RecordValue,
  seen = new Set<string>(),
): Promise<string[]> {
  if (seen.has(taskName)) return [];
  seen.add(taskName);
  const task = object(tasks[taskName]);
  if (!task) {
    throw new Error(`Mise task ancestry references missing task ${taskName}`);
  }
  const output = strings(task.run);
  const children = taskRefs(task.run);
  for (const command of output) {
    for (
      const match of command.matchAll(
        /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
      )
    ) children.push(match[1]);
    for (
      const match of command.matchAll(/\b(?:bash|sh)\s+([A-Za-z0-9_./-]+\.sh)/g)
    ) {
      const path = resolve(root, match[1]);
      try {
        const source = await Deno.readTextFile(path);
        output.push(source);
        for (
          const nested of source.matchAll(
            /\bmise\s+run\s+([A-Za-z0-9][A-Za-z0-9:_-]*)/g,
          )
        ) children.push(nested[1]);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
  }
  for (const child of [...new Set(children)]) {
    output.push(...await taskClosure(root, child, tasks, seen));
  }
  return output;
}

/** Derive exact Cargo selections from the real CI lane task ancestry and Deno source. */
export async function rustTestSelectionsForLane(
  root: string,
  lane: string,
): Promise<RustTestSelection[]> {
  const mise = parseToml(
    await Deno.readTextFile(resolve(root, "mise.toml")),
  ) as unknown;
  const tasks = object(object(mise)?.tasks);
  if (!tasks) throw new Error("mise.toml omitted tasks");
  const roots = Object.entries(tasks).filter(([, raw]) => {
    const task = object(raw);
    return object(task?.env)?.UGOITE_MITASE_EVIDENCE_LANE === lane;
  }).map(([name]) => name);
  if (roots.length !== 1) {
    throw new Error(`Mise does not define one evidence lane task for ${lane}`);
  }
  const commands = await taskClosure(root, roots[0], tasks);
  const selections: RustTestSelection[] = [];
  for (const command of commands) {
    for (const rawLine of command.split(/\r?\n/)) {
      if (/\bcargo\s+test\b/.test(rawLine)) {
        const direct = parseCargoTest(shellWords(rawLine), lane);
        if (direct) selections.push(direct);
      }
    }
    for (const script of invokedTypescriptFiles(command)) {
      const path = resolve(root, script);
      try {
        const source = await Deno.readTextFile(path);
        for (const argv of denoCommandArgv(source, path)) {
          const selection = parseCargoTest(argv, lane);
          if (selection) selections.push(selection);
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
  }
  const keys = new Set<string>();
  for (const selection of selections) {
    const key = JSON.stringify(selection);
    if (keys.has(key)) continue;
    keys.add(key);
  }
  return [...keys].map((key) => JSON.parse(key) as RustTestSelection);
}

import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseToml, type TomlTable } from "smol-toml";

const WRAPPER_PATH = "tools/mitase_checker_run.ts";
const EVIDENCE_PREFIX = "MITASE-CHECKER-EVIDENCE ";
const SHELL_OPERATOR_CHARS = new Set(";&|$<>`'\"\\(){}[]!*?\n\r");

export type CheckerExecutionEvidence = {
  task: string;
  status: "passed" | "failed";
  exit_code: number;
  /** Elapsed execution time in whole milliseconds. */
  duration: number;
};

/** Run one exact registered direct Deno checker invocation once. */
export async function runRegisteredChecker(args: string[]): Promise<number> {
  const [task, separator, ...command] = args;
  if (!task || task.trim() !== task || /\s/.test(task) || separator !== "--") {
    throw new Error(
      `usage: ${WRAPPER_PATH} <registered-task> -- deno run -A <source.ts> [literal args...]`,
    );
  }
  validateDirectCommand(command);
  await assertRegisteredInvocation(task, args);

  const started = performance.now();
  const child = new Deno.Command(command[0], {
    args: command.slice(1),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  const status = await child.status;
  const duration = Math.max(0, Math.round(performance.now() - started));
  const evidence: CheckerExecutionEvidence = {
    task,
    status: status.success ? "passed" : "failed",
    exit_code: status.code,
    duration,
  };
  try {
    await writeEvidence(evidence);
  } catch (error) {
    console.error(
      `could not append checker execution evidence: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  console.log(`${EVIDENCE_PREFIX}${JSON.stringify(evidence)}`);
  return status.code;
}

if (import.meta.main) {
  try {
    Deno.exitCode = await runRegisteredChecker(Deno.args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 2;
  }
}

function validateDirectCommand(command: string[]): void {
  if (
    command.length < 4 || command[0] !== "deno" || command[1] !== "run"
  ) {
    throw new Error(
      "checker wrapper accepts only one direct `deno run` command",
    );
  }
  let scriptIndex = 2;
  while (scriptIndex < command.length && command[scriptIndex].startsWith("-")) {
    if (
      command[scriptIndex] !== "-A" && command[scriptIndex] !== "--allow-all"
    ) {
      throw new Error(
        "checker wrapper received an unsupported Deno run option",
      );
    }
    scriptIndex += 1;
  }
  const source = command[scriptIndex];
  if (!source || !source.endsWith(".ts")) {
    throw new Error(
      "checker wrapper requires one literal TypeScript entrypoint",
    );
  }
  if (
    command.some((argument) =>
      [...argument].some((char) => SHELL_OPERATOR_CHARS.has(char))
    )
  ) {
    throw new Error(
      "checker wrapper rejects shell syntax in command arguments",
    );
  }
}

async function assertRegisteredInvocation(taskName: string, args: string[]) {
  const manifestPath = `${Deno.cwd()}/mise.toml`;
  const manifest = parseToml(
    await Deno.readTextFile(manifestPath),
  ) as TomlTable;
  const tasks = asRecord(manifest.tasks);
  const task = asRecord(tasks?.[taskName]);
  if (!task || typeof task.run !== "string") {
    throw new Error(`Mise task ${taskName} is not a direct task registration`);
  }
  if (
    task.if !== undefined && task.if !== true ||
    ["depends", "depends_post", "depends_order", "dir", "cwd", "shell"]
      .some((key) => task[key] !== undefined)
  ) {
    throw new Error(`Mise task ${taskName} is conditional or composed`);
  }

  const registered = splitLiteralWords(task.run);
  if (
    registered.some((word) =>
      [...word].some((char) => SHELL_OPERATOR_CHARS.has(char))
    ) ||
    registered[0] !== "deno" || registered[1] !== "run"
  ) {
    throw new Error(`Mise task ${taskName} is not a literal Deno task wrapper`);
  }
  let sourceIndex = 2;
  while (
    sourceIndex < registered.length && registered[sourceIndex].startsWith("-")
  ) {
    if (
      registered[sourceIndex] !== "-A" &&
      registered[sourceIndex] !== "--allow-all"
    ) {
      throw new Error(
        `Mise task ${taskName} uses an unsupported wrapper option`,
      );
    }
    sourceIndex += 1;
  }
  if (registered[sourceIndex] !== WRAPPER_PATH) {
    throw new Error(
      `Mise task ${taskName} does not run the checker evidence wrapper`,
    );
  }
  const registeredArgs = registered.slice(sourceIndex + 1);
  if (!sameWords(registeredArgs, args)) {
    throw new Error(
      `Mise task ${taskName} arguments do not match its registration`,
    );
  }
}

async function writeEvidence(
  evidence: CheckerExecutionEvidence,
): Promise<void> {
  const configured = getEvidencePath();
  if (!configured) return;
  const { absolute, createParent } = configured;
  const workspace = await Deno.realPath(Deno.cwd());
  if (absolute === workspace || absolute.startsWith(`${workspace}/`)) {
    throw new Error(
      "checker evidence file must be outside the repository checkout",
    );
  }
  if (createParent) {
    await Deno.mkdir(dirname(absolute), { recursive: true });
  }
  const parent = await Deno.realPath(dirname(absolute));
  if (parent === workspace || parent.startsWith(`${workspace}/`)) {
    throw new Error(
      "checker evidence file must be outside the repository checkout",
    );
  }
  try {
    const canonicalFile = await Deno.realPath(absolute);
    if (
      canonicalFile === workspace || canonicalFile.startsWith(`${workspace}/`)
    ) {
      throw new Error(
        "checker evidence file must be outside the repository checkout",
      );
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }

  const file = await Deno.open(absolute, {
    write: true,
    append: true,
    create: true,
  });
  try {
    await file.write(new TextEncoder().encode(`${JSON.stringify(evidence)}\n`));
    await file.sync();
  } finally {
    file.close();
  }
}

function getEvidencePath(): { absolute: string; createParent: boolean } | null {
  const explicit = Deno.env.get("MITASE_CHECKER_EVIDENCE_FILE")?.trim();
  if (explicit) {
    return {
      absolute: isAbsolute(explicit) ? explicit : resolve(Deno.cwd(), explicit),
      createParent: false,
    };
  }

  const evidenceDir = Deno.env.get("UGOITE_MITASE_EVIDENCE_DIR")?.trim();
  const lane = Deno.env.get("UGOITE_MITASE_EVIDENCE_LANE")?.trim();
  if (!evidenceDir || !lane) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(lane)) {
    throw new Error("Mitase evidence lane must be a safe path segment");
  }
  const root = isAbsolute(evidenceDir)
    ? evidenceDir
    : resolve(Deno.cwd(), evidenceDir);
  return {
    absolute: join(root, lane, "checkers.jsonl"),
    createParent: true,
  };
}

function splitLiteralWords(value: string): string[] {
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

function sameWords(left: string[], right: string[]): boolean {
  return left.length === right.length &&
    left.every((word, index) => word === right[index]);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

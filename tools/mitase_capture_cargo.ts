import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const COMPONENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function cargoTestIdentity(
  command: readonly string[],
): [string, string] {
  if (command.length < 3 || command[0] !== "cargo" || command[1] !== "test") {
    throw new Error("only a literal cargo test invocation can be captured");
  }
  const separator = command.indexOf("--", 2);
  const args = command.slice(2, separator < 0 ? undefined : separator);
  const packages: string[] = [];
  const targets: string[] = [];
  let extraTargetSelector = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "-p" || argument === "--package") {
      const value = args[++index];
      if (!value) throw new Error("Cargo package selector omitted its value");
      packages.push(value);
    } else if (argument.startsWith("--package=")) {
      packages.push(argument.slice("--package=".length));
    } else if (argument.startsWith("-p") && argument.length > 2) {
      packages.push(argument.slice(2));
    } else if (argument === "--test") {
      const value = args[++index];
      if (!value) {
        throw new Error("Cargo integration-test selector omitted its value");
      }
      targets.push(value);
    } else if (argument.startsWith("--test=")) {
      targets.push(argument.slice("--test=".length));
    } else if (
      [
        "--lib",
        "--bins",
        "--examples",
        "--tests",
        "--benches",
        "--all-targets",
        "--bin",
        "--example",
        "--bench",
      ].includes(argument)
    ) {
      extraTargetSelector = true;
    }
  }
  if (packages.length !== 1 || targets.length !== 1 || extraTargetSelector) {
    throw new Error(
      "capture requires exactly one package and one --test target selector",
    );
  }
  const [packageName] = packages;
  const [target] = targets;
  if (!COMPONENT.test(packageName) || !COMPONENT.test(target)) {
    throw new Error(
      "Cargo package and target names cannot be used as safe report qualifiers",
    );
  }
  return [packageName, target];
}

function pathIsWithin(parent: string, child: string): boolean {
  const childRelative = relative(parent, child);
  return childRelative === "" ||
    (!childRelative.startsWith(`..${sep}`) && childRelative !== ".." &&
      !isAbsolute(childRelative));
}

function reportPaths(evidenceDirectory: string, command: readonly string[]): {
  report: string;
  exitCode: string;
} {
  const workspace = resolve(Deno.cwd());
  const directory = resolve(evidenceDirectory);
  if (pathIsWithin(workspace, directory)) {
    throw new Error("Cargo evidence outputs must be outside the workspace");
  }
  const [packageName, target] = cargoTestIdentity(command);
  const report = resolve(
    directory,
    `rust-libtest-${packageName}~${target}.txt`,
  );
  return { report, exitCode: `${report}.exit-code` };
}

async function writeExitCode(path: string, code: number): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(temporary, `${code}\n`, { createNew: true });
    await Deno.rename(temporary, path);
  } catch (error) {
    await Deno.remove(temporary).catch(() => {});
    throw error;
  }
}

export async function captureCargoTest(
  evidenceDirectory: string,
  command: readonly string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<number> {
  const { report, exitCode } = reportPaths(evidenceDirectory, command);
  await Deno.mkdir(dirname(report), { recursive: true });
  const reportHandle = await Deno.open(report, {
    create: true,
    truncate: true,
    write: true,
  });
  let statusCode = 1;
  try {
    const child = new Deno.Command(command[0], {
      args: command.slice(1),
      cwd: options.cwd,
      env: options.env,
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const reader = child.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await reportHandle.write(value);
        await Deno.stdout.write(value);
      }
    } finally {
      reader.releaseLock();
    }
    const status = await child.status;
    statusCode = status.success ? 0 : status.code > 0 ? status.code : 1;
  } finally {
    reportHandle.close();
  }
  await writeExitCode(exitCode, statusCode);
  return statusCode;
}

function parseArguments(
  args: string[],
): { evidenceDirectory: string; command: string[] } {
  let evidenceDirectory: string | undefined;
  let command: string[] | undefined;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--") {
      command = args.slice(index + 1);
      break;
    }
    if (args[index] === "--evidence-dir") {
      evidenceDirectory = args[++index];
      if (!evidenceDirectory) throw new Error("--evidence-dir requires a path");
    } else if (args[index] === "cargo") {
      command = args.slice(index);
      break;
    } else {
      throw new Error(`unknown argument ${args[index]}`);
    }
  }
  if (!evidenceDirectory) throw new Error("--evidence-dir is required");
  if (!command || command.length === 0) {
    throw new Error("a Cargo test command is required after --");
  }
  return { evidenceDirectory, command };
}

async function main(args: string[]): Promise<number> {
  const parsed = parseArguments(args);
  try {
    return await captureCargoTest(parsed.evidenceDirectory, parsed.command);
  } catch (error) {
    console.error(
      `Cargo evidence capture failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 2;
  }
}

if (import.meta.main) Deno.exit(await main(Deno.args));

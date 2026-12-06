import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  buildMiseCheckerInventorySnapshot,
  collectMiseCheckerInventory,
} from "./mitase_checker_inventory.ts";
import { inventoryFingerprint } from "./mitase_inventory_bundle.ts";

const INVENTORY_SCHEMA = "mitase/test-inventory/v2";

type Arguments = {
  workspace: string;
  revision: string;
  profile: string;
  output: string;
};

function parseArguments(args: string[]): Arguments {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (
      !option?.startsWith("--") || value === undefined || values.has(option)
    ) {
      throw new Error("Expected unique checker inventory option/value pairs");
    }
    values.set(option, value);
  }
  const required = ["--workspace", "--revision", "--profile", "--output"];
  for (const option of required) {
    if (!values.has(option)) {
      throw new Error(`Missing required option ${option}`);
    }
  }
  if (values.size !== required.length) {
    throw new Error("Unknown checker inventory option");
  }
  const revision = values.get("--revision")!;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
    throw new Error("revision must be a full lowercase Git object ID");
  }
  const profile = values.get("--profile")!;
  if (!profile.trim() || profile.trim() !== profile) {
    throw new Error("profile must be a non-empty trimmed string");
  }
  return {
    workspace: values.get("--workspace")!,
    revision,
    profile,
    output: values.get("--output")!,
  };
}

async function run(arguments_: Arguments): Promise<void> {
  const workspace = await Deno.realPath(arguments_.workspace);
  const currentRevision = await gitHead(workspace);
  if (currentRevision !== arguments_.revision) {
    throw new Error(
      "requested revision does not match the checked-out workspace",
    );
  }
  await requireCleanCheckout(workspace);

  if (!isAbsolute(arguments_.output)) {
    throw new Error("checker inventory output path must be absolute");
  }
  const output = resolve(arguments_.output);
  if (pathIsWithin(workspace, output)) {
    throw new Error("checker inventory output must be outside the checkout");
  }
  const outputDirectory = await Deno.realPath(dirname(output));
  if (pathIsWithin(workspace, outputDirectory)) {
    throw new Error("checker inventory output resolves inside the checkout");
  }

  const inventory = await collectMiseCheckerInventory(workspace);
  const snapshot = await buildMiseCheckerInventorySnapshot(
    inventory,
    arguments_.revision,
    arguments_.profile,
    inventoryFingerprint,
  );
  const payload = {
    schema: INVENTORY_SCHEMA,
    snapshots: [snapshot],
  };
  await Deno.writeTextFile(output, `${JSON.stringify(payload, null, 2)}\n`);
}

async function gitHead(workspace: string): Promise<string> {
  const result = await new Deno.Command("git", {
    args: ["rev-parse", "--verify", "HEAD"],
    cwd: workspace,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error("could not read the checked-out Git revision");
  }
  return new TextDecoder().decode(result.stdout).trim();
}

async function requireCleanCheckout(workspace: string): Promise<void> {
  const result = await new Deno.Command("git", {
    args: ["status", "--porcelain", "--untracked-files=all", "--", "."],
    cwd: workspace,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) throw new Error("could not verify a clean checkout");
  if (new TextDecoder().decode(result.stdout).trim()) {
    throw new Error("checker inventory requires a clean checkout");
  }
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const pathFromParent = relative(parent, candidate);
  return pathFromParent === "" ||
    (!isAbsolute(pathFromParent) && pathFromParent !== ".." &&
      !pathFromParent.startsWith(`..${sep}`));
}

if (import.meta.main) {
  try {
    await run(parseArguments(Deno.args));
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "checker inventory collection failed",
    );
    Deno.exit(1);
  }
}

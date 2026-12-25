const frontendDirectory = new URL("../", import.meta.url);
const checkedInDirectory = new URL(
  "../crates/ugoite-cli/assets/tool-host/",
  frontendDirectory,
);
const temporaryDirectory = new URL(
  "../target/tool-host-verify/",
  frontendDirectory,
);

const command = new Deno.Command("deno", {
  args: ["task", "tool-host:build"],
  cwd: frontendDirectory,
  env: {
    UGOITE_TOOL_HOST_BUILD_DIR: "../target/tool-host-verify-build",
    UGOITE_TOOL_HOST_OUT_DIR: "../target/tool-host-verify",
  },
  stdout: "inherit",
  stderr: "inherit",
});
const result = await command.output();
if (!result.success) Deno.exit(result.code);

const listFiles = async (directory: URL): Promise<string[]> => {
  const paths: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    if (!entry.isFile) {
      throw new Error(`Unexpected directory in bundle: ${entry.name}`);
    }
    paths.push(entry.name);
  }
  return paths.sort();
};

const expectedFiles = await listFiles(checkedInDirectory);
const generatedFiles = await listFiles(temporaryDirectory);
if (expectedFiles.join("\n") !== generatedFiles.join("\n")) {
  throw new Error(
    `CLI Tool assets differ. Checked in: ${
      expectedFiles.join(", ")
    }; generated: ${generatedFiles.join(", ")}`,
  );
}

for (const file of expectedFiles) {
  const [expected, generated] = await Promise.all([
    Deno.readFile(new URL(file, checkedInDirectory)),
    Deno.readFile(new URL(file, temporaryDirectory)),
  ]);
  if (
    expected.length !== generated.length ||
    expected.some((byte, index) => byte !== generated[index])
  ) {
    throw new Error(`CLI Tool asset is stale: ${file}`);
  }
}

console.log("CLI Tool host assets match the reproducible frontend build.");

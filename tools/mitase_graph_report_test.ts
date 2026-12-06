import { assertEquals } from "@std/assert/equals";

const root = new URL("../", import.meta.url).pathname;
const scriptPath = new URL("../scripts/mitase", import.meta.url).pathname;

async function writeFixture(path: string, contents: string): Promise<void> {
  const separator = path.lastIndexOf("/");
  await Deno.mkdir(path.slice(0, separator), { recursive: true });
  await Deno.writeTextFile(path, contents);
}

Deno.test("Mitase exposes the official graph v2 for a sparse requirement", async () => {
  const fixtureRoot = await Deno.makeTempDir({ prefix: "mitase-graph-v2-" });
  try {
    await writeFixture(
      `${fixtureRoot}/mitase.yaml`,
      `schema: mitase/config/v2
workspace:
  spec_roots: [docs/mitase]
  excludes: [target/**]
inventory:
  active_profile: default
  profiles:
    - id: default
      providers: { rust: { mode: test, include_tests: true }, documentation: {}, declared: {}, shell: {} }
validation:
  preset: standard
`,
    );
    await writeFixture(
      `${fixtureRoot}/Cargo.toml`,
      `[package]
name = "mitase-graph-report-fixture"
version = "0.1.0"
edition = "2021"
`,
    );
    await writeFixture(
      `${fixtureRoot}/src/lib.rs`,
      `pub fn create_entry() -> &'static str { "entry" }

#[cfg(test)]
mod tests {
    #[test]
    fn creates_entry() {
        assert_eq!(super::create_entry(), "entry");
    }
}
`,
    );
    await writeFixture(
      `${fixtureRoot}/docs/mitase/specification.yaml`,
      `requirements:
  REQ-GRAPH-001:
    statement: Creating an Entry produces a durable value.
    implements: src/lib.rs#symbol=create_entry
    verifies: src/lib.rs#test=tests%3A%3Acreates_entry
`,
    );

    const init = await new Deno.Command("git", {
      args: ["init", "--quiet", fixtureRoot],
      cwd: root,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(init.success, true, new TextDecoder().decode(init.stderr));
    const add = await new Deno.Command("git", {
      args: ["-C", fixtureRoot, "add", "."],
      cwd: root,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(add.success, true, new TextDecoder().decode(add.stderr));
    const commit = await new Deno.Command("git", {
      args: [
        "-C",
        fixtureRoot,
        "-c",
        "user.name=Mitase fixture",
        "-c",
        "user.email=mitase-fixture@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "fixture",
      ],
      cwd: root,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(commit.success, true, new TextDecoder().decode(commit.stderr));

    const result = await new Deno.Command("bash", {
      args: [scriptPath, "report", "graph", fixtureRoot],
      cwd: root,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(result.stderr);
    assertEquals(result.success, true, stderr);
    const report = JSON.parse(new TextDecoder().decode(result.stdout));
    assertEquals(report.schema_version, "mitase/cli/v2");
    assertEquals(report.operation, "report graph");
    assertEquals(report.data.contract_version, "mitase/graph-report/v2");
    const requirement = report.data.items.find((item: { id: string }) =>
      item.id === "REQ-GRAPH-001"
    );
    assertEquals(
      requirement?.criteria?.[0]?.id,
      "REQ-GRAPH-001#criterion.default",
    );
  } finally {
    await Deno.remove(fixtureRoot, { recursive: true });
  }
});

import { assertEquals } from "@std/assert";
import { rustTestSelectionsForLane } from "./mitase_rust_test_selection.ts";

Deno.test("derives exact S3 Cargo targets from hosted lane ancestry", async () => {
  const selections = await rustTestSelectionsForLane(
    Deno.cwd(),
    "s3-shared-authorization",
  );
  assertEquals(
    selections.map(({ package: packageName, target }) =>
      `${packageName}::${target}`
    ).sort(),
    [
      "ugoite-iceberg::s3_recovery",
      "ugoite-storage::s3_contract",
    ],
  );
  assertEquals(selections.some((selection) => selection.selected), false);
});

Deno.test("derives ignored older-CLI exact selection from the task's Deno source", async () => {
  const selections = await rustTestSelectionsForLane(Deno.cwd(), "rust-test");
  const dedicated = selections.filter((selection) =>
    selection.package === "ugoite-iceberg" &&
    selection.target === "test_older_cli_knowledge_preservation"
  );
  assertEquals(dedicated.length, 1);
  assertEquals(
    dedicated[0].filter,
    "older_cli_updates_unrelated_knowledge_without_rewriting_composition",
  );
  assertEquals(dedicated[0].exact, true);
  assertEquals(dedicated[0].ignored, true);
  assertEquals(dedicated[0].selected, true);
});

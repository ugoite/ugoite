import { assertEquals } from "@std/assert";
import { collectMiseCheckerInventory } from "./mitase_checker_inventory.ts";

const fixture = new URL(
  "./fixtures/mitase-checker-inventory/",
  import.meta.url,
).pathname;

Deno.test("Mise checker inventory binds direct registrations to AST symbols", async () => {
  const result = await collectMiseCheckerInventory(fixture, {
    providerVersion: "mise 2025.11.3 fixture",
  });
  const collection = result.collection;
  assertEquals(collection.provider, "mise");
  assertEquals(collection.provider_version, "mise 2025.11.3 fixture");
  assertEquals(
    collection.checkers.map((checker) => checker.name),
    ["check:command", "check:direct"],
  );
  assertEquals(
    collection.checkers.map((checker) => checker.entrypoint.selector.name),
    ["verifyCheck", "main"],
  );
  assertEquals(
    collection.checkers.map((checker) => checker.applicability),
    ["active", "active"],
  );
  assertEquals(
    collection.checkers.map((checker) => checker.location),
    [
      { start_line: 6, end_line: 7 },
      { start_line: 3, end_line: 4 },
    ],
  );
  assertEquals(
    collection.inputs.map((input) => input.path),
    ["mise.toml", "tools/check.ts", "tools/commands.ts"],
  );
  assertEquals(result.entrypoint_spans.map((entry) => entry.span.path), [
    "tools/commands.ts",
    "tools/check.ts",
  ]);
  assertEquals(
    result.entrypoint_spans.map(({ span }) => [
      span.start_line,
      span.end_line,
    ]),
    [[12, 16], [1, 3]],
  );
  assertEquals(
    result.orchestration.map(({ name, reason }) => [name, reason]),
    [
      ["check:composed", "composed-task"],
      ["check:source-wrapper", "source-task-wrapper"],
      ["check:wrapper", "task-wrapper"],
    ],
  );
  assertEquals(
    result.omissions.map(({ name, reason }) => [name, reason]),
    [
      ["check:conditional", "conditional-task"],
      ["check:native", "unsupported-launcher"],
    ],
  );
});

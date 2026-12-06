import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  captureCargoTest,
  cargoTestIdentity,
} from "./mitase_capture_cargo_test.ts";

Deno.test("derives an exact report qualifier from a single Cargo test target", () => {
  assertEquals(
    cargoTestIdentity([
      "cargo",
      "test",
      "-p",
      "ugoite-storage",
      "--test",
      "s3_contract",
      "--locked",
      "--",
      "--test-threads=1",
    ]),
    ["ugoite-storage", "s3_contract"],
  );
  assertEquals(
    cargoTestIdentity([
      "cargo",
      "test",
      "--package=ugoite-storage",
      "--test=s3_contract",
    ]),
    ["ugoite-storage", "s3_contract"],
  );
});

Deno.test("rejects ambiguous or unsafe Cargo target selectors", () => {
  for (
    const command of [
      ["cargo", "test", "--workspace"],
      [
        "cargo",
        "test",
        "-p",
        "ugoite-storage",
        "--test",
        "s3_contract",
        "--lib",
      ],
      ["cargo", "test", "-p", "a", "-p", "b", "--test", "s3_contract"],
      ["cargo", "test", "-p", "ugoite-storage", "--test", "bad/target"],
    ]
  ) {
    assertThrows(() => cargoTestIdentity(command), Error);
  }
});

Deno.test("rejects evidence output inside the repository before launching Cargo", async () => {
  await assertRejects(
    () =>
      captureCargoTest(`${Deno.cwd()}/target/evidence`, [
        "cargo",
        "test",
        "-p",
        "ugoite-storage",
        "--test",
        "s3_contract",
      ]),
    Error,
    "outside the workspace",
  );
});

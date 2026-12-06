import { assertEquals } from "@std/assert/equals";

const gate = new URL("../scripts/is-mitase-v3-cutover-pr.sh", import.meta.url);
const legacyBase = "e091fec63bd6a492cf267d93d2b628258df93e86";

async function allowed(overrides: Record<string, string> = {}): Promise<boolean> {
  const command = new Deno.Command("bash", {
    args: [gate.pathname],
    env: {
      EVENT_NAME: "pull_request",
      BASE_REF: "main",
      BASE_SHA: legacyBase,
      HEAD_REF: "mitase-v034-adoption",
      HEAD_REPOSITORY: "ugoite/ugoite",
      REPOSITORY: "ugoite/ugoite",
      PULL_REQUEST_NUMBER: "5405",
      ...overrides,
    },
    stdout: "null",
    stderr: "null",
  });
  return (await command.output()).success;
}

Deno.test("legacy-base migration acceptance is limited to its exact PR context", async () => {
  assertEquals(await allowed(), true);

  const rejectedContexts: Record<string, string>[] = [
    { EVENT_NAME: "push" },
    { PULL_REQUEST_NUMBER: "5406" },
    { PULL_REQUEST_NUMBER: "" },
    { BASE_REF: "release" },
    { BASE_SHA: "0000000000000000000000000000000000000000" },
    { HEAD_REF: "user/mitase-v034-adoption" },
    { HEAD_REPOSITORY: "fork/ugoite" },
    { REPOSITORY: "" },
  ];
  for (const overrides of rejectedContexts) {
    assertEquals(await allowed(overrides), false, JSON.stringify(overrides));
  }
});

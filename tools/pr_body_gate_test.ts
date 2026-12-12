import { assertEquals } from "@std/assert/equals";
import { sectionText, validatePrBody } from "./pr_body_gate.ts";

const validBody = [
  "## Summary",
  "",
  "Migrate the timestamp contract.",
  "",
  "## Knowledge Compatibility Review",
  "",
  "- [x] No effect on the v0.1 Knowledge semantic contract.",
  "",
  "## Maintenance Budget Review",
  "",
  "- [x] No new semantic owner, compatibility adapter, specification authority, or test surface.",
  "",
  "## Testing",
  "",
  "- [x] `mise run mitase:check`",
  "",
].join("\n");

Deno.test("pr_body_gate accepts a complete PR body", () => {
  assertEquals(validatePrBody(validBody), []);
});

Deno.test("pr_body_gate requires every template section", () => {
  const errors = validatePrBody("## Summary\n\nFilled.\n");
  assertEquals(
    errors.some((error) => error.includes("## Knowledge Compatibility Review")),
    true,
  );
  assertEquals(
    errors.some((error) => error.includes("## Testing")),
    true,
  );
});

Deno.test("pr_body_gate rejects the Summary placeholder", () => {
  assertEquals(
    validatePrBody(validBody.replace(
      "Migrate the timestamp contract.",
      "-",
    )).some((error) => error.includes("Summary section must be filled in")),
    true,
  );
});

Deno.test("REQ-OPS-060: maintenance classification is checked by the existing PR gate", () => {
  assertEquals(validatePrBody(validBody), []);
  const changed = validBody.replace(
    "- [x] No new semantic owner, compatibility adapter, specification authority, or test surface.",
    [
      "- [x] A maintenance surface is added or retained; justify its owner, release basis, and minimum proof.",
      "Owner: ugoite-core signed cursor codec",
      "Release basis: not applicable; internal reuse",
      "Proof: signed cursor tests plus SQL and Entry continuation tests",
    ].join("\n"),
  );
  assertEquals(validatePrBody(changed), []);
  const invalid = [
    validBody.replace("No new semantic owner", "Some unknown semantic owner"),
    validBody.replace(
      "- [x] No new semantic owner, compatibility adapter, specification authority, or test surface.",
      "- [ ] No new semantic owner, compatibility adapter, specification authority, or test surface.",
    ),
    changed.replace(
      "Proof: signed cursor tests plus SQL and Entry continuation tests",
      "Proof: <smallest behavioral check and any cross-boundary check>",
    ),
    changed.replace(
      "Release basis: not applicable; internal reuse",
      "Release basis:",
    ),
    changed.replace(
      "- [x] A maintenance surface is added or retained; justify its owner, release basis, and minimum proof.",
      "- [x] A maintenance surface is added or retained; justify its owner, release basis, and minimum proof.\n- [x] No new semantic owner, compatibility adapter, specification authority, or test surface.",
    ),
  ];
  for (const body of invalid) {
    assertEquals(
      validatePrBody(body).some((error) =>
        error.includes("Maintenance Budget Review")
      ),
      true,
      body,
    );
  }
});

Deno.test("REQ-OPS-060: maintenance classification is selected from the PR template", async () => {
  const template = await Deno.readTextFile(
    new URL("../.github/pull_request_template.md", import.meta.url),
  );
  const templateReview = sectionText(template, "Maintenance Budget Review");
  const completedReview = templateReview.replace(
    "- [ ] No new semantic owner, compatibility adapter, specification authority, or",
    "- [x] No new semantic owner, compatibility adapter, specification authority, or",
  );
  const body = validBody.replace(
    "- [x] No new semantic owner, compatibility adapter, specification authority, or test surface.",
    completedReview,
  );
  assertEquals(validatePrBody(body), []);
});

Deno.test("pr_body_gate delegates classification to the canonical validator", () => {
  const twoChecked = validBody.replace(
    "- [x] No effect on the v0.1 Knowledge semantic contract.",
    "- [x] No effect on the v0.1 Knowledge semantic contract.\n- [x] Preserving implementation change; the canonical fixture and focused tests remain passing.\nEvidence: done.",
  );
  assertEquals(
    validatePrBody(twoChecked).some((error) =>
      error.includes("exactly one valid classification")
    ),
    true,
  );
});

Deno.test("pr_body_gate requires a Testing checklist item", () => {
  const withoutChecklist = validBody.replace(
    "- [x] `mise run mitase:check`",
    "Ran the checks.",
  );
  assertEquals(
    validatePrBody(withoutChecklist).some((error) =>
      error.includes("Testing section must include at least one checklist item")
    ),
    true,
  );
});

Deno.test("pr_body_gate extracts sections case-insensitively", () => {
  assertEquals(
    sectionText(validBody, "summary"),
    "Migrate the timestamp contract.",
  );
  assertEquals(sectionText("no headings", "Summary"), "");
});

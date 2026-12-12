import { assertEquals } from "@std/assert/equals";
import { validateKnowledgeCompatibilityReview } from "./knowledge_compatibility.ts";

const contract = await Deno.readTextFile(
  "docs/architecture/release/v0.1-knowledge-compatibility.md",
);
const template = await Deno.readTextFile(".github/pull_request_template.md");
function requireText(source: string, expected: string, owner: string): void {
  assertEquals(
    source.includes(expected),
    true,
    `${owner} must contain ${expected}`,
  );
}

const compatibilityReviewCases = [
  {
    name: "no-effect classification",
    valid: true,
    review: "- [x] No effect on the v0.1 Knowledge semantic contract.",
  },
  {
    name: "preserving classification with evidence",
    valid: true,
    review: [
      "- [x] Preserving implementation change; the canonical fixture and focused tests remain passing.",
      "Evidence: canonical fixture passes.",
    ].join("\n"),
  },
  {
    name: "breaking classification with decision",
    valid: true,
    review: [
      "- [x] Breaking semantic change; an explicit versioned contract or migration/re-encoding decision is documented.",
      "Decision: versioned re-encoding approved.",
    ].join("\n"),
  },
  {
    name: "no classification",
    valid: false,
    review: "- [ ] No effect on the v0.1 Knowledge semantic contract.",
  },
  {
    name: "two classifications",
    valid: false,
    review: [
      "- [x] No effect on the v0.1 Knowledge semantic contract.",
      "- [x] Preserving implementation change; the canonical fixture and focused tests remain passing.",
      "Evidence: canonical fixture passes.",
    ].join("\n"),
  },
  {
    name: "preserving classification without evidence",
    valid: false,
    review:
      "- [x] Preserving implementation change; the canonical fixture and focused tests remain passing.",
  },
  {
    name: "preserving classification with empty evidence",
    valid: false,
    review: [
      "- [x] Preserving implementation change; the canonical fixture and focused tests remain passing.",
      "Evidence:",
    ].join("\n"),
  },
  {
    name: "preserving classification with untouched placeholder",
    valid: false,
    review: [
      "- [x] Preserving implementation change; the canonical fixture and focused tests remain passing.",
      "Evidence: <required for preserving changes>",
    ].join("\n"),
  },
  {
    name: "breaking classification without decision",
    valid: false,
    review:
      "- [x] Breaking semantic change; an explicit versioned contract or migration/re-encoding decision is documented.",
  },
  {
    name: "breaking classification with empty decision",
    valid: false,
    review: [
      "- [x] Breaking semantic change; an explicit versioned contract or migration/re-encoding decision is documented.",
      "Decision:",
    ].join("\n"),
  },
  {
    name: "breaking classification with untouched placeholder",
    valid: false,
    review: [
      "- [x] Breaking semantic change; an explicit versioned contract or migration/re-encoding decision is documented.",
      "Decision: <required for breaking changes>",
    ].join("\n"),
  },
];

// REQ-OPS-043
Deno.test("Knowledge Compatibility Review uses one canonical validation matrix", () => {
  for (const testCase of compatibilityReviewCases) {
    const body = `## Knowledge Compatibility Review\n\n${testCase.review}`;
    assertEquals(
      validateKnowledgeCompatibilityReview(body).length === 0,
      testCase.valid,
      testCase.name,
    );
  }
});

// REQ-STO-014
Deno.test("v0.1 fixture is documented as a semantic compatibility oracle", async () => {
  const fixture = JSON.parse(
    await Deno.readTextFile(
      "crates/ugoite-iceberg/tests/fixtures/v0.1-knowledge.json",
    ),
  ) as {
    fixture_version?: number;
    release?: string;
    space?: {
      entries?: unknown[];
      update?: { expected_history_length?: number };
    };
  };
  assertEquals(fixture.fixture_version, 1);
  assertEquals(fixture.release, "v0.1");
  assertEquals(
    fixture.space?.entries?.length,
    fixture.space?.update?.expected_history_length,
  );
  requireText(contract, "canonical semantic fixture", "compatibility contract");
  requireText(contract, "must remain readable", "compatibility contract");
});

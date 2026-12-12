import { validateKnowledgeCompatibilityReview } from "./knowledge_compatibility.ts";

export const requiredSections = [
  "## Summary",
  "## Knowledge Compatibility Review",
  "## Maintenance Budget Review",
  "## Testing",
];

export function sectionText(body: string, heading: string): string {
  const match = body.match(
    new RegExp(`##\\s*${heading}\\s*\\n+([\\s\\S]*?)(?:\\n##\\s|$)`, "i"),
  );
  return match?.[1]?.trim() ?? "";
}

const maintenanceClassifications = [
  "No new semantic owner, compatibility adapter, specification authority, or test surface.",
  "A maintenance surface is added or retained; justify its owner, release basis, and minimum proof.",
] as const;

/** Require a reviewable maintenance classification, not a claim that tests passed. */
export function validateMaintenanceReview(body: string): string[] {
  const review = sectionText(body, "Maintenance Budget Review");
  if (!review) return ["Maintenance Budget Review is missing or empty."];
  const checked = (review.match(/^\s*-\s*\[[xX]\]\s+.+$/gm) ?? [])
    .map((line) => line.replace(/^\s*-\s*\[[xX]\]\s+/, "").trim());
  if (
    checked.length !== 1 ||
    !maintenanceClassifications.includes(
      checked[0] as (typeof maintenanceClassifications)[number],
    )
  ) {
    return [
      "Maintenance Budget Review must select exactly one valid classification.",
    ];
  }
  if (checked[0] !== maintenanceClassifications[1]) return [];
  const errors: string[] = [];
  for (const name of ["Owner", "Release basis", "Proof"]) {
    const note = review.split("\n")
      .find((line) => line.trimStart().startsWith(name + ":"))
      ?.trimStart().slice(name.length + 1).trim() ?? "";
    if (!note || /^<.*>$/.test(note) || /^(?:todo|tbd)$/i.test(note)) {
      errors.push(
        "Maintenance Budget Review requires a concrete " + name +
          ": note for a changed surface.",
      );
    }
  }
  return errors;
}

export function validatePrBody(body: string): string[] {
  const errors: string[] = [];

  for (const section of requiredSections) {
    if (!body.toLowerCase().includes(section.toLowerCase())) {
      errors.push(`Missing required section: ${section}`);
    }
  }

  const summaryText = sectionText(body, "Summary");
  if (
    !summaryText || summaryText === "-" || /^-\s*$/.test(summaryText)
  ) {
    errors.push(
      "Summary section must be filled in and cannot remain the '-' placeholder.",
    );
  }

  errors.push(...validateKnowledgeCompatibilityReview(body));
  errors.push(...validateMaintenanceReview(body));

  const testingText = sectionText(body, "Testing");
  if (!/- \[(?: |x|X)\]/.test(testingText)) {
    errors.push("Testing section must include at least one checklist item.");
  }

  return errors;
}

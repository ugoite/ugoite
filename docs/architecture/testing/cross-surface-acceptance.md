---
title: "Cross-surface acceptance"
---

This page explains the acceptance model and the generated capability report. It
does not define product requirements or serve as a run-status ledger. Mitase
owns current journey criteria and their verification bindings; the portable API
registry owns the published operation inventory.

## One Knowledge outcome across surfaces

Parity means reaching the same durable Knowledge outcome from different
surfaces, not building the same screen or command twice. The Frontend may use
Create and Edit dialogs while the CLI uses `form save`; parity passes when the
persisted Form carries equivalent schema semantics.

`JOURNEY-KNOWLEDGE-001` covers Space create -> Form establish -> Entry create ->
Entry edit -> Search -> History -> Restore. Its key postconditions are:

- a Space reopens with identical compatibility semantics;
- Form schema and field interpretation are consistent;
- create and edit append the expected Knowledge revisions;
- validation and optimistic concurrency have equivalent outcomes;
- search observes the updated durable Entry; and
- restore appends history without shortening it.

The owning Criteria and exact Proof owners are declared in Mitase. Business
rules for validation, error classification, concurrency, and history belong to
the shared Rust boundary. Surface tests verify their transport and interaction
boundaries.

## Capability projection

`tools/capability_report.ts` combines the portable operation registry and
source reachability checks with the pinned Mitase `report graph` JSON
projection. It reads the `mitase/graph-report/v2` contract and checks its
snapshot, status, and every configured profile's inventory completeness,
collection scopes, and Proof assessments. The active profile selects the
primary capability display; evidence from other profiles is shown separately
and is never combined with it. Run it from the repository root with:

```sh
deno run -A tools/capability_report.ts --markdown
deno run -A tools/capability_report.ts --scope v0.3-preflight --markdown
```

The default report describes the Knowledge journey and resolves the selected
Criterion statements, Proof owners, and target selectors from the graph. The
preflight scope locates Criterion, implementation-target, and Proof-owner
projections for the planned capability set across each configured profile.
Both reports show the graph snapshot, active profile, per-profile completeness
and scope statuses, and an explicit `not-run` execution status. A source path
or selector is a locator, not evidence that a check ran. E2E targets are an
optional boundary view; a resolved graph Proof owner can be a Rust Unit test
or another native test. Exact execution results belong to a separate report
for the relevant pull request or Actions run. A partial graph, incomplete
profile or scope, or unresolved required projection is printed with its missing
references and exits nonzero so release qualification fails closed.

Report states distinguish resolved declarations from unresolved graph input,
surface gaps, and missing evidence. `verified` means the projected surface and
graph-declared Proof owner are present; it does not mean a test passed or
require an E2E selector. These states are projections of the declarations and
observations the report reads, not a second specification.

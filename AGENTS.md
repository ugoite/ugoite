# Repository instructions

## Product intent

Ugoite keeps user-owned Knowledge in portable Space directories. Deployment and storage operators may manage where that Knowledge is hosted, but they do not become its authority. Preserve portability, append-only history, and the ability to use the CLI locally without a mandatory server. The current browser is server-backed; browser-local storage plus optional sync is planned, not shipped.

## Architecture

- `ugoite-domain`: pure domain types/validation.
- `ugoite-api-client`: transport-neutral remote operation protocol; no fetch/reqwest/runtime dependencies.
- `ugoite-storage`: storage abstraction and filesystem/object-store mechanics.
- `ugoite-core`: application behavior.
- `ugoite-server`, `ugoite-cli`, `ugoite-wasm`: thin adapters.
- `frontend`: SolidStart UI using the portable protocol.
- `docsite`: Astro docs.

Do not reintroduce a second application implementation in another language or duplicate REST semantics across adapters.

## Commands

```bash
mise run setup
mise run fmt
mise run lint
mise run check
mise run test
mise run e2e:smoke
```

Only root tasks in `mise.toml` are valid. Use Deno tasks for frontend/docsite/e2e work.

## Documentation contract

Treat `crates/ugoite-server` as the REST implementation and `/openapi.json` as the API source of truth. Mark future architecture explicitly.

Use `docs/architecture/release/release-scope.md` and
`docs/vision/current-and-target.md` for current and planned product claims;
stable claims must match the versioned release notes. Keep this file focused on
development guidance instead of maintaining a feature inventory.

## Specification contract

- Preserve published Knowledge, stable contracts, and recovery. Remove obsolete
  unreleased internal formats without adding migration or compatibility readers.
- Keep each semantic rule in its owning layer. Use Git history for superseded
  specifications and choose the smallest test layer and fixture that prove the
  current invariant.

- Preserve source meaning when migrating Requirements. Missing or ambiguous
  evidence becomes an unverified Criterion or an explicit evidence gap; it
  must not be represented by narrowing the Requirement. Policy levels are
  explicit Ugoite governance decisions, and a Policy claim is `enforces` only
  when a repository validator or required workflow mechanically checks it;
  architectural placement and documented responsibility use `evidences`.
- Mitase validates declared specification relationships and evidence. It does
  not execute Ugoite tests, own repository delivery, or become a second
  Knowledge authority.
- Author specifications meaning-first and sparsely. Keep one normative
  decision in one place; use existing IDs and source meaning where they remain
  useful. A single statement with exact `implements` and `verifies` references
  is sufficient when it expresses one guarantee. Add Criteria, Features,
  targets, contracts, facets, or proof scopes only for independent meaning or
  ownership. Do not copy implementation details, test setup, runner names, or
  derived relationships into the specification.
- Each current Criterion needs an exact implementation relationship and one
  effective proof owner. Keep additional proofs only when they observe an
  independent failure boundary; the same native test should run once even if
  it supports several obligations. Do not use labels or facet names to make
  duplicate proofs look independent. Preserve unresolved evidence explicitly
  until the actual source and assertions identify the right owner.
- Use the official Mitase sparse v3 authoring and graph projections. The
  repository's locked Mitase release validates specifications and ownership;
  native runners collect tests, and CI owns execution and results. Do not keep
  a second parser, proof evaluator, quality baseline, or hand-maintained test
  inventory in Ugoite. Keep collection, applicability, planned execution,
  observed execution, and pass/fail as distinct evidence.
- For cross-surface behavior, keep shared product meaning separate from
  surface-specific admission, transport, storage, rendering, or compatibility
  guarantees. Use existing contracts and exact source references. Do not
  create one binding or test per surface unless it covers a distinct failure
  boundary, and do not claim parity without evidence.
- Use `governed_by` for derivation rather than topic association. The pinned
  Mitase v0.3.4 assessment is the sole quality authority: configured
  deterministic errors such as Q004, missing or conflicting evidence, and
  unknown inputs must fail the check. Review heuristic Q001-Q003 findings and
  other advisories from the official diagnostics without adding a
  repository-owned baseline or fingerprint gate.

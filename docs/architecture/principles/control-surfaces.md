---
title: "Control surfaces"
sidebar:
  order: 4
---

Ugoite exposes one application model through several adapters.

| Surface    | Current implementation        | Boundary                                                                  |
| ---------- | ----------------------------- | ------------------------------------------------------------------------- |
| Core API   | `crates/ugoite-core`          | canonical use cases over Spaces                                           |
| Local CLI  | `ugoite` in core mode         | direct local workspace access                                             |
| Remote CLI | `ugoite` in backend/API mode  | portable operation protocol + native HTTP transport                       |
| REST       | `ugoite-server`               | authenticated/authorized HTTP adapter                                     |
| Browser    | SolidStart frontend           | portable operation protocol + JavaScript `fetch`; currently server-backed |
| WASM       | `ugoite-wasm`                 | JSON/C ABI over portable Rust crates; no persistence/transport            |
| MCP        | stateless `/mcp` facade with three filtered tools and lazy resources | stable semantic integration; breadth is cheap and depth is lazy |

Rules:

- Implement a use case once in core, then expose it through adapters.
- Keep path/method/body/decoding rules in `ugoite-api-client` when both CLI and
  browser use them.
- Keep credentials and runtime transport outside the portable crate.
- Do not infer feature completeness from a placeholder command or planned
  specification entry.

## Specification relationships

Ugoite's specification states independent product obligations and links them
to exact implementation or test artifacts. Implementation and runner
configuration remain the authority for code structure and execution; the
specification does not catalog the call graph or CI lanes.

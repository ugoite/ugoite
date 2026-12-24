---
title: "Portable API client"
sidebar:
  order: 3
---

`ugoite-api-client` is the shared remote-operation contract for native and
WebAssembly clients.

It defines:

- stable operation names;
- HTTP methods and encoded paths/queries;
- JSON or multipart body intent;
- standard versus development-proxy authentication intent;
- response and error decoding;
- a protocol version and operation manifest.

It does **not** perform network I/O and must remain independent of server
frameworks, async runtimes, browser APIs, storage, and `ugoite-core`.

Native CLI flow:

```text
CLI command -> http::execute -> prepare request -> reqwest transport -> decode response
```

Browser flow:

```text
route/API module -> ugoite-client -> WASM JSON protocol -> JavaScript fetch -> WASM decode
```

New portable REST operations should be added to the manifest, request
preparation, decoding tests, native adapter, browser adapter, OpenAPI/feature
registry, and end-to-end coverage as applicable. After changing
`SUPPORTED_OPERATIONS`, run `cargo run -p xtask --no-default-features -- operation-registry-generate`.
The browser client uses the generated TypeScript inventory, and `check:repo`
verifies that it is current.

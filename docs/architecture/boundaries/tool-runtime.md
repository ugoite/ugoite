---
title: "Tool runtime boundary"
sidebar:
  order: 5
---

This page defines how immutable Tool Packages are resolved and executed on a
client while their Knowledge access remains under Ugoite authorization.

## Knowledge and Package

A Tool is an ordinary Form-backed Entry. Its Form opts into Tool Package v1
with immutable `tool_package_profile: 1` at creation. Only that marker gives
the `ugoite.tool.package` semantic role Tool meaning; without it, the role
remains ordinary Form metadata. A marked Form has one required string field
with that role. Its value is the SHA-256 root digest of an OCI Image Manifest
in that Space. The exact Entry Revision captures the profile, Form definition,
and root digest that identify the Tool at that point in history.

The manifest points to a config blob and individual file blobs. Runtime files
live below `runtime/`; optional editable source files live below `source/` and
are never loaded for execution. A Space-scoped content-addressed store holds
the manifest, config, and files. Ugoite validates all digests, sizes, paths,
profile rules, and runtime dependencies before a revision can reference the
root. Package blobs are immutable.

Package bytes are fetched to the client after an authorized Tool Run is
opened. The browser and CLI do not request files by digest alone: each read is
bound to the exact Entry and Revision, and the server verifies that the
requested digest belongs to that revision's manifest. A digest identifies
content but does not grant access. Source reads follow the same Entry and
Revision authorization.

The runner is application code shipped with the client. Saved HTML is data;
Ugoite never serves it as a page, evaluates it on the server, or publishes it
as an Asset. Runtime execution uses only the verified package closure and does
not fetch or build dependencies.

## Run authorization

The host opens an exact Entry Revision through `tool.runs.open`. The caller's
current Knowledge authorization is the default. The user may select a narrower
access ceiling for a run, bounded by those current permissions. The server
intersects that ceiling with current ACLs on every API request. A historical
Revision is read-only by default. Package read permission and permissions
granted to Tool code are separate.

The HTML entrypoint declares exactly one supported Ugoite API version in its
`<head>`. The Worker can
request only fixed `tool.forms` and `tool.entries` operations and safe UI
events. It cannot select an API route, Space, actor, credential, or capability.
Create and update requests are proposed to the host, frozen with current Form
and Entry coordinates, and sent only after the user confirms. An uncertain
result is reconciled by Change ID; it is never blindly replayed.

For a local Core Space, the CLI host keeps the Tool Run context in memory and
calls Core directly. For a remote Space, it uses the selected CLI context and
credential. The browser does not require a second login. The short-lived local
host keeps remote capabilities in native code and gives the page only an
opaque local session handle.

## Browser isolation

The host loads `/_ugoite/tool-runner` in an iframe with
`sandbox="allow-scripts"`. The frame has no same-origin, form, download,
navigation, popup, or storage permission. Its trusted bootstrap is pinned by a
route-specific CSP hash. The runner policy sets `connect-src 'none'` and only
allows its fixed Worker bootstrap. The runner is excluded from service-worker
precache.

After loading, the host gives the runner a dedicated `MessagePort`. The runner
starts an isolated Worker from fixed bootstrap code and a resolved ordered
program of package runtime scripts. Tool code receives no iframe DOM, host
objects, credentials, or other channels. Network, storage, dynamic module
loading, nested workers, and external resource loading are unavailable. The
runner terminates a Worker that stops responding. Package assets are
materialized only from validated relative paths within the resolved closure.

The host parses entrypoint HTML with `parse5` and builds a small safe node tree.
It discards executable markup, resource URLs, styles, event attributes, and
unsupported controls. Tool-controlled strings are never passed to `innerHTML`
or used as external resource URLs. Multiple classic scripts execute in manifest
order in the Worker. The Runner joins them with explicit statement boundaries
and runs one strict anonymous function with `this` set to `undefined`. The
scripts share that function scope and do not receive `window` or a DOM. Package
admission and the browser apply the same static script closure, HTML namespace,
inert-subtree, path, and byte-limit rules.

The host validates message shapes and byte limits before dispatch. Knowledge
requests use fixed authenticated API operations and the run's access ceiling.
Write proposals go through the existing confirmation and Change publication
boundary. The frame and Worker are removed when the Tool closes, the session
changes, or execution fails.

## CLI host

`ugoite tool open ENTRY [--revision REVISION]` starts the same runner in a
short-lived CLI-owned host bound to `127.0.0.1` on an ephemeral port. A one-use
random token is carried in the URL fragment, removed by the page, and exchanged
for an HttpOnly same-site session cookie. The host accepts only its exact
loopback Host and Origin and a fixed API allowlist. It stops when the dialog
closes, the browser tab exits, Ctrl-C is pressed, or the host times out.

The local host returns the fixed application UI and runner only. It does not
serve arbitrary local files or an active Tool HTML page. Tool code stays inside
the sandboxed runner. For remote Spaces, native CLI code uses the already
selected CLI credential and keeps the remote capability out of browser
JavaScript.

## Limits and delivery

The initial Package Profile bounds manifest and config sizes, descriptor count,
file count, individual and total runtime/source sizes, entrypoint size, and
allowed paths and media types. Publication upload bodies are capped before
buffering at 16 MiB plus multipart overhead, with staging capped at 64 MiB per
Space and 128 MiB per server process. API messages and rendered UI retain
independent bounds. Worker memory is limited by the browser implementation; the
host monitors responsiveness and terminates stalled Workers.

The trusted runner source is `frontend/src/lib/tool-runtime/runner.html`.
Frontend and CLI bundles use the same generated runner bytes and CSP policy.
Tool source and run capabilities are never part of the runner response.

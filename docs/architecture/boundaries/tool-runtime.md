---
title: "Tool runtime boundary"
sidebar:
  order: 5
---

This page describes the client boundary for HTML Tools stored as Knowledge.

## Purpose

A Tool is a normal Knowledge Entry containing one HTML document and its inline
JavaScript. Ugoite opens that Entry inside its own interface. The Tool source is
never returned as a navigable HTML document, published as an asset, or evaluated
on the server. The fixed runtime shell is application code; a Tool is data read
through the signed-in user's existing Knowledge access.

Each launch uses the caller's current Knowledge permissions by default. The user
can choose a narrower set of Forms and Entry read, create, and update grants for
that run. An update grant must fit inside the read grant. The server intersects
that ceiling with the caller's current authorization on every request; a Tool
cannot inspect or change the ceiling. Historical Tool revisions use a
caller-read-only ceiling by default, and a restricted historical launch has no
create or update grants.

The source declares exactly one `<meta name="ugoite-api" content="1">`.
JavaScript uses the fixed `tool.forms` and `tool.entries` API and the `tool.ui`
render and event API. It cannot select a network route or provide an actor,
credential, Space context, or capability token.

## Browser boundary

The Ugoite host loads `/_ugoite/tool-runner` as a hidden iframe with
`sandbox="allow-scripts"`. The frame has no same-origin, form, download,
top-navigation, popup, or storage permission. Its one trusted bootstrap script
is pinned by a route-specific CSP hash. The runner document sets
`connect-src 'none'`, permits only a Blob Worker, and is excluded from the
service worker precache. The ordinary Ugoite page CSP remains unchanged.

The host transfers a dedicated `MessagePort` to the runner after the document
loads. The runner starts a Worker from fixed bootstrap code with the Tool's
inline JavaScript inserted as its function body. Tool JavaScript never receives
the iframe's DOM, the host's objects, the user's credentials, or the runtime's
other channels. Network, storage, module-loading, and nested Worker globals are
unavailable in the Worker; the runner also checks for a responsive heartbeat and
terminates a Worker that stops responding.

The Worker may request only:

- `tool.forms.list` and `tool.forms.get`
- `tool.entries.query` and `tool.entries.get`
- `tool.entries.create` and `tool.entries.patch`
- Safe UI render and input events

The host validates message shapes and byte limits before dispatch. Knowledge
requests go through the authenticated fixed API and its per-run scope. Create
and patch are routed through Ugoite's confirmation and publication boundary; the
Worker cannot publish a Change directly. Before dispatch, the host validates and
freezes one request, reads current Form and Entry coordinates, and shows human
Form labels with the proposed values. Existing update values are mapped from
the target revision's captured Form by stable Field ID, even if a field name
changed. Only an explicit host confirmation dispatches the write. An ambiguous
response is reconciled by inspecting its host-generated Change ID; the host
does not replay that mutation. A run with an unresolved outcome cannot submit
another write. Closing the Tool, changing the session, or receiving a runtime
error removes the frame and its Worker.

## Operator-local Core boundary

For the planned CLI integration with an operator-local Core Space, the native
host will keep the `ToolRunContext` in process memory instead of issuing a
remote run capability. The local operator is the caller. The same caller,
caller-read-only, and restricted scopes apply to each fixed operation. Core
narrows Form and Entry reads before query planning, and continuation cursors
bind to the exact launch scope. A local create or update uses the ordinary
publication path with the current Form coordinate and Entry base revision; the
resulting Change records the exact Tool Entry and source revision. A
historical Tool revision can read but cannot publish.

## Safe UI construction

The client parses source with `parse5`, extracts classic inline scripts, and
builds a small form-oriented node tree. It discards executable markup, resource
URLs, styles, event attributes, and unsupported controls. The host renderer
creates elements from that tree and writes user data as text or input values. No
Tool-controlled string is passed to `innerHTML` or used as a resource URL.

Source is bounded to 1 MB, the parsed document to 10,000 nodes and 32 levels, UI
text to 100 KB, API messages and results to 1 MB, and outstanding host calls
to 32. These limits bound parser and bridge work; the browser's Worker
implementation remains responsible for JavaScript memory allocation.

## Delivery

The trusted runner source lives in `frontend/src/lib/tool-runtime/runner.html`.
The frontend build copies the same bytes to `frontend/public/tool-runner.html`
for the static Rust server. The browser server route and Rust static route use
the same CSP file. Tests verify the copy and the inline script hash so a source
edit cannot silently leave the route policy out of date.

The runner route uses `no-store` and `X-Frame-Options: SAMEORIGIN`. A successful
GET or HEAD response receives the route-specific policy; other application
routes retain the standard application policy. Tool source and per-run
capabilities are never included in the runner response.

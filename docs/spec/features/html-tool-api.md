---
title: "HTML Tool API v1"
---

An HTML Tool is a normal Form-backed Entry. Its source is a `string` field with
`semantic_role: "ugoite.tool.html"`. Ugoite reads one exact Entry revision and
its historical Form definition through the ordinary authorized Knowledge read
path. The source is never returned as an HTML page or executable Asset.

The Entry owns the Tool, its title, Form identity, values, and immutable source
history. Ugoite opens the exact saved revision from an Entry surface or with
`ugoite tool open ENTRY [--revision REVISION]`. It does not download or open a
local file. The fixed Ugoite runner is application code; the saved HTML remains
revision data, and the client constructs its surface from the parser-approved
node tree. A historical revision may be opened for review, but it is not
restored as part of opening and cannot publish writes.

## Run context

The Ugoite host opens a run through `tool.runs.open`, supplying the selected
Space, source Entry and revision, and per-launch access ceiling. The server
checks that the caller can read that exact Tool revision and returns an opaque,
signed capability bound to the caller. Every other Tool operation carries that
capability. The server verifies it before applying current ACLs, so Tool code
cannot edit the launch ceiling or reuse a capability as another user. No actor,
credential, Space selection, or arbitrary API path is accepted from Tool code.
The API client exposes only the operations listed below to the Tool host.

For an operator-local Core Space, the CLI host keeps the same `ToolRunContext`
in process memory and calls Core directly. Core applies the selected access
ceiling to each operation, including query planning and signed continuation
cursors. Local create and update use the same stable Field IDs, exact Form and
Entry coordinates, host confirmation, and Tool Change provenance as the remote
operations; no browser login or central run capability is involved.

`ugoite tool open` serves its packaged UI only from a short-lived loopback
server on the client. A one-use URL-fragment token is exchanged for a local
HttpOnly session cookie, and the source revision is returned only after that
exchange. The browser uses the UI's fixed API paths against the loopback host;
the host calls Core directly or uses the CLI-selected Ugoite API connection.
Remote Tool capabilities remain in Rust and the page receives only a local run
handle. The loopback host rejects other paths and origins. The top-level page
can connect only to its own origin, while Tool JavaScript can make no network or
storage requests.

`Caller` is the default and uses the caller's current Knowledge authorization.
`CallerReadOnly` applies the same current authorization to reads while denying
Tool create and update actions. Ugoite uses this scope when a historical Tool
revision is opened. `Restricted` contains stable Form IDs and, for read/update,
optional Entry ID allow-lists. `None` denies an operation, `AllCurrent` allows
all currently existing Entries in that Form, and `Only` allows the listed IDs.
Update must be contained in the read grant because a Tool update requires the
caller to read the current Entry. Create is a separate Form-level boolean. The
storage query intersects this ceiling with current ACL scopes before query
planning and paging; each continuation is bound to the ceiling. The current ACL
is checked again on every request.

## Operations

All operations use JSON `POST` requests under `/spaces/{space_id}/tools/`. They
require an authenticated caller.

| Operation             | Route suffix    | Purpose                                                    |
| --------------------- | --------------- | ---------------------------------------------------------- |
| `tool.runs.open`      | `runs/open`     | Open a Tool revision and mint its immutable run capability |
| `tool.forms.list`     | `forms/list`    | List caller-readable Forms allowed by this run             |
| `tool.forms.get`      | `forms/get`     | Read a Form definition by stable Form ID                   |
| `tool.entries.query`  | `entries/query` | Run canonical EntryQuery within the run ceiling            |
| `tool.entries.get`    | `entries/get`   | Read the exact current Entry revision                      |
| `tool.entries.create` | `entries`       | Propose and publish a Form-backed Entry create             |
| `tool.entries.patch`  | `entries/patch` | Propose and publish a partial Entry update                 |

Entry create and patch inputs name fields by stable Field ID and include the
Form ID and Form version used to prepare the values. Patch also requires the
Entry's base Revision ID. The server maps Field IDs to the current Form
definition, applies shared Core validation, and rejects stale coordinates or
scope violations. The Tool cannot choose the authenticated actor or Change
source. The host creates a Change ID; the server records the authenticated actor
and the source Tool Entry/revision and returns the committed Entry, Revision,
and Change identities. The durable Change descriptor keeps the Tool source
reference as provenance; that reference is descriptive and never grants
Knowledge access.

Before dispatch, the Browser host validates the untrusted request, reads the
current Form and update target through the run capability, resolves Field IDs
to current Form labels, and shows the exact proposed field and tag changes. For
an update, existing values are matched from the target revision's captured Form
definition by stable Field ID, including when a field name has changed. It
freezes that request with one host-generated Change ID. The write is sent only
after the user confirms; cancellation sends no write. If the response is
ambiguous, the host inspects that Change ID and never replays the mutation.
While the outcome remains unknown, the run cannot submit another write.
Closing the Tool does not cancel a write that was already sent.

The write API does not expose delete, Form mutation, sharing, credentials,
arbitrary HTTP, or general REST passthrough.

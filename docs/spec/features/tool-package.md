---
title: "Tool Package API v1"
---

This specification defines how Ugoite stores, authorizes, edits, and opens a
Tool Package from an exact Knowledge Entry Revision.

## Purpose and identity

A Tool is a normal Form-backed Knowledge Entry. A Form opts into Tool Package
v1 when it is explicitly created with immutable `tool_package_profile: 1`.
Only this marked profile gives the semantic role
`ugoite.tool.package` Tool meaning; without the marker, the same role remains
ordinary Form metadata. A marked Form has exactly one required string field
with that role. Its value is a `sha256:` root digest for a Tool Package
manifest stored in the same Space. A Tool is recognized from the profile,
Form definition, and value captured by the exact Entry Revision being opened.
The field name, label, and order do not identify a Tool. The profile marker
cannot be changed after Form creation.

A Tool Package uses the OCI Image Manifest v1 JSON structure with artifact type
`application/vnd.ugoite.tool.package.v1`. Its config has media type
`application/vnd.ugoite.tool.config.v1+json`. Each layer describes one
uncompressed file blob and uses `org.opencontainers.image.title` for its
relative path. Config and manifest bytes are hashed exactly as stored. Ugoite
generation is deterministic: canonical path ordering and JSON encoding produce
the same root for the same input.

Runtime files are under `runtime/`. The config names a runtime-relative HTML
entrypoint. Optional source files are under `source/` and are not loaded during
execution. The v1 profile rejects external descriptor URLs, nested artifacts,
symlinks, ambiguous or colliding paths, unsupported media types, malformed
manifest JSON, and any missing, size-mismatched, or digest-mismatched blob.
Profile limits apply independently to manifest, config, file count, individual
files, and total runtime and source bytes.

All Package bytes are stored in a Space-scoped immutable CAS. Entry Revision is
the public root and history. A Package cannot be referenced by a Revision until
its full closure is present and valid. Restore, undo, API, and CLI writes all
converge on the same validation seam. Existing general Form, Entry, Asset,
Space, authorization, Change, and storage contracts remain in force.

## Read and execution

The source HTML is never returned as an executable document or Asset. The
client first reads the exact Entry Revision's Package through the revision
read operations below. These reads require ordinary Entry and Revision read
authorization and do not mint or grant a Tool API capability. The client
validates the full Package closure before it opens the Tool run. Only then does
`tool.runs.open` bind the exact Tool Revision, caller, and requested access
ceiling and return an opaque run capability:

| Operation | Route | Purpose |
| --- | --- | --- |
| `tool.packages.revision.manifest` | `POST /spaces/{space_id}/tools/packages/revision/manifest` | Read the exact manifest bytes authorized by Entry and Revision read access. |
| `tool.packages.revision.blob` | `POST /spaces/{space_id}/tools/packages/revision/blob` | Read one config or file blob only when the digest belongs to that exact Revision's manifest. |
| `tool.runs.open` | `POST /spaces/{space_id}/tools/runs/open` | Authorize the exact revision and mint its run capability. |

Manifest and blob responses are raw bytes with `application/octet-stream`,
`Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`. A digest is
not an access token. The client must not turn arbitrary digest reads into a
public path. The server and local Core host verify the exact revision and
manifest membership for each read, then verify the complete closure and
profile before execution.

The host loads only the verified `runtime/` closure. The fixed runner parses
the entrypoint, constructs the allowed form-oriented UI, and executes the
ordered classic script program inside the existing opaque-origin iframe and
Worker boundary. Package source is available only through an authorized
revision-bound read and is excluded from normal execution. Tool code has no
external network, dynamic import, storage, or resource loading access.

The runner concatenates classic scripts in document order using explicit
statement boundaries, then executes them as one strict anonymous function with
`this` set to `undefined`. Declarations share that function scope; Tool code has
no `window` or DOM reference. The package profile rejects scripts inside
template, `noscript`, SVG, and MathML subtrees. Exactly one supported API
declaration must appear in the HTML `<head>`. Its entrypoint declaration and
JavaScript limits are checked before Package bytes become reachable from an
Entry Revision.

## Run authorization and writes

`tool.runs.open` binds Space, caller, Tool Entry, exact Tool Revision, and the
requested access ceiling. By default, Knowledge API calls use the caller's
current permissions. A user may narrow the ceiling for that run but cannot
grant access beyond the current user. Historical Tool revisions default to
read-only. The server rechecks current ACLs on every operation.

The host supports only fixed `tool.forms` and `tool.entries` operations. It
never accepts an actor, credential, Space, arbitrary route, or capability from
Tool code. Create and update proposals are validated against current Form and
Entry coordinates, frozen with a host-generated Change ID, and shown for
explicit user confirmation. Cancellation sends no write. If a response is
ambiguous, the host inspects that Change ID and does not replay the mutation.
Delete, Form mutation, sharing, credentials, arbitrary HTTP, and general REST
passthrough are outside the Tool API.

The remote Browser host uses its signed-in user's existing session. The CLI
host uses the already selected CLI context and credential; no second browser
login is required. The CLI's one-use fragment token and loopback session keep
remote run capabilities on the native side.

## Publication

Package publication is an authenticated, staged protocol that converges on
one ordinary Entry Change. Prepare binds the actor, Space, Form ID and version,
target Entry (or new Entry ID), exact parent Revision, complete ordinary Entry
draft, exact manifest bytes, and any explicitly authorized reuse coordinates.
Prepare returns only missing blob declarations. It does not reveal whether an
unauthorized digest already exists.

Each upload is limited to a declared, non-reused digest and its declared size.
Each upload body is capped before buffering at 16 MiB plus multipart overhead.
Staged package bytes are capped at 64 MiB per Space and 128 MiB per server
process. The server verifies exact bytes and digest before immutable CAS storage. Finalize
takes only an opaque attempt ID, rechecks current authorization and all bound
coordinates, validates the complete Package closure, and commits the root plus
ordinary fields, tags, and extra attributes in one Entry revision and Change.
An incomplete or failed attempt creates no Entry Revision. Attempts expire and
are bounded.

Finalization uses the exact Change ID bound during Prepare. If its result is
uncertain, status reconciliation inspects that Change and its exact target
Revision; it never infers success from the latest Entry head and never blindly
replays a finalization. Updating a Tool requires an exact parent Revision. A
metadata-only update retains the existing root and transfers no Package blobs.
A failure proven to occur before the Entry Change returns a terminal rejected
attempt and releases its staged bytes. The client journals the attempt
coordinates before Finalize and blocks a new Prepare until it sees a committed
receipt or that terminal rejection.

## Frontend and CLI contracts

Tool editing is ordinary Entry Work. The Form's Package field has one renderer
for an editable file collection; a one-file HTML Tool is the smallest case of
that same collection. Existing Entry Save performs validation, any necessary
blob transfer, and one publication. Form values, tags, package files, and
parent revision are frozen together. A file-only or metadata-only change does
not create an intermediate Entry. Dirty state, conflicts, leave handling,
history, and receipt display follow ordinary Entry rules.

Preview runs a frozen Work snapshot through the same runner with no write
authority. Opening a saved Tool resolves the exact saved Revision. Historical
opening is read-only. Package digests are not displayed as ordinary Field
values.

The CLI exposes `ugoite tool publish INPUT`, `ugoite tool open ENTRY`,
`ugoite tool open --draft INPUT`, and `ugoite tool export ENTRY DEST`. Export
defaults to editable Work files; `ugoite tool export ENTRY DEST --oci-layout`
writes a standard OCI Image Layout with the exact selected manifest and blob
bytes. Both export modes require a new destination directory. Publish
accepts a file or directory and uses ordinary Form, field, target, and
parent-revision conventions. Draft Preview runs the local Work read-only with
an empty data context and no Tool API capability. Work export writes the exact
selected revision's `runtime/` and `source/` files without executing build
scripts. Opening a saved Tool uses the same runner and selected CLI
credentials.

The Space Tools route lists Entries scoped to Forms with the immutable Tool
Package profile. Before launch, it compares the current Entry head to the
revision returned by the query; a newer head requires an explicit list refresh.
It then reads and classifies the exact captured Form definition and Package
reference before mounting the existing host dialog. Each row also retains
ordinary Entry navigation. Form and search selection follow the URL, and the
selected list page, scroll position, and focus row return through browser
history. The route owns no Tool-specific durable collection or publication
operation.

## Space portability

Complete Space backups include all Package manifests and blobs reachable from
retained Entry revisions. Restore requires no external registry. Shallow
verification checks Entry role, root, and descriptor structure. Deep
verification traverses retained roots, reuses digest checks for shared blobs,
and reports missing, corrupt, size-mismatched, or profile-invalid content with
Space and exact Entry Revision context. Historical roots remain protected from
cleanup.

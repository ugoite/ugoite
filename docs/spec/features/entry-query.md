---
title: 'Canonical EntryQuery'
---

`EntryQuery` is the shared logical contract for Entry browsing, structured
filtering, text search, Form-scoped EntryBrowser reads, row-reference selection,
CLI listing, and MCP Entry reads. It is a domain query, not a SQL string and not
a storage engine plan.

An `EntryQuery` contains a scope, optional text, logical filters, and ordered
sort clauses. Property fields are valid only for a Form-scoped query. All Forms
queries use system fields, Form identity, and bounded Preview; property names
are never unioned across Forms. The storage compiler adds stable hidden
tie-breakers (`form_id` when needed and `entry_id`) after the requested sort.

Projection is separate from query identity. A page request carries an
`EntryProjection`, a bounded per-request limit, and an optional opaque cursor.
Count is a separate request and is never implicitly coupled to page retrieval.
The result contains stable machine identity and revision data plus only the
requested Form properties or Preview. Requested system timestamps remain in
their dedicated `created_at_micros` and `updated_at_micros` result fields; they
are never added to `properties`. System Form identity likewise remains in the
dedicated `form_id` field. This keeps user properties distinct from system
values even when their names overlap.

An EntryQuery matching set contains only scope, text, and filters. The
`entry.query.count` operation consumes that complete set against one current
Form publication and current authorization boundary; sort, cursor, page limit,
and visible table projection do not affect the result. It reuses the canonical
EntryQuery filter compiler.

The cursor is signed and contains the Space identity, immutable PublicationRef,
query fingerprint, current-authorization fingerprint, typed sort tuple, Form
identity when applicable, and Entry identity. It is a continuation coordinate,
not an authorization token: every continuation rechecks current authorization
before reading the fixed publication. A projection change does not alter the
query fingerprint; a scope, text, filter, or sort change starts a new chain.

Filter operators and field capabilities are derived by Rust from the Form
definition. Frontend and CLI adapters consume the capability descriptor and do
not maintain independent operator or type tables.

The server exposes this contract through `POST
/spaces/{space_id}/entries/query` and the independent count operation at `POST
/spaces/{space_id}/entries/query/count`. A page continuation keeps the
publication selected by the first request; it does not create a durable pin or
write query state into the Space.

Tool API v1 may include a per-run `tool_access` ceiling in a page request. Core
intersects its stable Form and Entry IDs with the current principal ACL before
planning, projection, or pagination. The ceiling is also part of the cursor's
authorization fingerprint, so a continuation cannot change its launch scope.
Ordinary EntryQuery callers omit this field and keep the contract above.

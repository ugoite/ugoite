---
title: "Current Product and Target State"
description: What is current, what is next, what is North Star, and what is not promised.
sidebar:
  order: 4
---

This page keeps four time horizons apart. Current documentation describes the
implementation represented by this documentation build and may include
unreleased changes. Planned pages carry a Planned badge. North Star describes
direction. Not-promised work is named so it cannot be mistaken for a roadmap
commitment. The [release-scope page](../architecture/release/release-scope.md)
defines the Current and Stable documentation boundary.

## Current

This documentation build describes the current implementation on the v0.1
authority boundary for operator-owned Spaces:

This is a product-level overview, not an exhaustive feature inventory. Use the
[current release scope](../architecture/release/release-scope.md) for the full
Current-versus-Stable boundary and the versioned release notes for published
capabilities.

The implementation includes local Rust CLI operations, a Rust server with a
server-backed browser, and the small authenticated MCP facade. The user-owned
Space remains the Knowledge authority and revisions remain append-only.

The current source also includes Tool Package v1: a Form-backed Entry can
publish an immutable Package and run it through the Browser or CLI host. This
limited runtime uses ordinary Entry revisions and caller authorization; it is
not a general View or application builder. The published v0.2.1 release does not
include this feature.

## Next

The cross-surface acceptance gate follow-up remains tracked in
[#2563](https://github.com/ugoite/ugoite/issues/2563).

The v0.3 direction is **Authority → Experience → Work**: map what existing
Space-owned Knowledge can do and where each behavior is specified, implemented,
and verified before designing owned Experiences. It does not move general
Application Definitions, renderers, or builder behavior into Current.

## North Star

Beyond Tool Package v1, humans and agents may compose portable, inspectable
Views and task-specific applications from the same Space-owned Knowledge.
General View/Application definitions and builders remain North Star. Durable
definitions, when introduced, remain Space content; rendered and execution state
remains runtime state.

The target does not require unrestricted code execution, arbitrary package
installation, an app-specific backend or database, hidden durable application
state, or an application-specific authorization authority.

## Not promised

Browser-local persistence and optional synchronization, View and Application
definitions, general Knowledge-to-tools renderers, a general-purpose low-code
application builder, and an unrestricted arbitrary-code runtime are not shipped.
Here, low-code means general-purpose application building. No general
application builder or unrestricted code runtime is claimed as current.

See [The Ugoite Vision](index.md) for the product promise.

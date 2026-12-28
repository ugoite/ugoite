---
title: Ugoite
description: A private, portable Knowledge Space for humans and AI, built around operator-owned Spaces.
hero:
  tagline: Knowledge persists. Work may disappear. Knowledge can become tools.
  actions:
    - text: Get started
      link: docs/get-started/
      icon: right-arrow
    - text: Explore the vision
      link: docs/vision/
      variant: minimal
    - text: View on GitHub
      link: https://github.com/ugoite/ugoite
      icon: external
      variant: minimal
sidebar:
  order: 1
---

Ugoite is a private, portable Knowledge Space for humans and AI. Knowledge lives
in an operator-owned Space, where it remains recoverable and independent of any
server, browser session, model provider, or generated experience.

The v0.2.x product line keeps Space compatibility at `0.1`; product, Space, and
interface versions are independent by design.

The product promise has three parts: durable Knowledge belongs to the operator;
human and agent Work can use that Knowledge without owning it; and the same
Knowledge can become purpose-built tools without being copied into a second
system of record. The current implementation includes a limited Tool Package v1
for Form-backed Entries. General View and application building remains a future
direction; published v0.2.1 does not include Tool Package v1.

## What you can own

Authoritative Entries, Forms, Assets, Tool Package manifests and blobs, saved
SQL, Changes, and portable history live in a Space. Search indexes and other
acceleration structures are derived data that can be rebuilt. Node accounts and
sessions are separate node-local control state, not a replacement for Space
ownership.

## What humans and AI can do

The local CLI, REST, browser, MCP, and Konase use shared Ugoite semantics. The
current Konase implementation provides a client-side Work/Job control plane;
temporary context, model interaction, and execution progress can disappear. The
Browser and CLI hosts also run Tool Package v1 from Form-backed Entries, using
the caller's Knowledge authorization and explicit write confirmation. Meaningful
results become durable only through the normal Space mutation and
Change/Run/Undo rules.

## Where Ugoite is going

:::note[Current implementation and target] The current source includes Tool
Package v1: a Form-backed Entry can hold a Package that runs in the Browser or
CLI host. This bounded runtime is not a general View or application builder.
Browser-local persistence, optional synchronization, durable View/Application
definitions, and general-purpose renderers remain future work. Published v0.2.1
does not include Tool Package v1. :::

## Choose a path

Task pages cover every surface together: the same task page shows the Browser
and CLI steps for one outcome. No separate Browser, CLI, or REST trees are
maintained.

- [Get started](get-started/index.md): understand the model and complete a first
  durable workflow.
- [Knowledge tasks](use/index.md): create, edit, search, and recover Knowledge.
- [Operations](operate/index.md): install, configure, secure, and recover a
  deployment.
- [Reference](reference/index.md): find exact CLI, REST, MCP, configuration, and
  compatibility authorities.
- [Development](develop/index.md): build and extend the repository.
- [Architecture & Specification](spec/index.md): inspect architecture, vision,
  requirements, policies, and evidence.

## Current product boundary

:::caution[Browser caveat today] The browser application is server-backed and
requires the Rust server. Browser-local persistence and optional synchronization
remain planned work. :::

- CLI core mode directly opens a local workspace and is the minimal local-first
  path.
- The server exposes REST, the small authenticated MCP semantic facade, and
  static browser hosting.
- v0.1 supports mandatory browser authentication with Passkey/WebAuthn, opaque
  sessions, owner-approved Space access recovery, Remote CLI device/DPoP
  credentials, recovery-code + recovery-TOTP Account Self-Recovery, Space
  membership/ACL enforcement, authenticated MCP access, authorized audit reads,
  and invitation-gated OIDC authentication/account linking.
- Administrator recovery, agent/service-account flows, generic OAuth client
  compatibility, and audit CRUD remain outside the supported v0.1 release
  contract. TOTP is recovery-only.

## Source-of-truth rules

1. Product and engineering prose lives under `docs/` and is rendered directly by
   Starlight. Docs explain; they do not duplicate protocol semantics.
2. CLI behavior is authoritative in the current binary:
   `ugoite <command>
   --help` (Clap). REST behavior is authoritative in
   `crates/ugoite-server` and the server-generated `/openapi.json`.
3. Requirements and evidence are authoritative in Mitase-declared relationships
   under `docs/spec` and `docs/mitase`. No second protocol registry is
   maintained in prose.
4. `README.md` is an entry point, not a second manual.

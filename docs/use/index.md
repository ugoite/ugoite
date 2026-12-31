---
title: "Knowledge tasks"
description: Everyday Knowledge tasks that work the same across Browser, CLI, and REST.
sidebar:
  label: "Overview"
  order: 1
---

Knowledge tasks describes what to do with Knowledge once a Space exists. The
same operation is explained once, with Browser and CLI variations on the same
page. No separate Browser, CLI, or REST hierarchy is maintained here.

## Task pages

- [Spaces](spaces.mdx): create and open the Space.
- [Create a Form](forms.mdx): create and understand the Form.
- [Create and Edit Entries](entries.mdx): create and edit Entries.
- [Build and Use a Tool Package](tools.mdx): author, preview, run, and export a
  Form-backed Tool Package.
- [Add an Asset](assets.mdx): attach an Asset.
- [Search and Query](search.mdx): search and structured filtering.
- [Saved SQL and expert query](sql.mdx): saved SQL and expert query.
- [View History](history.mdx): view Entry and Space history.
- [Restore and Undo](restore.mdx): restore, revert, and undo.
- [Revisions and Recovery](revisions.mdx): history, conflicts, and restore
  overview linking the two focused pages above.
- [Konase](konase.mdx): ask about explicitly selected Form and Entry resources.
- [Work](work.mdx): run one-shot model-assisted tasks with `ugoite work`.
- Auth, device, and step-up:
  [Identity and Access](../operate/identity-access.md).
- Storage config and test: [Configure](../operate/configure.md) and
  [Storage and Recovery](../operate/storage-recovery.md).
- Backup and recovery: [Storage and Recovery](../operate/storage-recovery.md).
- Troubleshooting: [Troubleshooting](../operate/troubleshooting.md), including
  [invalid saved CLI config recovery](../operate/troubleshooting.md#invalid-saved-cli-config).

Start with the [Quickstart](../get-started/quickstart.mdx) for one end-to-end
golden-journey pass (Space, Form, Entry, Search, History, Restore), then use
these pages as focused references.

## What became durable?

Every task page answers what became durable in the Space. Search indexes, SQL
sessions, and runtime state are derived and replaceable; Forms, Entries, Assets,
Tool Package manifests and blobs, saved SQL, Changes, and portable history are
authoritative Space content.

---
title: "Tool Package Profile v1"
sidebar:
  order: 4
---

Tool Package Profile v1 defines an immutable OCI-compatible file collection for
client-side Tool execution. It is a data format and storage contract; it is not
a container image, a registry, or a source of authorization. Knowing a digest
does not grant access to its bytes.

## Package shape

The package root is `sha256:<lowercase-hex>` over the exact UTF-8 bytes of one
OCI Image Manifest. The manifest references one config blob and one layer for
each file. Each file is a raw, uncompressed blob. A directory archive is not a
layer. Duplicate file content may share one blob while retaining separate path
descriptors.

The Profile v1 artifact type is
`application/vnd.ugoite.tool.package.v1`; its config media type is
`application/vnd.ugoite.tool.config.v1+json`. The manifest uses
`application/vnd.oci.image.manifest.v1+json`. Descriptors use SHA-256 and the
raw byte size. A file descriptor has exactly one annotation,
`org.opencontainers.image.title`, containing its package path. Descriptor URLs,
embedded data, platform metadata, extra annotations, manifest subjects, and
other unrecognized fields are rejected.

The config has this shape:

```json
{"format_version":1,"runtime_root":"runtime/","entrypoint":"index.html"}
```

`source_root` is present as `"source/"` only when source files exist. The
entrypoint is relative to `runtime/`; it defaults to `index.html`. Source files
are never runtime inputs.

Files must live below `runtime/` or `source/`. Paths are ASCII, relative, and
use `/` separators with letters, digits, `.`, `_`, and `-`. Empty, `.` and `..`
segments, trailing dots, reserved Windows device names, URL or encoded path
characters, case-insensitive file or directory spelling collisions, and
file/directory prefix collisions are invalid. This conservative path set keeps
packages portable across the supported local and object-store backends.

Media types are derived by the Profile: runtime `.html` files use `text/html`,
runtime `.js` files use `application/javascript`, and other files use
`application/octet-stream`. A media type does not grant execution. The runtime
applies its own markup and script profile before use.

## Limits

| Item | Limit |
| --- | ---: |
| Manifest | 64 KiB |
| Config | 16 KiB |
| Files per package | 256 |
| Entrypoint HTML | 1,000,000 bytes |
| One runtime JavaScript file | 4 MiB |
| Runtime JavaScript total | 8 MiB |
| Runtime files total | 16 MiB |
| Source files total | 16 MiB |
| All package files total | 32 MiB |

JSON objects cannot contain duplicate keys. The profile rejects unsupported
OCI versions, non-SHA-256 digests, missing or extra blobs, descriptor size or
digest mismatches, and a config whose roots do not match its file set. Imports
retain the exact validated manifest bytes so its root remains stable.

## Space storage

The physical CAS is under the containing Space prefix:

```text
<space-prefix>/tool-packages/blobs/sha256/<digest-hex>
```

The manifest, config, and file blobs share this rule. A Space never reuses a
blob from another Space. Storage creates blobs conditionally and verifies a
readback against the declared digest, size, and bytes. Reads reject an object
whose stored size is above the requested bound before allocating its content.
Unix local filesystems sync the directory chain on both successful creation
and a confirmed existing-object result. Existing objects are reused only after
the same verification; corrupt objects are errors and are never overwritten.
Reads stat the object and request only the configured bound plus one byte, so a
concurrent growth is rejected without an unbounded read. Backing services
without conditional object creation cannot publish through this CAS.

This contract leaves Entry authorization, Tool roles, package publication
attempts, and runtime loading to their owning Core and adapter contracts.

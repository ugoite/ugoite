import { describe, expect, it } from "vitest";
import {
  inspectToolPackageImport,
  readToolPackageZip,
  resolveToolPackageImport,
} from "./tool-package-import";
import { buildToolPackageWork } from "./tool-package";

const file = (path: string, text: string) => ({
  path,
  bytes: new TextEncoder().encode(text),
});

const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const storedZip = (entries: Array<{ path: string; text: string }>) => {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  const u16 = (view: DataView, at: number, value: number) =>
    view.setUint16(at, value, true);
  const u32 = (view: DataView, at: number, value: number) =>
    view.setUint32(at, value, true);
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const bytes = encoder.encode(entry.text);
    const crc = crc32(bytes);
    const local = new Uint8Array(30 + name.length + bytes.length);
    const localView = new DataView(local.buffer);
    u32(localView, 0, 0x04034b50);
    u16(localView, 4, 20);
    u16(localView, 6, 0x800);
    u16(localView, 8, 0);
    u32(localView, 14, crc);
    u32(localView, 18, bytes.length);
    u32(localView, 22, bytes.length);
    u16(localView, 26, name.length);
    local.set(name, 30);
    local.set(bytes, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    u32(centralView, 0, 0x02014b50);
    u16(centralView, 4, 20);
    u16(centralView, 6, 20);
    u16(centralView, 8, 0x800);
    u16(centralView, 10, 0);
    u32(centralView, 16, crc);
    u32(centralView, 20, bytes.length);
    u32(centralView, 24, bytes.length);
    u16(centralView, 28, name.length);
    u32(centralView, 42, offset);
    central.set(name, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce(
    (sum, central) => sum + central.length,
    0,
  );
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  u32(eocdView, 0, 0x06054b50);
  u16(eocdView, 8, entries.length);
  u16(eocdView, 10, entries.length);
  u32(eocdView, 12, centralSize);
  u32(eocdView, 16, offset);
  const result = new Uint8Array(offset + centralSize + eocd.length);
  let cursor = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    result.set(part, cursor);
    cursor += part.length;
  }
  return result;
};

describe("Tool Package Work imports", () => {
  it("rejects traversal paths before they enter Package Work", async () => {
    await expect(resolveToolPackageImport([
      file("project/runtime/../secret.js", "unsafe"),
    ])).rejects.toThrow(/invalid path/);
    await expect(resolveToolPackageImport([
      file("/runtime/index.html", "unsafe"),
    ])).rejects.toThrow(/absolute path/);
  });

  it("rejects duplicate normalized and case-folded paths", async () => {
    await expect(resolveToolPackageImport([
      file("bundle/runtime/index.html", "one"),
      file("bundle/runtime/index.html", "two"),
    ])).rejects.toThrow(/duplicate paths/);
    await expect(resolveToolPackageImport([
      file("runtime/index.html", "one"),
      file("runtime/INDEX.html", "two"),
    ])).rejects.toThrow(/duplicate paths/);
  });

  it("rejects duplicate paths after root files map under runtime", async () => {
    await expect(resolveToolPackageImport([
      file("index.html", "root"),
      file("runtime/index.html", "runtime"),
    ])).rejects.toThrow(/duplicate paths/);
    await expect(resolveToolPackageImport([
      file("index.html", "root"),
      file("runtime/INDEX.html", "runtime"),
    ])).rejects.toThrow(/duplicate paths/);
  });

  it("strips one folder wrapper and selects the canonical runtime entrypoint", async () => {
    const imported = await resolveToolPackageImport([
      file("project/runtime/index.html", "<main />"),
      file("project/runtime/app.js", ""),
      file("project/source/app.ts", ""),
    ]);
    expect(imported.entrypoint).toBe("runtime/index.html");
    expect([...imported.files.keys()].sort()).toEqual([
      "runtime/app.js",
      "runtime/index.html",
      "source/app.ts",
    ]);
  });

  it("resolves the only runtime HTML file when index.html is absent", async () => {
    const imported = await resolveToolPackageImport([
      file("runtime/start.html", "<main />"),
      file("runtime/app.js", ""),
    ]);
    expect(imported.entrypoint).toBe("runtime/start.html");
  });

  it("exposes ambiguous HTML entrypoints for an explicit validated choice", async () => {
    const entries = [
      file("runtime/one.html", "<main>one</main>"),
      file("runtime/two.html", "<main>two</main>"),
    ];
    const inspected = await inspectToolPackageImport(entries);

    expect(inspected.entrypoint).toBeUndefined();
    expect(inspected.entrypointCandidates).toEqual([
      "runtime/one.html",
      "runtime/two.html",
    ]);
    await expect(resolveToolPackageImport(entries)).rejects.toThrow(
      /multiple HTML entrypoints/,
    );
    const resolved = await resolveToolPackageImport(
      entries,
      "runtime/two.html",
    );
    expect(resolved.entrypoint).toBe("runtime/two.html");
    await expect(resolveToolPackageImport(entries, "runtime/missing.html"))
      .rejects.toThrow(/entrypoint is invalid/);
  });

  it("restores a CLI custom entrypoint without importing its sidecar", async () => {
    const imported = await resolveToolPackageImport([
      file(
        "tool-package.json",
        JSON.stringify({
          format_version: 1,
          runtime_root: "runtime/",
          entrypoint: "start.html",
        }),
      ),
      file("runtime/index.html", "default"),
      file("runtime/start.html", "selected"),
      file("runtime/app.js", "app"),
    ]);

    expect(imported.entrypoint).toBe("runtime/start.html");
    expect([...imported.files.keys()].sort()).toEqual([
      "runtime/app.js",
      "runtime/index.html",
      "runtime/start.html",
    ]);
  });

  it("strips a shared folder wrapper around a configured CLI export", async () => {
    const imported = await resolveToolPackageImport([
      file(
        "export/tool-package.json",
        JSON.stringify({
          format_version: 1,
          runtime_root: "runtime/",
          entrypoint: "start.html",
          source_root: "source/",
        }),
      ),
      file("export/runtime/start.html", "selected"),
      file("export/source/app.ts", "source"),
    ]);

    expect(imported.entrypoint).toBe("runtime/start.html");
    expect([...imported.files.keys()].sort()).toEqual([
      "runtime/start.html",
      "source/app.ts",
    ]);
  });

  it("imports a ZIP archive into the same runtime/source Work map", async () => {
    const archive = storedZip([
      { path: "bundle/runtime/index.html", text: "<main />" },
      { path: "bundle/source/app.ts", text: "source" },
    ]);
    const imported = await resolveToolPackageImport(
      await readToolPackageZip(archive),
    );
    expect(imported.entrypoint).toBe("runtime/index.html");
    expect([...imported.files.keys()].sort()).toEqual([
      "runtime/index.html",
      "source/app.ts",
    ]);
  });

  it("imports an OCI Layout by resolving and verifying its Package closure", async () => {
    const work = await buildToolPackageWork(
      new Map([
        [
          "runtime/index.html",
          new TextEncoder().encode(
            '<meta name="ugoite-api" content="1"><main />',
          ),
        ],
        ["source/app.ts", new TextEncoder().encode("source")],
      ]),
      "index.html",
    );
    const hex = (digest: string) => digest.slice("sha256:".length);
    const entries = [
      file("oci-layout", '{"imageLayoutVersion":"1.0.0"}'),
      file(
        "index.json",
        JSON.stringify({
          schemaVersion: 2,
          manifests: [{
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: work.rootDigest,
            size: work.manifestBytes.byteLength,
          }],
        }),
      ),
      {
        path: `blobs/sha256/${hex(work.rootDigest)}`,
        bytes: work.manifestBytes,
      },
      ...[...work.blobs].map(([digest, bytes]) => ({
        path: `blobs/sha256/${hex(digest)}`,
        bytes,
      })),
    ];
    const imported = await resolveToolPackageImport(entries);
    expect(imported.entrypoint).toBe("runtime/index.html");
    expect([...imported.files.keys()].sort()).toEqual([
      "runtime/index.html",
      "source/app.ts",
    ]);
  });

  it("rejects ambiguous entrypoints and malformed ZIP or OCI imports", async () => {
    await expect(resolveToolPackageImport([
      file("runtime/one.html", ""),
      file("runtime/two.html", ""),
    ])).rejects.toThrow(/multiple HTML entrypoints/);
    await expect(readToolPackageZip(new Uint8Array([1, 2, 3])))
      .rejects.toThrow(/ZIP archive is malformed/);
    await expect(readToolPackageZip(storedZip([
      { path: "../outside.js", text: "unsafe" },
    ]))).rejects.toThrow(/invalid path/);
    await expect(readToolPackageZip(storedZip([
      { path: "runtime/index.html", text: "one" },
      { path: "runtime/index.html", text: "two" },
    ]))).rejects.toThrow(/duplicate paths/);
    await expect(resolveToolPackageImport([
      file("oci-layout", '{"imageLayoutVersion":"1.0.0"}'),
    ])).rejects.toThrow(/OCI Layout files are missing/);
    await expect(resolveToolPackageImport([
      file("tool-package.json", "{"),
      file("runtime/index.html", ""),
    ])).rejects.toThrow(/config is malformed/);
    await expect(resolveToolPackageImport([
      file(
        "tool-package.json",
        JSON.stringify({
          format_version: 1,
          runtime_root: "runtime/",
          entrypoint: "missing.html",
        }),
      ),
      file("runtime/index.html", ""),
    ])).rejects.toThrow(/entrypoint is missing/);
  });
});

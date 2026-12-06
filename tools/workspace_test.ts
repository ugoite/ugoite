import { assertEquals } from "@std/assert/equals";

Deno.test("REQ-OPS-019: supported developer entrypoints use the root Mise surface", async () => {
  const rootMise = await Deno.readTextFile("mise.toml");
  for (
    const task of ["setup", "fmt", "fmt:check", "lint", "check", "test", "ci"]
  ) {
    assertEquals(
      rootMise.includes(`[tasks.${task}]`) ||
        rootMise.includes(`[tasks."${task}"]`),
      true,
      `root mise task ${task} must exist`,
    );
  }

  const output = await new Deno.Command("git", {
    args: ["ls-files", "*mise.toml"],
    stdout: "piped",
  }).output();
  const trackedMiseFiles = new TextDecoder().decode(output.stdout).trim()
    .split("\n").filter((path) => path && !path.startsWith("tools/fixtures/"));
  assertEquals(trackedMiseFiles, ["mise.toml"]);
});

Deno.test("REQ-OPS-023: public installer remains separate from repository development tooling", async () => {
  const packageManifest = JSON.parse(
    await Deno.readTextFile("packages/ugoite/package.json"),
  ) as {
    name?: string;
    private?: boolean;
    publishConfig?: { registry?: string };
    bin?: Record<string, string>;
  };
  assertEquals(packageManifest.name, "@ugoite/ugoite");
  assertEquals(packageManifest.private, false);
  assertEquals(
    packageManifest.publishConfig?.registry,
    "https://npm.pkg.github.com",
  );
  assertEquals(packageManifest.bin?.["ugoite-install"], "./bin/ugoite-install");

  const readme = await Deno.readTextFile("packages/ugoite/README.md");
  assertEquals(
    readme.includes("npx --package @ugoite/ugoite@<version> ugoite-install"),
    true,
  );
  assertEquals(
    readme.includes(
      "Do not use this package as a replacement for `mise`, Rust, or Deno",
    ),
    true,
  );

  const rootMise = await Deno.readTextFile("mise.toml");
  for (
    const task of [
      "package:npm",
      "verify:npm",
      "release:candidate",
      "release:promote",
    ]
  ) {
    assertEquals(
      rootMise.includes(`[tasks.\"${task}\"]`),
      true,
      `root release task ${task} must exist`,
    );
  }
});

Deno.test("toolchain authorities stay consistent across manifests", async () => {
  const rootMise = await Deno.readTextFile("mise.toml");
  const dockerfile = await Deno.readTextFile("Dockerfile");

  // Deno runtime authority is mise.toml; the Docker image tag must name the
  // same version instead of carrying a second hardcode.
  const denoVersion = rootMise.match(/^\s*deno\s*=\s*"([^"]+)"/m)?.[1];
  assertEquals(typeof denoVersion, "string");
  assertEquals(
    dockerfile.includes(`denoland/deno:${denoVersion}`),
    true,
    "Docker Deno image must match the mise Deno authority",
  );

  // Rust compiler authority is rust-toolchain.toml; mise must follow it via
  // idiomatic version files instead of a duplicated `tools.rust` pin, and
  // the Docker bootstrap must read the channel from the file.
  assertEquals(/^\s*rust\s*=/m.test(rootMise), false);
  assertEquals(
    rootMise.includes('idiomatic_version_file_enable_tools = ["rust"]'),
    true,
  );
  const toolchain = await Deno.readTextFile("rust-toolchain.toml");
  const channel = toolchain.match(/^channel\s*=\s*"([^"]+)"/m)?.[1];
  assertEquals(typeof channel, "string");
  assertEquals(dockerfile.includes("rust-toolchain.toml"), true);
  const rustBuildStage =
    dockerfile.split(/^FROM /m).find((stage) =>
      /^rust:\S+\s+AS rust-build/m.test(stage)
    ) ?? "";
  const rustToolchainCopyIndex = rustBuildStage.indexOf(
    "COPY rust-toolchain.toml ./",
  );
  const rustBuildCommandIndex = rustBuildStage.indexOf("RUN cargo build");
  assertEquals(
    rustToolchainCopyIndex >= 0 &&
      rustBuildCommandIndex > rustToolchainCopyIndex,
    true,
    "Docker rust-build stage must use rust-toolchain.toml before compiling",
  );
  assertEquals(
    /--default-toolchain \d+\.\d+/.test(dockerfile),
    false,
    "Docker rustup bootstrap must not hardcode a second toolchain version",
  );

  // Dependency installs must stay frozen against the committed lockfiles.
  assertEquals(rootMise.includes("deno install --frozen"), true);
  assertEquals(dockerfile.includes("deno install --frozen"), true);

  // CI and release lanes share one Node major; the installer package keeps
  // `engines.node >= 20` as the distribution support floor, not the CI host.
  for (
    const workflow of [
      ".github/workflows/ci.yml",
      ".github/workflows/release-candidate.yml",
      ".github/workflows/release-publish.yml",
    ]
  ) {
    const contents = await Deno.readTextFile(workflow);
    assertEquals(contents.includes("node-version: 24"), true, workflow);
    assertEquals(contents.includes("node-version: 20"), false, workflow);
  }
  const installer = JSON.parse(
    await Deno.readTextFile("packages/ugoite/package.json"),
  ) as { engines?: { node?: string } };
  assertEquals(installer.engines?.node, ">=20");

  assertEquals(rootMise.includes("python ="), false);
  assertEquals(rootMise.includes("bun ="), false);
  assertEquals(rootMise.includes("node ="), false);
  assertEquals(rootMise.includes("uv ="), false);

  const expectedFiles = [
    "deno.lock",
    "frontend/deno.json",
    "docsite/deno.json",
    "e2e/deno.json",
    "tools/deno.json",
  ];
  for (const file of expectedFiles) {
    assertEquals((await Deno.stat(file)).isFile, true, `${file} must exist`);
  }
});

Deno.test("Phase 1 removes legacy root and subdirectory tool entrypoints", async () => {
  const removedFiles = [
    "package.json",
    "package-lock.json",
    ".pre-commit-config.yaml",
    "backend/mise.toml",
    "frontend/mise.toml",
    "docsite/mise.toml",
    "e2e/mise.toml",
    "ugoite-core/mise.toml",
    "ugoite-cli/mise.toml",
    "ugoite-minimum/mise.toml",
    "frontend/biome.json",
    "docsite/biome.json",
  ];

  for (const file of removedFiles) {
    try {
      await Deno.stat(file);
      throw new Error(`${file} must be removed`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }
  }
});

Deno.test("Phase 4 removes Python from tracked source and contributor tooling", async () => {
  const command = new Deno.Command("git", {
    args: ["ls-files", "*.py", "**/uv.lock"],
    stdout: "piped",
  });
  const output = await command.output();
  assertEquals(new TextDecoder().decode(output.stdout).trim(), "");

  for (
    const path of [
      "mise.toml",
      ".devcontainer/devcontainer.json",
      ".github/workflows/ci.yml",
      ".github/workflows/codeql.yml",
      ".github/workflows/e2e-artifact-consumer.yml",
    ]
  ) {
    const contents = await Deno.readTextFile(path);
    assertEquals(
      /\b(?:python|python3|uv|pytest)\b/i.test(contents),
      false,
      path,
    );
  }
});

Deno.test("devcontainer provides an isolated Docker engine for local E2E", async () => {
  const config = JSON.parse(
    await Deno.readTextFile(".devcontainer/devcontainer.json"),
  ) as {
    features?: Record<string, Record<string, unknown>>;
    privileged?: boolean;
  };
  const dockerFeature = config.features
    ?.["ghcr.io/devcontainers/features/docker-in-docker:4"];

  assertEquals(dockerFeature !== undefined, true);
  assertEquals(dockerFeature?.moby, true);
  assertEquals(dockerFeature?.dockerDashComposeVersion, "v2");
  assertEquals(dockerFeature?.installDockerBuildx, true);
  assertEquals(config.privileged, true);

  const developmentGuide = await Deno.readTextFile(
    "docs/develop/development-setup.md",
  );
  assertEquals(developmentGuide.includes("docker info"), true);
  assertEquals(developmentGuide.includes("mise run e2e:smoke"), true);
});

Deno.test("devcontainer trusts the root mise config before using mise", async () => {
  const config = JSON.parse(
    await Deno.readTextFile(".devcontainer/devcontainer.json"),
  ) as { onCreateCommand?: string };
  const command = config.onCreateCommand ?? "";

  assertEquals(
    command.startsWith("mise trust --yes /workspace/mise.toml &&"),
    true,
  );
  assertEquals(command.includes("mise trust -- --non-interactive"), false);
});

Deno.test("devcontainer SSH access remains optional and host-only", async () => {
  const config = JSON.parse(
    await Deno.readTextFile(".devcontainer/devcontainer.json"),
  ) as {
    features?: Record<string, Record<string, unknown>>;
    appPort?: unknown;
    forwardPorts?: unknown;
    mounts?: unknown;
    postCreateCommand?: string;
  };
  const sshFeature = config.features?.["ghcr.io/devcontainers/features/sshd:1"];
  assertEquals(sshFeature?.gatewayPorts, "no");
  assertEquals(config.appPort, undefined);
  assertEquals(config.forwardPorts, undefined);
  assertEquals(config.mounts, undefined);
  assertEquals(config.postCreateCommand?.includes("netcat-openbsd"), true);

  const policy = await Deno.readTextFile(".devcontainer/ssh/10-ugoite.conf");
  for (
    const setting of [
      "Port 2222",
      "ListenAddress 127.0.0.1",
      "AuthenticationMethods publickey",
      "PasswordAuthentication no",
      "PermitRootLogin no",
      "AllowUsers vscode",
      "AuthorizedKeysFile .ssh/ugoite_authorized_keys",
      "AllowAgentForwarding no",
      "AllowTcpForwarding local",
      "GatewayPorts no",
    ]
  ) {
    assertEquals(policy.includes(setting), true, setting);
  }

  const script = await Deno.readTextFile("scripts/devcontainer-ssh");
  assertEquals(
    script.startsWith("#!/usr/bin/env bash\nset -euo pipefail\n"),
    true,
  );
  assertEquals(script.includes("SSH_AUTH_SOCK"), false);
  assertEquals(script.includes("ssh-keyscan"), false);
  assertEquals(script.includes("/home/vscode/.ssh/authorized_keys"), false);

  const rootMise = await Deno.readTextFile("mise.toml");
  assertEquals(
    rootMise.includes(
      '[tasks."devcontainer:ssh"]\ndescription = "Configure SSH access to the development container"\nrun = "bash scripts/devcontainer-ssh setup"',
    ),
    true,
  );
  const developmentGuide = await Deno.readTextFile(
    "docs/develop/development-setup.md",
  );
  assertEquals(developmentGuide.includes("mise run devcontainer:ssh"), true);
});

Deno.test("devcontainer SSH key comparison ignores public-key comments", async () => {
  const root = await Deno.makeTempDir({ prefix: "ugoite-devcontainer-ssh-" });
  const privateKey = `${root}/id_ed25519`;
  const publicKey = `${privateKey}.pub`;

  try {
    const generated = await new Deno.Command("ssh-keygen", {
      args: [
        "-t",
        "ed25519",
        "-N",
        "",
        "-C",
        "workspace-test",
        "-f",
        privateKey,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(
      generated.success,
      true,
      new TextDecoder().decode(generated.stderr),
    );

    const compared = await new Deno.Command("bash", {
      args: [
        "-c",
        `source scripts/devcontainer-ssh; PRIVATE_KEY_PATH="$1"; PUBLIC_KEY_PATH="$2"; ensure_dedicated_key`,
        "bash",
        privateKey,
        publicKey,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(
      compared.success,
      true,
      new TextDecoder().decode(compared.stderr),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Phase 5 uses Deno metadata as the workspace source of truth", async () => {
  for (
    const path of [
      "frontend/package.json",
      "docsite/package.json",
      "e2e/package.json",
      "frontend/bun.lock",
      "docsite/bun.lock",
      "e2e/package-lock.json",
    ]
  ) {
    try {
      await Deno.stat(path);
      throw new Error(`${path} must be removed`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }
  }
});

Deno.test("release path does not reference removed runtimes", async () => {
  const forbidden = [
    /backend\//,
    /ugoite-minimum/,
    /uv run/,
    /uvicorn/,
    /bun run/,
    /bun install/,
    /frontend\/Dockerfile/,
    /frontend_node_modules/,
    /BUN_TEST_TIMEOUT_MS/,
  ];
  const paths = [
    "Dockerfile",
    "docker-compose.yaml",
    "docker-compose.e2e.yml",
    "docker-compose.release.yaml",
    "e2e/scripts/run-e2e.sh",
    "e2e/scripts/run-e2e-compose.sh",
    ".devcontainer/devcontainer.json",
    ".vscode/settings.json",
    "renovate.json",
  ];

  for (const path of paths) {
    const contents = await Deno.readTextFile(path);
    for (const pattern of forbidden) {
      assertEquals(pattern.test(contents), false, `${path}: ${pattern}`);
    }
  }
});

Deno.test("local runtime data uses one ignored repository mount", async () => {
  const gitignore = await Deno.readTextFile(".gitignore");
  const dev = await Deno.readTextFile("tools/dev.ts");
  const sourceCompose = await Deno.readTextFile("docker-compose.yaml");
  const releaseCompose = await Deno.readTextFile("docker-compose.release.yaml");

  assertEquals(gitignore.includes("/data/"), true);
  assertEquals(dev.includes("const devDataRoot = `${repoRoot}data`;"), true);
  assertEquals(dev.includes("?? devDataRoot"), true);
  assertEquals(sourceCompose.includes("UGOITE_DATA_DIR:-./data}:/data"), true);
  assertEquals(releaseCompose.includes("UGOITE_DATA_DIR:-./data}:/data"), true);
  assertEquals(sourceCompose.includes("./spaces:/data/spaces"), false);
  assertEquals(sourceCompose.includes("./node:/data/_ugoite"), false);
  assertEquals(releaseCompose.includes("UGOITE_SPACES_DIR"), false);
  assertEquals(releaseCompose.includes("UGOITE_NODE_DIR"), false);
});

Deno.test("sample-data seeding is exposed through the root mise task", async () => {
  const rootMise = await Deno.readTextFile("mise.toml");
  const taskHeader = "[tasks.seed]";
  const taskStart = rootMise.indexOf(taskHeader);
  assertEquals(taskStart >= 0, true, "root seed task must exist");
  const taskEnd = rootMise.indexOf("\n[tasks", taskStart + taskHeader.length);
  const task = rootMise.slice(taskStart, taskEnd < 0 ? undefined : taskEnd);
  assertEquals(
    task.includes('run = "bash scripts/dev-seed.sh"'),
    true,
    "seed task must invoke the existing helper",
  );
});

Deno.test("dev-seed forwards arguments and protects UUID-backed Spaces", async () => {
  const root = await Deno.makeTempDir({ prefix: "ugoite-seed-forwarding-" });
  const fakeBin = await Deno.makeTempDir({ prefix: "ugoite-seed-fake-bin-" });
  const argsLog = `${fakeBin}/cargo-args`;
  const fakeCargo = `${fakeBin}/cargo`;
  const helperArgs = [
    "--root",
    root,
    "--space-id",
    "forwarded-space",
    "--scenario",
    "lab-qa",
    "--entry-count",
    "7",
    "--seed",
    "42",
  ];
  await Deno.writeTextFile(
    fakeCargo,
    `#!/bin/sh
printf '%s\\n' "$@" > "$UGOITE_FAKE_CARGO_ARGS"
root=""; space=""; scenario=""; count=""
prev=""
for a in "$@"; do
  case "$prev" in
    --root) root="$a";;
    --space-id) space="$a";;
    --scenario) scenario="$a";;
    --entry-count) count="$a";;
  esac
  prev="$a"
done
space_dir="$root/spaces/019f0000-0000-7000-8000-000000000001"
mkdir -p "$space_dir"
printf '{"slug":"%s","space_uid":"019f0000-0000-7000-8000-000000000001"}' "$space" > "$space_dir/meta.json"
printf '{"created":true,"id":"019f0000-0000-7000-8000-000000000001","slug":"%s","scenario":"%s","entry_count":%s}\\n' "$space" "$scenario" "$count"
`,
  );
  await Deno.chmod(fakeCargo, 0o755);

  try {
    const env = {
      ...Deno.env.toObject(),
      PATH: `${fakeBin}:${Deno.env.get("PATH") ?? ""}`,
      UGOITE_FAKE_CARGO_ARGS: argsLog,
    };
    const result = await new Deno.Command("bash", {
      args: ["scripts/dev-seed.sh", ...helperArgs],
      env,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
    const summary = JSON.parse(new TextDecoder().decode(result.stdout));
    assertEquals(summary.slug, "forwarded-space");
    assertEquals(summary.scenario, "lab-qa");
    assertEquals(summary.entry_count, 7);

    const spaces = [];
    for await (const entry of Deno.readDir(`${root}/spaces`)) {
      if (entry.isDirectory) spaces.push(entry.name);
    }
    assertEquals(spaces, ["019f0000-0000-7000-8000-000000000001"]);
    const meta = JSON.parse(
      await Deno.readTextFile(`${root}/spaces/${spaces[0]}/meta.json`),
    );
    assertEquals(meta.slug, "forwarded-space");
    assertEquals(meta.space_uid, spaces[0]);

    const second = await new Deno.Command("bash", {
      args: ["scripts/dev-seed.sh", ...helperArgs],
      env,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(second.success, false);
    assertEquals(
      new TextDecoder().decode(second.stderr).includes(
        "Refusing to overwrite existing local sample space",
      ),
      true,
    );
    assertEquals(
      await Deno.readTextFile(argsLog),
      "run\n-q\n-p\nxtask\n--\nseed\n--root\n" +
        `${root}\n--space-id\nforwarded-space\n--scenario\nlab-qa\n--entry-count\n7\n--seed\n42\n`,
    );

    const legacyRoot = await Deno.makeTempDir({
      prefix: "ugoite-seed-legacy-",
    });
    try {
      const legacySpace = `${legacyRoot}/spaces/legacy-space`;
      await Deno.mkdir(legacySpace, { recursive: true });
      await Deno.writeTextFile(
        `${legacySpace}/meta.json`,
        '{"slug":"legacy-space"}',
      );
      const legacy = await new Deno.Command("bash", {
        args: [
          "scripts/dev-seed.sh",
          "--root",
          legacyRoot,
          "--space-id",
          "legacy-space",
        ],
        env,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(legacy.success, false);
      assertEquals(
        new TextDecoder().decode(legacy.stderr).includes(
          "Refusing to overwrite existing local sample space",
        ),
        true,
      );
    } finally {
      await Deno.remove(legacyRoot, { recursive: true });
    }

    const legacyDirectoryRoot = await Deno.makeTempDir({
      prefix: "ugoite-seed-legacy-directory-",
    });
    try {
      const legacySpace = `${legacyDirectoryRoot}/spaces/directory-space`;
      await Deno.mkdir(legacySpace, { recursive: true });
      await Deno.writeTextFile(
        `${legacySpace}/meta.json`,
        '{"id":"directory-space","name":"directory-space"}',
      );
      const legacy = await new Deno.Command("bash", {
        args: [
          "scripts/dev-seed.sh",
          "--root",
          legacyDirectoryRoot,
          "--space-id",
          "directory-space",
        ],
        env,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(legacy.success, false);
      assertEquals(
        new TextDecoder().decode(legacy.stderr).includes(
          "Refusing to overwrite existing local sample space",
        ),
        true,
      );
    } finally {
      await Deno.remove(legacyDirectoryRoot, { recursive: true });
    }
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(fakeBin, { recursive: true });
  }
});

Deno.test("CI image and E2E tasks preserve the build-once contract", async () => {
  const rootMise = await Deno.readTextFile("mise.toml");
  const workflow = await Deno.readTextFile(".github/workflows/ci.yml");

  assertEquals(
    workflow.includes('UGOITE_IMAGE_PREBUILT: "true"'),
    true,
  );
  assertEquals(
    workflow.includes("cancel-in-progress: true"),
    true,
  );
  assertEquals(
    rootMise.includes(
      '[tasks."test:e2e"]\ndepends = ["build:image"]',
    ),
    false,
  );
  assertEquals(
    rootMise.includes(
      '[tasks."test:e2e:smoke"]\ndepends = ["build:image"]',
    ),
    false,
  );
  for (const task of ["test:e2e", "test:e2e:smoke", "test:e2e:asset-owned"]) {
    const header = `[tasks."${task}"]`;
    const start = rootMise.indexOf(header);
    assertEquals(start >= 0, true, `${task} must exist`);
    const end = rootMise.indexOf("\n[tasks", start + header.length);
    const block = rootMise.slice(start, end < 0 ? undefined : end);
    assertEquals(
      block.includes("docker image inspect") &&
        block.includes("UGOITE_IMAGE_TAG:-ugoite:e2e"),
      true,
      `${task} must use the prebuilt E2E image`,
    );
    assertEquals(
      block.includes("E2E_BUILD_IMAGES=false"),
      true,
      `${task} must not rebuild the E2E image`,
    );
  }
  assertEquals(
    rootMise.includes(
      'env = { DOCSITE_ORIGIN = "http://localhost:4321", DOCSITE_BASE = "/" }',
    ),
    false,
  );
  assertEquals(
    rootMise.includes("${DOCSITE_ORIGIN:-http://localhost:4321}"),
    true,
  );
  const rootDeno = await Deno.readTextFile("deno.json");
  assertEquals(
    rootDeno.includes(
      '"e2e:asset-owned": "bash e2e/scripts/run-e2e-parity.sh asset-owned"',
    ),
    true,
  );
});

Deno.test("artifact CI builds the Docker Rust source stage", async () => {
  const workflow = await Deno.readTextFile(".github/workflows/ci.yml");
  const artifactBuild = workflow.split("  artifact-build:")[1].split(
    "\n  e2e-smoke-mobile:",
  )[0];

  assertEquals(
    artifactBuild.includes(
      "docker buildx build --target rust-build --tag ugoite:rust-source-check --load .",
    ),
    true,
    "artifact CI must compile the Docker Rust source stage",
  );
});

Deno.test("Pages promotes only verified successful main CI artifacts", async () => {
  const ciWorkflow = await Deno.readTextFile(".github/workflows/ci.yml");
  const workflow = await Deno.readTextFile(
    ".github/workflows/docsite-pages.yml",
  );

  const artifactBuild = ciWorkflow.split("  artifact-build:")[1].split(
    "\n  e2e-smoke-mobile:",
  )[0];
  assertEquals(
    artifactBuild.includes(
      "permissions:\n      contents: read\n      pages: read",
    ),
    true,
    "artifact build needs read access to Pages metadata",
  );

  for (
    const required of [
      "continue-on-error: true",
      "PAGE_CONFIGURED: ${{ steps.pages.outcome == 'success' }}",
      "name: ugoite-docsite-pages",
      "path: target/artifacts/docsite/site/",
      "steps.pages.outcome == 'success'",
    ]
  ) {
    assertEquals(ciWorkflow.includes(required), true, required);
  }

  for (
    const required of [
      "workflow_run:",
      "workflows:",
      "- CI",
      "branches:",
      "main",
      "workflow_dispatch:",
      "ci_run_id",
      "permissions: {}",
      "actions: read",
      "contents: read",
      "pages: write",
      "id-token: write",
      "name: github-pages",
      'conclusion != "success"',
      'head_branch != "main"',
      "upstream run must come from",
      "ugoite-docsite-pages",
      "ugoite-artifact-manifest",
      "continue-on-error: true",
      "pages_configured: ${{ steps.pages.outcome == 'success' }}",
      "if: steps.resolve-run.outputs.skip != 'true' && steps.pages.outcome == 'success'",
      "GitHub Pages is not configured; skipping docsite promotion.",
      "if: steps.pages.outcome == 'success'",
      "if: needs.prepare.outputs.pages_configured == 'true'",
      "manifest source_sha",
      "checksum mismatch",
    ]
  ) {
    assertEquals(workflow.includes(required), true, required);
  }
  assertEquals(
    workflow.indexOf("name: Resolve Pages metadata") <
      workflow.indexOf("name: Download docsite artifact"),
    true,
    "Pages configuration must be checked before downloading optional artifacts",
  );
  for (
    const forbidden of [
      "release:",
      "gh release view",
      "Checkout release tag bytes",
    ]
  ) {
    assertEquals(workflow.includes(forbidden), false, forbidden);
  }
});

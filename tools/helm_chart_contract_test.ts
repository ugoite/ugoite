import { assertEquals } from "@std/assert/equals";
import { parse } from "yaml";

type RecordValue = Record<string, unknown>;

function asRecord(value: unknown): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected a Helm manifest mapping");
  }
  return value as RecordValue;
}

function records(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

function recordField(owner: RecordValue, key: string): RecordValue {
  return asRecord(owner[key]);
}

async function renderChart(...args: string[]): Promise<RecordValue[]> {
  const result = await new Deno.Command("helm", {
    args: ["template", "ugoite", "charts/ugoite", ...args],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stderr = new TextDecoder().decode(result.stderr);
  assertEquals(result.success, true, `helm template failed: ${stderr}`);
  return new TextDecoder().decode(result.stdout).split(/^---\s*$/m)
    .map((document) => document.trim())
    .filter((document) => document.length > 0)
    .map((document) => asRecord(parse(document)));
}

function deploymentFrom(manifests: RecordValue[]): RecordValue {
  const deployment = manifests.find((manifest) =>
    manifest.kind === "Deployment"
  );
  if (!deployment) throw new Error("chart did not render a Deployment");
  return deployment;
}

Deno.test("REQ-OPS-028: Helm deploys one image with persistent data and an explicit Secret reference", async () => {
  const version = (await Deno.readTextFile("version.txt")).trim();
  const values = asRecord(
    parse(await Deno.readTextFile("charts/ugoite/values.yaml")),
  );
  const image = recordField(values, "image");
  const repository = image.repository;
  if (typeof repository !== "string") {
    throw new Error("chart image repository must be a string");
  }
  const manifests = await renderChart(
    "--set",
    "nodeSecret.existingSecret=ugoite-node-secret",
  );
  const deployment = deploymentFrom(manifests);
  const podSpec = recordField(
    recordField(recordField(deployment, "spec"), "template"),
    "spec",
  );
  const containers = records(podSpec.containers);
  assertEquals(containers.length, 1);
  assertEquals(containers[0].name, "ugoite");
  assertEquals(containers[0].image, `${repository}:${version}`);
  assertEquals(image.tag, version);

  const mounts = records(containers[0].volumeMounts);
  assertEquals(
    mounts.some((mount) =>
      mount.name === "storage" && mount.mountPath === "/data"
    ),
    true,
  );
  const storageVolume = records(podSpec.volumes).find((volume) =>
    volume.name === "storage"
  );
  assertEquals(storageVolume !== undefined, true);
  assertEquals("persistentVolumeClaim" in (storageVolume ?? {}), true);
  assertEquals(
    manifests.some((manifest) => manifest.kind === "PersistentVolumeClaim"),
    true,
  );

  const secretEnv = records(containers[0].env).find((entry) =>
    entry.name === "UGOITE_NODE_SECRET_KEY"
  );
  assertEquals(secretEnv !== undefined, true);
  const secretKeyRef = recordField(
    recordField(secretEnv ?? {}, "valueFrom"),
    "secretKeyRef",
  );
  assertEquals(secretKeyRef.name, "ugoite-node-secret");
  assertEquals(secretKeyRef.key, "encryption-key");
  assertEquals("value" in (secretEnv ?? {}), false);
});

Deno.test("REQ-OPS-035: image and chart defaults run non-root with reduced capabilities and persistent data", async () => {
  const manifests = await renderChart();
  const deployment = deploymentFrom(manifests);
  const podSpec = recordField(
    recordField(recordField(deployment, "spec"), "template"),
    "spec",
  );
  assertEquals(recordField(podSpec, "securityContext").fsGroup, 10001);

  const containers = records(podSpec.containers);
  assertEquals(containers.length, 1);
  const security = recordField(containers[0], "securityContext");
  assertEquals(security.runAsNonRoot, true);
  assertEquals(security.runAsUser, 10001);
  assertEquals(security.runAsGroup, 10001);
  assertEquals(security.allowPrivilegeEscalation, false);
  const capabilities = recordField(security, "capabilities");
  assertEquals(capabilities.drop, ["ALL"]);
  assertEquals(recordField(security, "seccompProfile").type, "RuntimeDefault");

  const mount = records(containers[0].volumeMounts).find((entry) =>
    entry.name === "storage"
  );
  assertEquals(mount?.mountPath, "/data");
  const storageVolume = records(podSpec.volumes).find((entry) =>
    entry.name === "storage"
  );
  assertEquals("persistentVolumeClaim" in (storageVolume ?? {}), true);

  const dockerfile = await Deno.readTextFile("Dockerfile");
  assertEquals(dockerfile.includes("mkdir -p /data /app/static"), true);
  assertEquals(dockerfile.includes("chown -R ugoite:ugoite /data /app"), true);
  assertEquals(dockerfile.includes("USER ugoite"), true);
});

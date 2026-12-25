import { resolve } from "node:path";

const buildDirectory = resolve(
  new URL("../", import.meta.url).pathname,
  Deno.env.get("UGOITE_TOOL_HOST_BUILD_DIR") ?? "../target/tool-host-build",
);
const outputPath = resolve(
  new URL("../", import.meta.url).pathname,
  Deno.env.get("UGOITE_TOOL_HOST_OUT_DIR") ??
    "../crates/ugoite-cli/assets/tool-host",
);
const buildFiles = [
  "tool-host.html",
  "tool-host.js",
  "tool-host.css",
  "tool-host.wasm",
];
const builtNames: string[] = [];
for await (const entry of Deno.readDir(buildDirectory)) {
  if (!entry.isFile) {
    throw new Error(`Unexpected Tool host build directory: ${entry.name}`);
  }
  builtNames.push(entry.name);
}
builtNames.sort();
if (builtNames.join("\n") !== [...buildFiles].sort().join("\n")) {
  throw new Error(`Unexpected Tool host build files: ${builtNames.join(", ")}`);
}

try {
  await Deno.remove(outputPath, { recursive: true });
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
}
await Deno.mkdir(outputPath, { recursive: true });
for (const file of buildFiles.slice(0, 3)) {
  await Deno.copyFile(`${buildDirectory}/${file}`, `${outputPath}/${file}`);
}
const wasm = await Deno.readFile(`${buildDirectory}/tool-host.wasm`);
const compressed = new Uint8Array(
  await new Response(
    new Blob([wasm]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer(),
);

await Deno.writeFile(`${outputPath}/tool-host.wasm.gz`, compressed);
await Deno.copyFile(
  new URL("../src/lib/tool-runtime/runner.html", import.meta.url),
  `${outputPath}/tool-runner.html`,
);
await Deno.copyFile(
  new URL("../src/lib/tool-runtime/runner-csp.txt", import.meta.url),
  `${outputPath}/tool-runner-csp.txt`,
);

import { dirname, join } from "node:path";
import { buildPwaHeadTags } from "./static-index.ts";

const [outputPath] = Deno.args;

if (!outputPath) {
  throw new Error("Usage: generate-static-index.ts <index.html>");
}

// The static Nitro prerender already writes the SPA shell (brand icons,
// styles, and entry scripts) to index.html. The PWA plugin generates its
// assets at the public root but cannot inject registration into a
// prerendered document, so add the manifest link and registration script
// here and verify the generated assets are present to be served with it.
for (
  const assetPath of [
    join(dirname(outputPath), "manifest.webmanifest"),
    join(dirname(outputPath), "registerSW.js"),
    join(dirname(outputPath), "sw.js"),
  ]
) {
  try {
    await Deno.stat(assetPath);
  } catch {
    throw new Error(`Missing generated PWA asset: ${assetPath}`);
  }
}

let html = await Deno.readTextFile(outputPath);
if (!html.includes("vite-plugin-pwa:register-sw")) {
  if (!html.includes("</head>")) {
    throw new Error(`Missing </head> in prerendered shell: ${outputPath}`);
  }
  html = html.replace(
    "</head>",
    `\t\t${buildPwaHeadTags()}\n</head>`,
  );
  await Deno.writeTextFile(outputPath, html);
}

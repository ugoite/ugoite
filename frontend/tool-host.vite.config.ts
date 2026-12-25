import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

const root = new URL(".", import.meta.url).pathname;
const outputDirectory = Deno.env.get("UGOITE_TOOL_HOST_BUILD_DIR") ??
  "../target/tool-host-build";

export default defineConfig({
  root,
  base: "/",
  publicDir: false,
  plugins: [tailwindcss(), solid()],
  resolve: {
    alias: {
      "~": resolve(root, "src"),
    },
    conditions: ["development", "browser", "solid"],
    dedupe: ["solid-js", "solid-js/web"],
  },
  build: {
    outDir: resolve(root, outputDirectory),
    emptyOutDir: true,
    sourcemap: false,
    minify: "esbuild",
    rollupOptions: {
      input: resolve(root, "tool-host.html"),
      output: {
        entryFileNames: "tool-host.js",
        chunkFileNames: "tool-host-[name].js",
        assetFileNames: "tool-host[extname]",
      },
    },
  },
});

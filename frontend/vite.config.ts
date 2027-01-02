import { nitro } from "nitro/vite";
import { solidStart } from "@solidjs/start/config";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type ProxyOptions } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { readFileSync } from "node:fs";
import { getBrandIconPrecacheEntries } from "./src/lib/brand-icon-precache.ts";
import { pwaUpdatePolicy } from "./src/lib/pwa-update-policy.ts";

type ProcessLike = {
  env?: Record<string, string | undefined>;
};

const processLike = globalThis.process as ProcessLike | undefined;
const currentEnv = processLike?.env;
if (!currentEnv || typeof currentEnv !== "object") {
  /* v8 ignore start */
  if (processLike) {
    Object.defineProperty(processLike, "env", {
      configurable: true,
      writable: true,
      value: {},
    });
  } else {
    Object.defineProperty(globalThis, "process", {
      configurable: true,
      writable: true,
      value: {
        env: {},
        cwd: () => new URL(".", import.meta.url).pathname,
      },
    });
  }
  /* v8 ignore stop */
}

const denoEnv = (globalThis as typeof globalThis & {
  Deno?: { env: { toObject(): Record<string, string> } };
}).Deno?.env.toObject() ?? {};
/* v8 ignore next */
const env = {
  ...denoEnv,
  ...((globalThis.process as ProcessLike | undefined)?.env ?? {}),
};

const backendUrl = env.BACKEND_URL;
const useViteProxy = env.VITE_API_PROXY === "true";
const staticSpa = env.UGOITE_STATIC_SPA === "true";

const sharedDir = new URL("../shared", import.meta.url).pathname;
const brandIconManifest = JSON.parse(
  readFileSync(
    new URL("../docs/brand/assets/manifest.json", import.meta.url),
    "utf8",
  ),
) as {
  outputs: Array<{ path: string; sha256: string }>;
};
const brandIconPrecacheEntries = getBrandIconPrecacheEntries(
  brandIconManifest.outputs,
);

const proxyRule: Record<string, ProxyOptions> = {};

if (backendUrl && useViteProxy) {
  proxyRule["/api"] = {
    target: backendUrl,
    changeOrigin: true,
    secure: false,
    rewrite: (path: string) => path.replace(/^\/api/, ""),
  };
} else if (env.NODE_ENV === "development") {
  throw new Error(
    "BACKEND_URL must be set for frontend-only development. Use `mise run dev` from the repository root for the canonical auth-aware workflow, or set BACKEND_URL=http://localhost:8000 only when you intentionally run `mise run //frontend:dev` against an already reachable backend.",
  );
}

export default defineConfig({
  plugins: [
    solidStart({
      // The browser app is served as a client-side application in every
      // mode: production assets are hosted by ugoite-server as static files,
      // and development/preview use the SolidStart server only for API
      // routes and the isolated tool runner. SolidStart 2 swaps in its SPA
      // entrypoints for this mode while keeping file routing.
      ssr: false,
      // SolidStart adds its own reload by default. Keep route-chunk recovery
      // under Ugoite's existing bounded Vite preload recovery instead.
      reloadOnRouteChunkError: false,
      middleware: "./src/middleware.ts",
    }),
    nitro(),
    tailwindcss(),
    VitePWA({
      // Keep already-open clients on the asset set their current worker
      // controls. Auto-updating this lazy-loaded app can retire route chunks
      // while an older client still needs to import them.
      registerType: pwaUpdatePolicy.registerType,
      injectRegister: "auto",
      // The server allows only this generated worker to request the origin
      // root scope, so it can control app routes outside the /_build base.
      scope: "/",
      includeAssets: [
        "favicon.ico",
        "brand/ugoite-icon-square.svg",
        "apple-touch-icon.png",
        "icons/ugoite-192.png",
        "icons/ugoite-512.png",
      ],
      manifest: {
        name: "Ugoite",
        short_name: "Ugoite",
        description: "Local-first, AI-native knowledge space",
        theme_color: "#111827",
        background_color: "#111827",
        display: "standalone",
        start_url: "/",
        scope: "/",
        icons: [
          {
            src: "/icons/ugoite-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/icons/ugoite-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
        ],
      },
      workbox: {
        ...pwaUpdatePolicy.workbox,
        // The SPA shell is served at the origin root after the build. A
        // worker under /_build cannot precache Workbox's default relative
        // index.html fallback, so let navigations reach the server.
        globPatterns: ["**/*.{js,css,html,ico,png,svg}"],
        // The runner has an isolated, route-specific CSP and must always be
        // fetched through the active Ugoite origin.
        globIgnores: ["tool-runner.html"],
        additionalManifestEntries: brandIconPrecacheEntries,
      },
    }),
  ],
  nitro: {
    preset: staticSpa ? "static" : "node_server",
    errorHandler: "./src/error-handler.ts",
    ...(staticSpa ? { prerender: { routes: ["/"] } } : {}),
  },
  server: {
    proxy: proxyRule,
    fs: {
      allow: [sharedDir],
    },
  },
  resolve: {
    conditions: ["development", "browser", "solid"],
    dedupe: [
      "@solidjs/router",
      "@solidjs/start",
      "@codemirror/autocomplete",
      "@codemirror/lang-sql",
      "@codemirror/lint",
      "@codemirror/state",
      "@codemirror/view",
      "solid-js",
      "solid-js/web",
    ],
  },
  ssr: {
    resolve: {
      conditions: ["development", "node", "solid"],
    },
  },
});

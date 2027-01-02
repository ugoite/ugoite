export const buildPwaHeadTags = (): string =>
  [
    `<link rel="manifest" href="/manifest.webmanifest">`,
    `<script id="vite-plugin-pwa:register-sw" src="/registerSW.js"></script>`,
  ].join("\n\t\t");

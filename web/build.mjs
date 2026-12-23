import { copyFile } from "node:fs/promises";
import { build } from "esbuild";

await build({
  entryPoints: ["web/server.ts"],
  outfile: "build/web/ai-id-server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  loader: {
    ".ps1": "text",
    ".sh": "text",
    ".py": "text",
  },
  define: { "import.meta.hot": "undefined" },
  // ws is CommonJS; bundled into ESM output its lazy requires need a real
  // require function or the server dies at startup.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  sourcemap: true,
});

await copyFile("host/provider-guard.mjs", "build/web/provider-guard.mjs");

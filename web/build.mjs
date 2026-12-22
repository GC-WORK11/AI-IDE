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
  sourcemap: true,
});

await copyFile("host/provider-guard.mjs", "build/web/provider-guard.mjs");

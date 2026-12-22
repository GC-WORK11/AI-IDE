import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [{
    name: "ai-id-text-assets",
    enforce: "pre",
    transform(code, id) {
      if (!/\.(sh|ps1)$/.test(id)) return null;
      return { code: `export default ${JSON.stringify(code)}`, map: null };
    },
  }],
  test: {
    environment: "node",
    include: ["web/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});

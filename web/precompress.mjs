import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { brotliCompressSync, gzipSync, constants } from "node:zlib";

const root = process.argv[2] ?? "dist";
const compressible = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".map",
  ".svg",
  ".txt",
  ".wasm",
]);

async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.isFile()) {
      const ext = entry.name.slice(entry.name.lastIndexOf("."));
      if (!compressible.has(ext)) continue;
      const info = await stat(path);
      if (info.size < 1024) continue;
      const input = await readFile(path);
      await writeFile(
        `${path}.br`,
        brotliCompressSync(input, {
          params: {
            [constants.BROTLI_PARAM_QUALITY]: 11,
            [constants.BROTLI_PARAM_MODE]: ext === ".js" || ext === ".css" ? constants.BROTLI_MODE_TEXT : constants.BROTLI_MODE_GENERIC,
          },
        }),
      );
      await writeFile(`${path}.gz`, gzipSync(input, { level: 9 }));
    }
  }
}

await walk(root);

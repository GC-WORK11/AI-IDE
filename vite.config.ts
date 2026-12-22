import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";



const webFile = (path: string) =>
  new URL(`./src/platform/web/${path}`, import.meta.url).pathname;

function webPreloadPlugin(web: boolean): Plugin {
  return {
    name: "ai-id-web-preload",
    enforce: "pre",
    resolveId(source) {
      if (!web) return null;
      if (
        source.endsWith("integrations/harness") ||
        source.endsWith("integrations/harness/index")
      ) {
        return webFile("harness.ts");
      }
      if (
        source === "./mobileWorkspace" ||
        source.endsWith("/model/mobileWorkspace") ||
        source.endsWith("features/mobile/model/mobileWorkspace") ||
        source.endsWith("features/mobile/model/mobileWorkspace.ts")
      ) {
        return webFile("mobileWorkspace.ts");
      }
      if (
        source === "./releaseNotes" ||
        source.endsWith("/model/releaseNotes") ||
        source.endsWith("app/model/releaseNotes") ||
        source.endsWith("app/model/releaseNotes.ts")
      ) {
        return webFile("releaseNotes.ts");
      }
      return null;
    },
    writeBundle(options) {
      if (!web) return;
      const dist = options.dir ?? join(process.cwd(), "dist");
      const htmlPath = join(dist, "index.html");
      const assets = readdirSync(join(dist, "assets"));
      const app = assets.find((file) => /^App-.*\.js$/.test(file));
      if (!app) return;
      const appSource = readFileSync(join(dist, "assets", app), "utf8");
      const directImports = [
        ...appSource.matchAll(/(?:from|import)["']\.\/([^"']+\.js)["']/g),
      ].map((match) => match[1]);
      const html = readFileSync(htmlPath, "utf8");
      const preload = [...new Set([app, ...directImports])]
        .filter((file) => !html.includes(`/assets/${file}`))
        .map((file) => `    <link rel="modulepreload" crossorigin href="/assets/${file}">`)
        .join("\n");
      if (!preload || html.includes(`/assets/${app}`)) return;
      writeFileSync(htmlPath, html.replace("  </head>", `${preload}\n  </head>`));
    },
  };
}

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async ({ mode }) => {
  const stable = mode === "stable";

  return {
    plugins: [react(), tailwindcss(), webPreloadPlugin(mode === "web")],
    worker: { format: "es" },
    resolve: {
      alias: [
        ...(mode.startsWith("benchmark")
          ? [
              {
                find: /^@tauri-apps\/api\/core$/,
                replacement: new URL(
                  "./tests/browser/tauriFixture.ts",
                  import.meta.url,
                ).pathname,
              },
            ]
          : []),
        ...(mode === "web"
          ? [
              {
                find: /^@tauri-apps\/api\/core$/,
                replacement: new URL("./src/platform/web/core.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/api\/event$/,
                replacement: new URL("./src/platform/web/event.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/api\/window$/,
                replacement: new URL("./src/platform/web/window.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/api\/webview$/,
                replacement: new URL("./src/platform/web/webview.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/api\/webviewWindow$/,
                replacement: new URL("./src/platform/web/webviewWindow.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/api\/app$/,
                replacement: new URL("./src/platform/web/app.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/plugin-dialog$/,
                replacement: new URL("./src/platform/web/dialog.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/plugin-opener$/,
                replacement: new URL("./src/platform/web/opener.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/plugin-process$/,
                replacement: new URL("./src/platform/web/process.ts", import.meta.url).pathname,
              },
              {
                find: /^@tauri-apps\/plugin-updater$/,
                replacement: new URL("./src/platform/web/updater.ts", import.meta.url).pathname,
              },
            ]
          : []),
        ...(mode === "benchmark-profile"
          ? [{ find: "react-dom/client", replacement: "react-dom/profiling" }]
          : []),
      ],
    },
    clearScreen: false,
    build: {
      rollupOptions: {
        // The quick composer panel loads its own page so it does not boot the
        // whole workspace.
        input: {
          main: "index.html",
          quickComposer: "quick-composer.html",
          monoChat: "mono-chat.html",
          ...(mode.startsWith("benchmark")
            ? { workspaceBenchmark: "tests/browser/workspace-performance.html" }
            : {}),
        },
      },
    },
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: stable
        ? false
        : host
          ? {
              protocol: "ws",
              host,
              port: 1421,
            }
          : undefined,
      watch: {
        ignored: stable ? ["**/*"] : ["**/src-tauri/**"],
      },
    },
  };
});

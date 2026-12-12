import path from "path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const buildId = process.env.PANOON_BUILD_ID ?? `${execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim()}-${Date.now()}`;
const configDirectory = path.dirname(fileURLToPath(import.meta.url));
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId)) throw new Error("buildId 格式无效");
const symbols = path.resolve("build/symbols", buildId, "frontend");
const symbolPlugin = {
  name: "panoon-build-symbols",
  apply: "build" as const,
  closeBundle() {
    function collect(directory: string) {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const source = path.join(directory, item.name);
        if (item.isDirectory()) collect(source);
        else if (item.name.endsWith(".map")) {
          const target = path.join(symbols, path.relative("dist", source));
          mkdirSync(path.dirname(target), { recursive: true });
          renameSync(source, target);
        }
      }
    }
    collect("dist");
    mkdirSync("build", { recursive: true });
    writeFileSync("build/build-info.json", JSON.stringify({ buildId, generatedAt: new Date().toISOString() }));
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), symbolPlugin],
  define: { __PANOON_BUILD_ID__: JSON.stringify(buildId) },
  build: { sourcemap: "hidden" },
  clearScreen: false,
  resolve: {
    alias: {
      "@": path.resolve(configDirectory, "./src"),
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // .integration holds agent worktrees and test fixtures with deliberately
      // dangling links that crash the watcher; Rust build output is not source.
      ignored: [`${configDirectory.replace(/\\/g, "/")}/.integration/**`, `${configDirectory.replace(/\\/g, "/")}/src-tauri/target/**`],
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
});

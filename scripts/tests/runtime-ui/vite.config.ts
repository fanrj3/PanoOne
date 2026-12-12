import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ root: resolve("scripts/tests/runtime-ui"), plugins: [react()],
  resolve: { alias: { "@": resolve("src") } },
  define: { __PANOON_BUILD_ID__: JSON.stringify("runtime-ui-verification") },
  build: { outDir: resolve(".integration/runtime-logging/ui-dist"), emptyOutDir: true, sourcemap: false } });

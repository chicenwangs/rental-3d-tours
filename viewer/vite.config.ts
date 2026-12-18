import { defineConfig } from "vite";

export default defineConfig({
  // Required by @sparkjsdev/spark for stable Three.js module deduplication in dev
  optimizeDeps: {
    exclude: ["three"],
  },
  server: {
    host: true,
    port: 5173,
  },
  build: {
    outDir: "dist",
    target: "es2022",
    sourcemap: false,
  },
});

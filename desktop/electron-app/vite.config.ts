import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import path from "node:path";

export default defineConfig({
  base: "./",
  plugins: [{
    // The installer ships dist/ and electron/ without node_modules. Expose
    // the same parser used by the renderer to the packaged main process.
    name: "packaged-config-toml",
    apply: "build",
    buildStart() {
      this.emitFile({
        type: "chunk", id: path.resolve(__dirname, "electron/configToml.mjs"),
        fileName: "configToml.mjs", preserveSignature: "strict",
      });
      this.emitFile({
        type: "asset", fileName: "confbox-LICENSE.txt",
        source: readFileSync(path.resolve(path.dirname(require.resolve("confbox/toml")), "../LICENSE")),
      });
    },
  }],
  esbuild: {
    jsx: "automatic",
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5178,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ["react", "react-dom"],
          markdown: ["marked", "dompurify"],
        },
      },
    },
  },
});

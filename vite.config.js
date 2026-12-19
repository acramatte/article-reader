import { copyFile, mkdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { defineConfig } from "vite";
import { contentSecurityPolicy } from "./csp.mjs";

// Serve the production policy in development too, so browser tests catch violations.
const headers = { "Content-Security-Policy": contentSecurityPolicy };

const ORT_FILES = [
  ["ort-wasm-simd-threaded.mjs", "text/javascript"],
  ["ort-wasm-simd-threaded.wasm", "application/wasm"],
];
const ORT_DIST = resolve("node_modules/onnxruntime-web/dist");

function serveOrtRuntime() {
  const attach = (middlewares) => {
    middlewares.use("/ort", async (req, res, next) => {
      const name = (req.url || "").replace(/^\/+/, "").split("?")[0];
      const match = ORT_FILES.find(([file]) => file === name);
      if (!match) return next();
      try {
        const content = await readFile(join(ORT_DIST, match[0]));
        res.writeHead(200, {
          "Content-Type": match[1],
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": contentSecurityPolicy,
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        res.end(content);
      } catch (error) {
        next(error);
      }
    });
  };
  return {
    name: "serve-ort-runtime",
    configureServer(server) { attach(server.middlewares); },
    configurePreviewServer(server) { attach(server.middlewares); },
    async writeBundle(options) {
      const outDir = resolve(options.dir || "dist", "ort");
      await mkdir(outDir, { recursive: true });
      await Promise.all(ORT_FILES.map(([file]) => copyFile(join(ORT_DIST, file), join(outDir, file))));
    },
  };
}

export default defineConfig({
  plugins: [serveOrtRuntime()],
  worker: { format: "es" },
  optimizeDeps: { exclude: ["onnxruntime-web"] },
  server: {
    headers,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.READER_BACKEND_PORT || 3001}`,
        changeOrigin: false,
      },
    },
  },
  preview: { headers },
});

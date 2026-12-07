import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react-swc";
import { defineConfig, PluginOption } from "vite";

import createIconImportProxy from "@github/spark/vitePhosphorIconProxyPlugin";
import { resolve } from 'path'

const projectRoot = process.env.PROJECT_ROOT || import.meta.dirname

// https://vite.dev/config/
//
// The GitHub Spark runtime plugin is intentionally not used: it emitted a
// 1.6 MB deploy proxy into dist/ (shipped in the npm package) and, in dev,
// proxied /_spark/* to the GitHub API with $GITHUB_TOKEN attached — neither
// belongs in a secret manager.
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    createIconImportProxy() as PluginOption,
  ],
  resolve: {
    alias: {
      '@': resolve(projectRoot, 'src')
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  // `npm run dev` (port 5173): the UI talks to the API started with `npm run server:dev`.
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:5000', changeOrigin: true },
    },
  },
});

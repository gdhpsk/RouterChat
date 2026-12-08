import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const input: Record<string, string> = { main: `${root}index.html` };
// the quick-ask window entry exists only after P07 lands
if (existsSync(`${root}src/quick/main.tsx`)) input.quick = `${root}quick.html`;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  worker: { format: "es" },
  build: {
    target: "chrome120",
    cssCodeSplit: true,
    manifest: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input,
      output: { manualChunks: { react: ["react", "react-dom", "react/jsx-runtime"] } },
    },
  },
});

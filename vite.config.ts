// 観戦画面（React + Vite）のビルド。出力は dist/ で、Worker が静的アセットとして配る（wrangler.jsonc の assets）
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true },
  // 手元の開発では、API と MCP を wrangler dev（8787）へ渡す
  server: {
    proxy: {
      "/api": "http://localhost:8787",
      "/mcp": "http://localhost:8787",
    },
  },
});

// 観戦画面の部品のテスト（happy-dom）。Worker のテストは vitest.config.ts（Workers のランタイム上）
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "happy-dom",
    passWithNoTests: true,
    include: ["web/**/*.test.{ts,tsx}"],
  },
});

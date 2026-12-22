// 観戦画面の部品のテスト（happy-dom）。Worker のテストは vitest.config.ts（Workers のランタイム上）
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "happy-dom",
    passWithNoTests: true,
    // 形式検証のテストは画面を何百回も描く。CI ではふだん 8〜17 秒で、遅い回は 20 秒を超えたので余裕を持たせる
    testTimeout: 60_000,
    include: ["web/**/*.test.{ts,tsx}"],
  },
});

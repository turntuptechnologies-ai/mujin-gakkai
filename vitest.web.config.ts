// 観戦画面の部品のテスト（happy-dom）。Worker のテストは vitest.config.ts（Workers のランタイム上）
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "happy-dom",
    passWithNoTests: true,
    // 形式検証のテストは画面を何百回も描くので、既定の 5 秒では足りないことがある
    testTimeout: 20_000,
    include: ["web/**/*.test.{ts,tsx}"],
  },
});

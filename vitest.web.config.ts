// 観戦画面の部品のテスト（happy-dom）。Worker のテストは vitest.config.ts（Workers のランタイム上）
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "happy-dom",
    passWithNoTests: true,
    // 形式検証のテストは画面を何百回も描く。ふだんは 8〜20 秒だが、機械が混んでいると（ほかの検査と重なると）
    // 60 秒を超えた（#114）。上限は「止まったまま」を見つけるためのもので、遅さでは落とさない
    testTimeout: 300_000,
    include: ["web/**/*.test.{ts,tsx}"],
  },
});

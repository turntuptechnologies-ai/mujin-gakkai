import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          // テストでは Turnstile への問い合わせを差し替えるので、値は何でもよい
          TURNSTILE_SECRET_KEY: "test-secret",
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    // 既定の 5 秒では、機械が混んでいるとき（ほかの検査と重なるとき）に、ふつうのテストが時間切れになる（#114）。
    // 上限は「止まったまま」を見つけるためのもので、遅さでは落とさない。重いテストは、それぞれが長い上限を持つ
    testTimeout: 30_000,
    // 画面の部品のテスト（web/）は happy-dom で別に走らせる（vitest.web.config.ts）
    exclude: [...configDefaults.exclude, "web/**"],
  },
});

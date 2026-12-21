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
    // 画面の部品のテスト（web/）は happy-dom で別に走らせる（vitest.web.config.ts）
    exclude: [...configDefaults.exclude, "web/**"],
  },
});

import { defineConfig } from "vitest/config";

// mac-a では Unity の Worker と並んで走るため、Miniflare の起動が既定の 10 秒を超えることがある
export default defineConfig({
  // CI の並列度は従来どおり test:verify の環境変数に任せ、手元だけ絞る
  test: { hookTimeout: 60_000, testTimeout: 30_000, maxWorkers: process.env.CI ? undefined : 2 },
});

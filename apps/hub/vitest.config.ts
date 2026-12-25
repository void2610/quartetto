import { defineConfig } from "vitest/config";

// mac-a では Unity の Worker と並んで走るため、Miniflare の起動が既定の 10 秒を超えることがある
export default defineConfig({
  test: { hookTimeout: 60_000, testTimeout: 30_000, maxWorkers: 2 },
});

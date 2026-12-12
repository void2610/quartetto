import { defineConfig } from "vitest/config";

// flow.test.ts は claude plugin test 用 (claude-code/testing) なので vitest から外す
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], setupFiles: ["test/setup.ts"] },
});

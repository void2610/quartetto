// Vitest の設定。画面の部品は @testing-library/react で jsdom 上で確かめる
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// 時刻の表示は端末の時刻に従うので、期待値をそろえる
process.env.TZ = "Asia/Tokyo";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./test/setup.ts"],
  },
});

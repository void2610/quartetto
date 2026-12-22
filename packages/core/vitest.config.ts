import { defineConfig } from "vitest/config";

// 時刻の表示は端末の時刻に従うので、期待値をそろえる
process.env.TZ = "Asia/Tokyo";

export default defineConfig({});

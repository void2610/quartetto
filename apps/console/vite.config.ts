// Vite のビルド (CN-09)。出力は wrangler の assets の directory (public)
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "public",
    emptyOutDir: true,
  },
});

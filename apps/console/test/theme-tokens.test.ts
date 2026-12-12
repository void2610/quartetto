import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const files = [
  "../src/styles.css",
  "../../../docs/design/console/Resources.dc.html",
  "../../../docs/design/console/ResourceSettings.dc.html",
].map((rel) => fileURLToPath(new URL(rel, import.meta.url)));

function block(text: string, pattern: RegExp): string {
  const m = pattern.exec(text);
  if (!m) throw new Error(`色の塊が見つからない: ${pattern}`);
  const start = m.index + m[0].length;
  return text.slice(start, text.indexOf("}", start));
}

function bgTokens(body: string): [string, string][] {
  return [...body.matchAll(/(--(?:[a-z0-9-]+-)?bg)\s*:\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [
    m[1] as string,
    m[2] as string,
  ]);
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// 同じ役割の札の地は出し方をそろえるので、1 色だけ逆の明るさにすると目立つ
describe("テーマの地の色", () => {
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const name = file.split("/").slice(-1)[0];
    const light = bgTokens(block(text, /^:root\s*\{/m));
    const dark = bgTokens(block(text, /@media \(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{/));

    it(`${name} の明るい表示の地はどれも明るい`, () => {
      expect(light.length).toBeGreaterThan(0);
      for (const [token, hex] of light)
        expect([token, hex, luminance(hex) > 0.6]).toEqual([token, hex, true]);
    });

    it(`${name} の暗い表示の地はどれも暗い`, () => {
      expect(dark.length).toBeGreaterThan(0);
      for (const [token, hex] of dark)
        expect([token, hex, luminance(hex) < 0.1]).toEqual([token, hex, true]);
    });
  }
});

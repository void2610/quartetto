import { describe, expect, it } from "vitest";
import { decodeBase64Utf8, encodeBase64Utf8 } from "../src/base64.js";

const SAMPLES = ["", "a", "ab", "abc", "MEMORY.md の控え", "絵文字 🎮🪴 と改行\n- 行\n", "é ß ñ"];

describe("Buffer を使わない base64", () => {
  it("Node の Buffer と同じ base64 を作る", () => {
    for (const s of SAMPLES)
      expect(encodeBase64Utf8(s)).toBe(Buffer.from(s, "utf8").toString("base64"));
  });

  it("Mac の base64 が折り返した出力も元の文字列に戻す", () => {
    for (const s of SAMPLES) {
      const wrapped = Buffer.from(s, "utf8")
        .toString("base64")
        .replace(/(.{4})/g, "$1\n");
      expect(decodeBase64Utf8(wrapped)).toBe(s);
    }
  });
});

import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isMuseMemoryPath,
  museMemoryBaselinePath,
  updateMuseMemoryBaseline,
} from "../src/files.js";

describe("MEMORY.md の控え (files put)", () => {
  it("控えの場所はプロファイルの親の下の muse-memory/MEMORY.md", () => {
    expect(museMemoryBaselinePath("/home/x/.local/share/qt-muse/profile")).toBe(
      "/home/x/.local/share/qt-muse/muse-memory/MEMORY.md",
    );
    expect(isMuseMemoryPath("/MEMORY.md")).toBe(true);
    expect(isMuseMemoryPath("~/MEMORY.md")).toBe(true);
    expect(isMuseMemoryPath("/other.md")).toBe(false);
  });

  it("put --path /MEMORY.md の後に控えが put した中身と一致する", () => {
    const root = mkdtempSync(join(tmpdir(), "qt-muse-memory-"));
    const profile = join(root, "profile");
    const content = Buffer.from("# MEMORY.md\n新しい中身\n", "utf8");
    expect(updateMuseMemoryBaseline(profile, "/MEMORY.md", content)).toBe(true);
    expect(readFileSync(museMemoryBaselinePath(profile), "utf8")).toBe(content.toString("utf8"));
  });

  it("ほかのパスの put では控えが変わらない", () => {
    const root = mkdtempSync(join(tmpdir(), "qt-muse-memory-"));
    const profile = join(root, "profile");
    expect(updateMuseMemoryBaseline(profile, "/MEMORY.md", "元の控え")).toBe(true);
    expect(updateMuseMemoryBaseline(profile, "/other.md", "別のファイル")).toBe(false);
    expect(readFileSync(museMemoryBaselinePath(profile), "utf8")).toBe("元の控え");
    const fresh = join(root, "fresh", "profile");
    expect(updateMuseMemoryBaseline(fresh, "/x.txt", "x")).toBe(false);
    expect(existsSync(museMemoryBaselinePath(fresh))).toBe(false);
  });
});

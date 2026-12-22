import { describe, expect, it } from "vitest";
import {
  HUMAN_ARTIFACT_KINDS,
  artifactGroupOf,
  artifactOwnTitle,
  isArtifactGroup,
} from "../src/pure/artifact-view.js";

describe("成果物のまとまり", () => {
  it("レポートは doc・url・file・video・image、PR は pr、コミットは commit。機械の記録はどれにも入らない", () => {
    expect(artifactGroupOf("doc")).toBe("report");
    expect(artifactGroupOf("video")).toBe("report");
    expect(artifactGroupOf("image")).toBe("report");
    expect(artifactGroupOf("url")).toBe("report");
    expect(artifactGroupOf("file")).toBe("report");
    expect(artifactGroupOf("pr")).toBe("pr");
    expect(artifactGroupOf("commit")).toBe("commit");
    for (const kind of ["verify_check", "organizer_run", "dreaming_proposal"]) {
      expect(artifactGroupOf(kind)).toBeNull();
      expect(HUMAN_ARTIFACT_KINDS).not.toContain(kind);
    }
    expect(isArtifactGroup("pr")).toBe(true);
    expect(isArtifactGroup("verify_check")).toBe(false);
  });
});

describe("成果物の題", () => {
  it("data の title が無ければ message の最初の行を題にする", () => {
    expect(artifactOwnTitle({ title: "題" })).toBe("題");
    expect(artifactOwnTitle({ message: "\nfix: 直す\n\n本文" })).toBe("fix: 直す");
    expect(artifactOwnTitle({ summary: "要約" })).toBeNull();
    expect(artifactOwnTitle(null)).toBeNull();
  });
});

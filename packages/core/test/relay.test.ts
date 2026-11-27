import { describe, expect, it } from "vitest";
import {
  RELAY_FRAME_CLOSE,
  RELAY_FRAME_DATA,
  RELAY_FRAME_OPEN,
  decodeRelayFrame,
  encodeRelayFrame,
  generateStreamId,
  isValidStreamId,
} from "../src/pure/relay.js";

describe("中継フレーム (RL-01)", () => {
  it("stream ID は32桁の小文字16進", () => {
    const id = generateStreamId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(isValidStreamId(id)).toBe(true);
    expect(isValidStreamId("XYZ")).toBe(false);
    expect(isValidStreamId("A".repeat(32))).toBe(false);
  });

  it("DATA フレームを往復できる", () => {
    const id = generateStreamId();
    const payload = new TextEncoder().encode("hello ssh");
    const frame = encodeRelayFrame(RELAY_FRAME_DATA, id, payload);
    expect(frame[0]).toBe(RELAY_FRAME_DATA);
    expect(frame.length).toBe(17 + payload.length);
    const decoded = decodeRelayFrame(frame);
    expect(decoded?.type).toBe(RELAY_FRAME_DATA);
    expect(decoded?.streamId).toBe(id);
    expect(new TextDecoder().decode(decoded?.payload)).toBe("hello ssh");
  });

  it("OPEN / CLOSE は中身なしでも往復できる", () => {
    const id = generateStreamId();
    expect(decodeRelayFrame(encodeRelayFrame(RELAY_FRAME_OPEN, id))?.type).toBe(RELAY_FRAME_OPEN);
    expect(decodeRelayFrame(encodeRelayFrame(RELAY_FRAME_CLOSE, id))?.type).toBe(RELAY_FRAME_CLOSE);
  });

  it("短いフレームと未知の種類は null", () => {
    expect(decodeRelayFrame(new Uint8Array(3))).toBeNull();
    const bad = encodeRelayFrame(RELAY_FRAME_DATA, generateStreamId());
    bad[0] = 99;
    expect(decodeRelayFrame(bad)).toBeNull();
  });
});

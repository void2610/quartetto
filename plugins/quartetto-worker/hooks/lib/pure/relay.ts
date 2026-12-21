// SSH 中継のフレーム形式 (6.13, RL-01)。Hub (RelayHub) と relay-agent と qt-relay で共有する。
// バイナリ: 先頭1バイトが種類、続く16バイトが stream ID (16進文字列を解いた生バイト)、残りが中身。
// HTTP 上では stream ID は32桁の小文字16進文字列で表す。

export const RELAY_FRAME_OPEN = 1;
export const RELAY_FRAME_DATA = 2;
export const RELAY_FRAME_CLOSE = 3;

export type RelayFrameType =
  | typeof RELAY_FRAME_OPEN
  | typeof RELAY_FRAME_DATA
  | typeof RELAY_FRAME_CLOSE;

const RELAY_FRAME_TYPES: readonly number[] = [
  RELAY_FRAME_OPEN,
  RELAY_FRAME_DATA,
  RELAY_FRAME_CLOSE,
];

export const RELAY_FRAME_HEADER_BYTES = 17; // 種類1バイト + stream ID 16バイト

const STREAM_ID_RE = /^[0-9a-f]{32}$/;

export function isValidStreamId(value: string): boolean {
  return STREAM_ID_RE.test(value);
}

/** stream の ID を生成する (32桁の小文字16進。crypto.randomUUID 由来) */
export function generateStreamId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function streamIdToBytes(streamId: string): Uint8Array {
  if (!isValidStreamId(streamId)) throw new Error(`stream ID の形式が違います: ${streamId}`);
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = Number.parseInt(streamId.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function streamIdFromBytes(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function encodeRelayFrame(
  type: RelayFrameType,
  streamId: string,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const frame = new Uint8Array(RELAY_FRAME_HEADER_BYTES + payload.length);
  frame[0] = type;
  frame.set(streamIdToBytes(streamId), 1);
  frame.set(payload, RELAY_FRAME_HEADER_BYTES);
  return frame;
}

export interface DecodedRelayFrame {
  type: RelayFrameType;
  streamId: string;
  payload: Uint8Array;
}

/** フレームを読む。形式が違うものは null (中継は壊れたフレームを黙って捨てる) */
export function decodeRelayFrame(frame: Uint8Array): DecodedRelayFrame | null {
  if (frame.length < RELAY_FRAME_HEADER_BYTES) return null;
  const type = frame[0];
  if (type === undefined || !RELAY_FRAME_TYPES.includes(type)) return null;
  return {
    type: type as RelayFrameType,
    streamId: streamIdFromBytes(frame.subarray(1, RELAY_FRAME_HEADER_BYTES)),
    payload: frame.subarray(RELAY_FRAME_HEADER_BYTES),
  };
}

/** agent の config から中継名を引く。relay_host が無ければ ssh_host のホスト部 (ssh://ユーザー@ホスト:ポート の形も解く) */
export function relayHostOf(config: Record<string, unknown>): string | null {
  if (typeof config.relay_host === "string" && config.relay_host) return config.relay_host;
  const ssh = config.ssh_host;
  if (typeof ssh !== "string" || !ssh) return null;
  const host = ssh
    .replace(/^ssh:\/\//, "")
    .replace(/^[^@/]*@/, "")
    .replace(/[:/].*$/, "");
  return host || null;
}

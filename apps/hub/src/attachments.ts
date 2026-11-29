// console_attachments の共通処理 (CN-26 と Conductor からの画像)。
// 持ち主は message / reply / agenda のいずれかで、実体は D1 に置く。
import { generateId } from "@quartetto/core";
import {
  type ConsoleAttachmentData,
  type ConsoleAttachmentMeta,
  MAX_ATTACHMENT_BYTES,
} from "@quartetto/core/pure/console";
import { ApiError } from "./errors.js";

export type AttachmentOwnerKind = "message" | "reply" | "agenda";

export interface ConsoleAttachmentRow {
  id: string;
  message_id: string;
  mime: string;
  size: number;
  data?: ArrayBuffer;
  created_at: string;
  owner_kind?: string | null;
  owner_id?: string | null;
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function decodeAttachments(
  inputs: { mime: string; data_base64: string }[] | undefined,
): { mime: string; bytes: Uint8Array }[] {
  const decoded = (inputs ?? []).map((a) => ({
    mime: a.mime,
    bytes: base64ToBytes(a.data_base64),
  }));
  for (const a of decoded) {
    if (a.bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new ApiError("payload_too_large", "添付が 1.5MB を超えています", {
        size: a.bytes.length,
      });
    }
  }
  return decoded;
}

export async function insertAttachments(
  db: D1Database,
  ownerKind: AttachmentOwnerKind,
  ownerId: string,
  decoded: { mime: string; bytes: Uint8Array }[],
  ts: string,
): Promise<ConsoleAttachmentMeta[]> {
  const metas: ConsoleAttachmentMeta[] = [];
  for (const a of decoded) {
    const attId = generateId("attachment");
    await db
      .prepare(
        "INSERT INTO console_attachments (id, message_id, mime, size, data, created_at, owner_kind, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(attId, ownerId, a.mime, a.bytes.length, a.bytes, ts, ownerKind, ownerId)
      .run();
    metas.push({ id: attId, mime: a.mime, size: a.bytes.length });
  }
  return metas;
}

export async function attachmentMetasFor(
  db: D1Database,
  ownerIds: string[],
): Promise<Map<string, ConsoleAttachmentMeta[]>> {
  const out = new Map<string, ConsoleAttachmentMeta[]>();
  if (ownerIds.length === 0) return out;
  const placeholders = ownerIds.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT id, message_id, mime, size, owner_id FROM console_attachments WHERE owner_id IN (${placeholders}) OR message_id IN (${placeholders}) ORDER BY created_at ASC`,
    )
    .bind(...ownerIds, ...ownerIds)
    .all<ConsoleAttachmentRow>();
  for (const r of results) {
    const key = r.owner_id ?? r.message_id;
    const list = out.get(key) ?? [];
    if (list.some((x) => x.id === r.id)) continue;
    list.push({ id: r.id, mime: r.mime, size: r.size });
    out.set(key, list);
  }
  return out;
}

export async function getConsoleAttachment(
  db: D1Database,
  id: string,
): Promise<ConsoleAttachmentData | null> {
  const row = await db
    .prepare("SELECT * FROM console_attachments WHERE id = ?")
    .bind(id)
    .first<ConsoleAttachmentRow>();
  if (!row?.data) return null;
  return {
    id: row.id,
    mime: row.mime,
    size: row.size,
    data_base64: bytesToBase64(new Uint8Array(row.data)),
  };
}

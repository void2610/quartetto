import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CONNECTION_INVITATION_TTL_MS,
  MAX_DEPLOYMENT_INVITATIONS,
  connectionUrl,
} from "@quartetto/core/pure/connection";
import { isSlug } from "@quartetto/core/pure/ids";
import { roleOf, writePrivate } from "./profile.js";

export function prepareInvitations(hub: string, directory: string, targets: string[]) {
  const hub_url = connectionUrl(hub);
  if (
    !targets.length ||
    targets.length > MAX_DEPLOYMENT_INVITATIONS ||
    new Set(targets).size !== targets.length
  )
    throw new Error(`端末と用途の組を重複なく 1〜${MAX_DEPLOYMENT_INVITATIONS} 件指定してください`);
  const devices = targets.map((target) => {
    const [device, requested, ...extra] = target.split("/");
    if (!device || !isSlug(device) || extra.length)
      throw new Error("端末名/用途 の形式で指定してください");
    return { device, role: roleOf(requested) };
  });
  const created_at = new Date().toISOString();
  const invitation_expires_at = new Date(
    Date.parse(created_at) + CONNECTION_INVITATION_TTL_MS,
  ).toISOString();
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch {
    throw new Error("招待の保存先には新規作成できるフォルダを指定してください");
  }
  try {
    const items = devices.map(({ device, role }) => {
      const id = `dev_${randomBytes(8).toString("hex")}`;
      const invitation = `qti_${randomBytes(32).toString("hex")}`;
      writePrivate(
        join(directory, `${device}-${role}.invite`),
        `${JSON.stringify({ hub_url, id, device, role, invitation, invitation_expires_at })}\n`,
      );
      return {
        id,
        device,
        role,
        invitation_hash: createHash("sha256").update(invitation).digest("hex"),
      };
    });
    writePrivate(
      join(directory, "hashes.json"),
      `${JSON.stringify({ hub_url, created_at, items })}\n`,
    );
  } catch (err) {
    rmSync(directory, { recursive: true, force: true });
    throw err;
  }
  return `招待を ${devices.length} 件保存しました。デプロイ用の hashes.json を登録すると ${invitation_expires_at} まで引き換えられます`;
}

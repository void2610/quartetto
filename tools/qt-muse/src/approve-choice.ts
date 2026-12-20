// 手動の承認では表に無い求めで「このサイトで常に許可」を押さないため、候補は押す直前の本文で決める
import { autoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { SELECTORS } from "./selectors.js";

export interface ApproveButtonCandidate {
  part: string;
  exact: boolean;
}

/** すべての種類を許可する。今回の Worker のために、別の作業にまで許可を残さずに済む候補を先に探す。 */
export const bypassCandidates: readonly ApproveButtonCandidate[] = [
  "Allow for this task",
  "Allow this task",
  "このタスクに許可する",
  ...SELECTORS.approvalNameParts,
  "今回のみ許可",
  "Allow Once",
  ...SELECTORS.approvalExactNames,
  "Approve",
  // サイト単位・恒久の許可以外に肯定ボタンがないカードでも作業は止めない。
  ...SELECTORS.approvalSiteExactNames,
  "常に許可",
  "常に許可する",
  "このサイトで常に許可する",
  "Always allow on this site",
  "Always allow",
  "Always Allow",
  "Allow always",
].map((part) => ({ part, exact: true }));

export function manualApproveCandidates(
  cardText: string | null,
): readonly ApproveButtonCandidate[] {
  const approval = autoPermissionApproval(cardText);
  if (approval) return [{ part: approval.button, exact: true }];
  return [
    ...SELECTORS.approvalNameParts.map((part) => ({ part, exact: false })),
    ...SELECTORS.approvalExactNames.map((part) => ({ part, exact: true })),
  ];
}

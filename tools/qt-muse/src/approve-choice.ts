// 手動の approve (qt-muse approve) で押すボタンの候補を、押す直前の
// カード本文から決める。自動で押してよい表 (permission-approval.ts) に合えば、
// 自動承認と同じく表のボタン (「このサイトで常に許可」) だけを候補にする。
// 合わなければいまどおり一度だけの許可の候補を返す (表に無い求めで
// 「このサイトで常に許可」を押さない)。
import { autoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { SELECTORS } from "./selectors.js";

export interface ApproveButtonCandidate {
  part: string;
  exact: boolean;
}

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

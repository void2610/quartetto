// 手動の承認では表に無い求めで「このサイトで常に許可」を押さないため、候補は押す直前の本文で決める
import { autoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { SELECTORS } from "./selectors.js";

export interface ApproveButtonCandidate {
  part: string;
  exact: boolean;
}

/** Worker は許可の内容を問わず、画面で選べる最も長い許可を優先する。 */
export const bypassCandidates: readonly ApproveButtonCandidate[] = [
  ...SELECTORS.approvalSiteExactNames,
  "常に許可",
  "Always allow on this site",
  "Always allow",
  "Allow for this task",
  ...SELECTORS.approvalNameParts,
  ...SELECTORS.approvalExactNames,
  "Approve",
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

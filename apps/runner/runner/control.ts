type Control = "close" | "cancel" | "interrupt" | null | undefined;

/** close を受けた Worker を、今の観測で止めて片付けてよいか */
export function closeStopsWorker(input: {
  control: Control;
  cancelled: boolean;
  exit: number | null | undefined;
  thread: boolean;
  state: string;
}) {
  if (input.control !== "close" || input.cancelled) return false;
  if (input.state !== "needs_input" && input.state !== "usage_limited") return false;
  // 会話の Worker はプロセスの終了記録を持たないため、入力待ちの観測だけで閉じる
  return input.thread || typeof input.exit === "number";
}

/** 追加指示の未完了を理由に保留を返すか。依頼元が止めた作業は指示の確認より停止を先に進める */
export function instructionHolds(input: { control: Control; cancelled: boolean }) {
  return !input.cancelled && input.control !== "close" && input.control !== "cancel";
}

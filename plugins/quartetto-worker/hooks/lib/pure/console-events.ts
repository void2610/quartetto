/** 手を止めた Worker の報告が済み以外 (needs_input・blocked) なら、完了ではなく返事待ちとして見せる */
export function shownWorkerState(state: string, reportStatus: string | null | undefined): string {
  if (state === "finished" && reportStatus && reportStatus !== "done") return "needs_input";
  return state;
}

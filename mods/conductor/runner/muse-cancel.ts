import type { AgentAdapter } from "@quartetto/core/pure/worker";

type CancelResult = Awaited<ReturnType<AgentAdapter["cancel"]>>;

export async function requestThreadCancel(cancel: () => Promise<CancelResult>, label: string) {
  const stop = await cancel();
  if (stop === "not_clicked")
    return {
      requested: false,
      clickAcknowledged: false,
      reason: "対象の停止ボタンを確認できず、押さずに再確認しています",
    };
  return {
    requested: true,
    clickAcknowledged: stop === "clicked",
    reason:
      stop === "unconfirmed"
        ? `${label} の停止結果を再送せず確認しています`
        : `${label} の停止を確認しています`,
  };
}

// Called only after the Runner has matched the local owner, Hub lease and exact
// thread. The underlying Muse cancel command also verifies the receipt and URL.
export async function observeOwnedThread<T>(
  observe: () => Promise<T>,
  explicitMuseCancel: (() => Promise<void>) | undefined,
): Promise<T | null> {
  // A transport failure is not proof that the task has stopped. Only an
  // explicit cancel may be attempted without a successful observation.
  try {
    return await observe();
  } catch (error) {
    if (!explicitMuseCancel) throw error;
    await explicitMuseCancel();
    return null;
  }
}

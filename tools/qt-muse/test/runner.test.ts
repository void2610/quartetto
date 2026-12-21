import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MuseNotSent, isMuseThread } from "@quartetto/core/pure/muse-run";
import { errors } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";
import { LockTimeoutError, acquireLock } from "../src/lock.js";
import {
  MissingMuseReceiptError,
  RUNNER_STATUS_BUDGET_MS,
  permissionDigest,
  permissionMismatch,
  runMuseDecision,
  runMuseRequest,
} from "../src/runner.js";
import { BeforeMuseSend } from "../src/submit.js";

const owner = { lease_id: "lse_0123456789abcdef", task_id: "tsk_0123456789abcdef" };
const goal = `QT-LEASE: ${owner.lease_id}\nQT-TASK: ${owner.task_id}\n非公開の依頼本文`;
const url = "https://muse.ai/thread/abc-01";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "muse-"));
  dirs.push(dir);
  const driver = {
    submit: vi.fn().mockResolvedValue({ state: "running", task_url: url }),
    status: vi.fn().mockResolvedValue({ state: "running" }),
    cancel: vi.fn(),
    history: vi.fn(),
    reply: vi.fn(),
    archive: vi.fn(),
    restart: vi.fn().mockResolvedValue({ state: "restarted", stopped: 0, sign_in: "signed_in" }),
  };
  const run = (args: string[], override: Record<string, unknown> = {}) =>
    runMuseRequest(driver, JSON.stringify({ ...owner, args, ...override }), dir);
  return { dir, driver, run, receipt: join(dir, `${owner.lease_id}.json`) };
}

it("起動応答を取り直しても同じサイドチャットを返し本文を記録しない", async () => {
  const { driver, run, receipt } = setup();
  await expect(run(["submit", "--goal", goal])).resolves.toMatchObject({ task_url: url });
  expect(statSync(receipt).mode & 0o777).toBe(0o600);
  expect(readFileSync(receipt, "utf8")).not.toContain("非公開");
  await expect(run(["lookup"])).resolves.toEqual({ task_url: url });
  await expect(run(["submit", "--goal", goal])).resolves.toMatchObject({ task_url: url });
  await expect(run(["submit", "--goal", `${goal}変更`])).rejects.toThrow("指示書");
  expect(driver.submit).toHaveBeenCalledOnce();
  await run([
    "status",
    "--task",
    url,
    "--lease-id",
    owner.lease_id,
    "--task-id",
    owner.task_id,
    "--identity-token",
    "repo",
  ]);
  expect(driver.status).toHaveBeenCalledWith(url, owner, ["repo"], RUNNER_STATUS_BUDGET_MS, "poll");
  await run(["reply", "--task", url, "--text", "別の条件"]);
  expect(driver.reply).toHaveBeenCalledWith(url, "別の条件");
  for (const action of ["history", "cancel", "archive"] as const) {
    await run([action, "--task", url]);
    expect(driver[action]).toHaveBeenCalledWith(url);
  }
});

it("送信の成否が分からないときは依頼を増やさない", async () => {
  const { driver, run } = setup();
  driver.submit.mockRejectedValue(new Error("通信中断"));
  await expect(run(["submit", "--goal", goal])).rejects.toThrow("通信中断");
  await expect(run(["submit", "--goal", goal])).rejects.toThrow("保留");
  await expect(run(["lookup"])).rejects.toThrow("保留");
  expect(driver.submit).toHaveBeenCalledOnce();
});

it("別の作業の操作、権限の承認、任意の引数、メインチャットを受け付けない", async () => {
  const { driver, run } = setup();
  for (const input of [
    "https://muse.ai/",
    "https://muse.ai/thread/x?y",
    "https://other/thread/x",
    "https://muse.ai/thread/../etc",
    "https://muse.ai/thread/x\n",
    "https://muse.ai/thread/new",
    "https://muse.ai/thread/NEW/",
  ])
    expect(isMuseThread(input)).toBe(false);
  await expect(run(["submit", "--goal", goal], { lease_id: "../fake" })).rejects.toThrow();
  await expect(run(["submit", "--goal", "no"])).rejects.toThrow("指示書");
  await run(["submit", "--goal", goal]);
  await expect(run(["lookup"], { task_id: "tsk_123456789abcdef0" })).rejects.toThrow("一致");
  for (const args of [
    ["approve", "--task", url],
    ["deny", "--task", url],
    ["api", "GET", "/"],
    ["history", "--task", url, "--dir", "/tmp"],
    ["cancel", "--task", `${url}1`],
    ["status", "--task", url, "--lease-id", "other", "--task-id", owner.task_id],
    ["reply", "--task", url, "--text", "ok", "--extra", "2"],
    ["files", "--task", url],
  ])
    await expect(run(args)).rejects.toThrow();
  for (const action of ["history", "status", "cancel", "reply", "archive"] as const)
    expect(driver[action]).not.toHaveBeenCalled();
});

it("承認と拒否は Runner からだけ受け付け、操作直前の内容を照合する", async () => {
  const { dir, driver, run } = setup();
  const choice = { approve: vi.fn(), deny: vi.fn() };
  await run(["submit", "--goal", goal]);
  const text = "確認が必要な操作";
  driver.status.mockResolvedValue({ state: "needs_approval", permission_request: text });
  const args = ["status", "--task", url, "--lease-id", owner.lease_id, "--task-id", owner.task_id];
  const card = permissionDigest(text);
  expect(await run(args)).toMatchObject({
    permission_digest: card,
    approval_evidence: "text_only",
  });
  // 同じ本文の別カード・ボタンの外見・未検証のフィールドは固有の要求を証明しない。
  driver.status.mockResolvedValue({
    state: "needs_approval",
    permission_request: text,
    ...{ approval_evidence: "exact_provider_scope" },
  });
  expect(await run(args)).toMatchObject({
    permission_digest: card,
    approval_evidence: "text_only",
  });
  await expect(run(["decision", "--task", url])).rejects.toThrow();
  const options = {
    "lease-id": owner.lease_id,
    "task-id": owner.task_id,
    task: url,
    card,
    choice: "approve",
  };
  await expect(runMuseDecision(choice, { ...options, task: `${url}-2` }, dir)).rejects.toThrow(
    "操作先",
  );
  await expect(runMuseDecision(choice, { ...options, card: "" }, dir)).rejects.toThrow("許可");
  expect(choice.approve).not.toHaveBeenCalled();
  await runMuseDecision(choice, options, dir);
  await runMuseDecision(choice, { ...options, choice: "deny" }, dir);
  expect(choice.approve).toHaveBeenCalledWith(url, owner.lease_id, card);
  expect(choice.deny).toHaveBeenCalledWith(url, card);
  expect(permissionMismatch(card, "別の操作")).toContain("変わって");
  expect(permissionMismatch(card, null)).toContain("変わって");
  expect(permissionMismatch(card, text)).toBeNull();
});

it("既存のブラウザ操作を止めず、Runner の照会だけを速く使用中にする", async () => {
  const { dir, driver, run } = setup();
  const path = join(dir, "profile.lock");
  await run(["submit", "--goal", goal]);
  const lock = await acquireLock(path);
  const locked = (args: string[], override = {}) =>
    runMuseRequest(driver, JSON.stringify({ ...owner, args, ...override }), dir, path);
  const priorLock = readFileSync(path, "utf8");
  const status = [
    "status",
    "--task",
    url,
    "--lease-id",
    owner.lease_id,
    "--task-id",
    owner.task_id,
  ];
  try {
    vi.useFakeTimers();
    await expect(locked(["lookup"])).resolves.toEqual({ task_url: url });
    await expect(locked(["lookup"], { task_id: "tsk_123456789abcdef0" })).rejects.toThrow("一致");
    const blockedStatus = expect(locked(status)).rejects.toBeInstanceOf(LockTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await blockedStatus;
    const cancel = locked(["cancel", "--task", url]);
    const invalid = expect(locked(["lookup", "--extra"])).rejects.toThrow("操作先");
    const forbidden = expect(locked(["approve", "--task", url])).rejects.toThrow("依頼できない");
    await vi.advanceTimersByTimeAsync(500);
    expect(driver.status).not.toHaveBeenCalled();
    expect(driver.cancel).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe(priorLock);
    lock.release();
    // Only the actual owner released it; the waiting cancel retains its normal path.
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(500);
    await Promise.all([cancel, invalid, forbidden]);
    expect(driver.cancel).toHaveBeenCalledExactlyOnceWith(url);
  } finally {
    vi.useRealTimers();
    lock.release();
  }
});

it("状態の時間切れが停止済みを意味せず、ブラウザ処理が戻るまでロックを離さない", async () => {
  const { dir, driver, run } = setup();
  await run(["submit", "--goal", goal]);
  const path = join(dir, "profile.lock");
  let finish!: () => void;
  const closing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  driver.status.mockImplementationOnce(async () => {
    entered();
    await closing;
    throw new errors.TimeoutError("navigation timed out");
  });
  const args = ["status", "--task", url, "--lease-id", owner.lease_id, "--task-id", owner.task_id];
  const running = runMuseRequest(driver, JSON.stringify({ ...owner, args }), dir, path);
  try {
    await started;
    await expect(acquireLock(path, { timeoutMs: 0 })).rejects.toBeInstanceOf(LockTimeoutError);
    expect(driver.cancel).not.toHaveBeenCalled();
  } finally {
    finish();
  }
  await expect(running).resolves.toEqual({ state: "busy", observation_timed_out: true });
  const next = await acquireLock(path, { timeoutMs: 0 });
  next.release();
});

it("短い停止待ちでも同じ受領記録と対象 URL を要求し、ロック保持者には触らない", async () => {
  const { dir, driver, run } = setup();
  await run(["submit", "--goal", goal]);
  const path = join(dir, "profile.lock");
  const holder = await acquireLock(path);
  const request = (target: string) =>
    runMuseRequest(
      driver,
      JSON.stringify({ ...owner, args: ["cancel", "--task", target, "--short-profile-lock"] }),
      dir,
      path,
    );
  try {
    vi.useFakeTimers();
    const blocked = expect(request(url)).rejects.toBeInstanceOf(LockTimeoutError);
    await vi.advanceTimersByTimeAsync(2_000);
    await blocked;
    expect(driver.cancel).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toContain(`"pid":${process.pid}`);
    holder.release();
    await expect(request(`${url}-other`)).rejects.toThrow("操作先");
    await request(url);
    expect(driver.cancel).toHaveBeenCalledExactlyOnceWith(url);
  } finally {
    vi.useRealTimers();
    holder.release();
  }
});

it("起動記録が無ければ URL を指定してもブラウザで停止しない", async () => {
  const { driver, run } = setup();
  for (const args of [["lookup"], ["cancel", "--task", url], ["archive", "--task", url]]) {
    await expect(run(args)).rejects.toBeInstanceOf(MissingMuseReceiptError);
  }
  expect(driver.cancel).not.toHaveBeenCalled();
  expect(driver.archive).not.toHaveBeenCalled();
});

it("停止試行後の状態照会だけが普通の確認より長くロックを待つ", async () => {
  const { dir, driver, run } = setup();
  await run(["submit", "--goal", goal]);
  const path = join(dir, "profile.lock");
  const holder = await acquireLock(path);
  const args = ["status", "--task", url, "--lease-id", owner.lease_id, "--task-id", owner.task_id];
  const status = (extra: string[]) =>
    runMuseRequest(driver, JSON.stringify({ ...owner, args: [...args, ...extra] }), dir, path);
  try {
    vi.useFakeTimers();
    const ordinary = expect(status([])).rejects.toBeInstanceOf(LockTimeoutError);
    const stopRecheck = status(["--short-profile-lock"]);
    await vi.advanceTimersByTimeAsync(700);
    await ordinary;
    expect(driver.status).not.toHaveBeenCalled();
    expect(driver.cancel).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toContain(`"pid":${process.pid}`);
    holder.release();
    await vi.advanceTimersByTimeAsync(100);
    await stopRecheck;
    expect(driver.status).toHaveBeenCalledExactlyOnceWith(
      url,
      owner,
      [],
      RUNNER_STATUS_BUDGET_MS,
      "stop-recheck",
    );
    expect(driver.cancel).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    holder.release();
  }
});

it("送信前の失敗は同じ担当だけが照合できる。ブラウザを開き直したり送信したりしない", async () => {
  const { driver, run, receipt } = setup();
  driver.submit.mockRejectedValue(new BeforeMuseSend("new_side_chat"));
  await expect(run(["submit", "--goal", goal])).rejects.toBeInstanceOf(MuseNotSent);
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({
    ...owner,
    not_sent: "new_side_chat",
  });
  expect(readFileSync(receipt, "utf8")).not.toContain("非公開");
  await expect(run(["lookup"])).rejects.toMatchObject({ ...owner, reason: "new_side_chat" });
  await expect(run(["lookup"], { task_id: "tsk_1111111111111111" })).rejects.toThrow("一致");
  await expect(run(["submit", "--goal", goal])).rejects.toBeInstanceOf(MuseNotSent);
  await expect(run(["submit", "--goal", `${goal}変更`])).rejects.toThrow("指示書");
  expect(driver.submit).toHaveBeenCalledOnce();
});

it("順番待ちで送信前に時間切れになった場合も担当を確認して未送信を記録する", async () => {
  const { dir, driver, run } = setup();
  const path = join(dir, "profile.lock");
  const held = await acquireLock(path);
  try {
    vi.useFakeTimers();
    const pending = expect(
      runMuseRequest(
        driver,
        JSON.stringify({ ...owner, args: ["submit", "--goal", goal] }),
        dir,
        path,
      ),
    ).rejects.toMatchObject({ ...owner, reason: "profile_busy" });
    await vi.advanceTimersByTimeAsync(120_000);
    await pending;
    expect(driver.submit).not.toHaveBeenCalled();
    await expect(run(["lookup"])).rejects.toMatchObject({ ...owner, reason: "profile_busy" });
  } finally {
    vi.useRealTimers();
    held.release();
  }
});

it("送信操作より前に操作先が終了したときだけ未送信を確定する", async () => {
  const { run, receipt } = setup();
  const pending = { ...owner, digest: "a".repeat(64) };
  for (const fields of [
    {},
    { preparing_pid: process.pid },
    { attempted_at: 1, preparing_pid: 2097151 },
  ]) {
    writeFileSync(receipt, JSON.stringify({ ...pending, ...fields }));
    await expect(run(["lookup"])).rejects.toThrow("保留");
  }
  writeFileSync(receipt, JSON.stringify({ ...pending, preparing_pid: 2097151 }));
  await expect(run(["lookup"])).rejects.toMatchObject({ reason: "controller_stopped" });
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
    ...pending,
    not_sent: "controller_stopped",
  });
});

it("送信操作の後は未送信の例外でも再送しない。本人の指示書を確認したURLだけを記録する", async () => {
  const { driver, run, receipt, dir } = setup();
  driver.submit.mockImplementation((_text, beforeSend) => {
    beforeSend();
    throw new BeforeMuseSend("composer");
  });
  await expect(run(["submit", "--goal", goal])).rejects.not.toBeInstanceOf(MuseNotSent);
  const pending = JSON.parse(readFileSync(receipt, "utf8"));
  expect(pending.attempted_at).toBeGreaterThan(0);
  expect(pending.preparing_pid).toBeUndefined();
  const recover = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(url);
  const check = (opts = {}) =>
    runMuseRequest(
      { ...driver, recover },
      JSON.stringify({ ...owner, args: ["lookup"], ...opts }),
      dir,
      join(dir, "profile.lock"),
    );
  try {
    vi.useFakeTimers();
    await expect(check({ task_id: "tsk_123456789abcdef0" })).rejects.toThrow("一致");
    expect(recover).not.toHaveBeenCalled();
    await expect(check()).rejects.toThrow("保留");
    await expect(check()).rejects.toThrow("保留");
    expect(recover).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledWith({ ...owner, digest: pending.digest });
    await vi.advanceTimersByTimeAsync(16_000);
    await expect(check()).rejects.toThrow("保留");
    await expect(check({ args: ["lookup", "--refresh"] })).resolves.toEqual({ task_url: url });
    await expect(check()).resolves.toEqual({ task_url: url });
    await expect(run(["submit", "--goal", goal])).resolves.toMatchObject({ task_url: url });
    expect(driver.submit).toHaveBeenCalledOnce();
    expect(readFileSync(receipt, "utf8")).not.toContain("非公開");
  } finally {
    vi.useRealTimers();
  }
});

it("送信直後の仮の URL (/thread/new) を会話として記録せず、旧版の記録は照合し直す", async () => {
  const { driver, run, receipt, dir } = setup();
  driver.submit.mockImplementation(async (_text, beforeSend) => {
    beforeSend();
    return { state: "running", task_url: "https://muse.ai/thread/new" };
  });
  await expect(run(["submit", "--goal", goal])).rejects.toThrow("サイドチャット");
  const pending = JSON.parse(readFileSync(receipt, "utf8"));
  expect(pending.task_url).toBeUndefined();
  expect(pending.attempted_at).toBeGreaterThan(0);
  // 旧版が書いた /thread/new の記録は送信済み・会話未確定として扱う。
  writeFileSync(
    receipt,
    JSON.stringify({ ...owner, digest: pending.digest, task_url: "https://muse.ai/thread/new" }),
  );
  await expect(run(["lookup"])).rejects.toThrow("保留");
  await expect(run(["submit", "--goal", goal])).rejects.toThrow("保留");
  const recover = vi.fn().mockResolvedValue(url);
  await expect(
    runMuseRequest(
      { ...driver, recover },
      JSON.stringify({ ...owner, args: ["lookup"] }),
      dir,
      join(dir, "profile.lock"),
    ),
  ).resolves.toEqual({ task_url: url });
  expect(recover).toHaveBeenCalledWith({ ...owner, digest: pending.digest });
  expect(JSON.parse(readFileSync(receipt, "utf8")).task_url).toBe(url);
  expect(driver.submit).toHaveBeenCalledOnce();
});

it("lease を持たない依頼はブラウザの再起動だけを、プロファイルのロックを取って受け付ける", async () => {
  const { dir, driver } = setup();
  const path = join(dir, "profile.lock");
  await expect(
    runMuseRequest(driver, JSON.stringify({ op: "restart" }), dir, path),
  ).resolves.toEqual({ state: "restarted", stopped: 0, sign_in: "signed_in" });
  await expect(
    runMuseRequest(driver, JSON.stringify({ op: "restart", args: ["usage"] }), dir, path),
  ).rejects.toThrow("Muse の起動依頼が不正です");
  await expect(runMuseRequest(driver, JSON.stringify({ op: "usage" }), dir, path)).rejects.toThrow(
    "Muse の起動依頼が不正です",
  );
  const lock = await acquireLock(path);
  try {
    vi.useFakeTimers();
    const blocked = expect(
      runMuseRequest(driver, JSON.stringify({ op: "restart" }), dir, path),
    ).rejects.toBeInstanceOf(LockTimeoutError);
    await vi.advanceTimersByTimeAsync(121_000);
    await blocked;
  } finally {
    vi.useRealTimers();
    lock.release();
  }
  expect(driver.restart).toHaveBeenCalledTimes(1);
});

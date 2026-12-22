import { describe, expect, it } from "vitest";
import { type TaskStateEvent, foldTaskState, foldTaskStateDetail } from "../src/pure/task-state.js";

const acquired = (lease: string): TaskStateEvent => ({
  type: "lease.acquired",
  lease_id: lease,
  payload: {},
});
const released = (lease: string, reason: string): TaskStateEvent => ({
  type: "lease.released",
  lease_id: lease,
  payload: { reason },
});
const pr = (ref: string, to: string): TaskStateEvent => ({
  type: "artifact",
  lease_id: null,
  payload: { kind: "pr", ref, to },
});
const ev = (type: string, payload: Record<string, unknown> = {}): TaskStateEvent => ({
  type,
  lease_id: null,
  payload,
});

const doc = (ref = "https://example.com/report"): TaskStateEvent => ({
  type: "artifact",
  lease_id: null,
  payload: { kind: "doc", ref },
});

const worker = (lease: string, state: string): TaskStateEvent => ({
  type: "worker.status",
  lease_id: lease,
  payload: { state },
});

describe("タスクの状態機械", () => {
  it("Worker が報告して終えたら、lease が開いたままでも PR で済みかレビュー待ちに決まり、また動けば進行中に戻る", () => {
    // #428: Worker が終え PR がマージされたのに、lease が開いたままで進行中に見えていた
    expect(
      foldTaskState([
        acquired("l1"),
        worker("l1", "working"),
        pr("r#1", "open"),
        worker("l1", "finished"),
        pr("r#1", "merged"),
      ]),
    ).toBe("done");
    expect(foldTaskState([acquired("l1"), pr("r#1", "open"), worker("l1", "finished")])).toBe(
      "review",
    );
    expect(foldTaskState([acquired("l1"), worker("l1", "finished"), worker("l1", "working")])).toBe(
      "in_progress",
    );
    // 終えた後で lease を閉じても、状態は変わらない
    expect(
      foldTaskState([acquired("l1"), doc(), worker("l1", "finished"), released("l1", "closed")]),
    ).toBe("done");
  });

  it("報告が済み以外 (needs_input・blocked) で手を止めた Worker は、進行中のまま", () => {
    const paused = (lease: string, status: string): TaskStateEvent => ({
      type: "worker.status",
      lease_id: lease,
      payload: { state: "finished", report_status: status },
    });
    expect(foldTaskState([acquired("l1"), paused("l1", "needs_input")])).toBe("in_progress");
    expect(foldTaskState([acquired("l1"), pr("r#1", "open"), paused("l1", "blocked")])).toBe(
      "in_progress",
    );
    // 途中の報告の後に済みの報告が来れば完了、途中で閉じれば中断
    expect(
      foldTaskState([
        acquired("l1"),
        paused("l1", "needs_input"),
        worker("l1", "working"),
        doc(),
        paused("l1", "done"),
      ]),
    ).toBe("done");
    expect(
      foldTaskState([acquired("l1"), paused("l1", "needs_input"), released("l1", "stopped")]),
    ).toBe("interrupted");
  });

  it("出来事が無ければ未着手、Worker が付けば進行中", () => {
    expect(foldTaskState([])).toBe("open");
    expect(foldTaskState([acquired("l1")])).toBe("in_progress");
  });

  it("最後の Worker が済みで外れたら、開いた PR があればレビュー、無ければ完了", () => {
    expect(foldTaskState([acquired("l1"), pr("r#1", "open"), released("l1", "closed")])).toBe(
      "review",
    );
    expect(foldTaskState([acquired("l1"), doc(), released("l1", "closed")])).toBe("done");
    expect(foldTaskState([acquired("l1"), doc(), released("l1", "reassigned")])).toBe("done");
  });

  it("済まずに外れたら中断。ほかの Worker が残っていれば進行中のまま", () => {
    expect(foldTaskState([acquired("l1"), released("l1", "start_failed: x")])).toBe("interrupted");
    expect(foldTaskState([acquired("l1"), released("l1", "cancelled")])).toBe("interrupted");
    expect(foldTaskState([acquired("l1"), acquired("l2"), released("l1", "start_failed: x")])).toBe(
      "in_progress",
    );
  });

  it("済んだ報告の無いまま閉じた (stopped) ら、開いた PR が無ければ中断、あればレビュー", () => {
    expect(foldTaskState([acquired("l1"), released("l1", "stopped")])).toBe("interrupted");
    expect(foldTaskState([acquired("l1"), pr("r#1", "open"), released("l1", "stopped")])).toBe(
      "review",
    );
    // 閉じた PR しか無ければ中断のまま。その後に PR がマージされれば完了
    expect(foldTaskState([acquired("l1"), pr("r#1", "closed"), released("l1", "stopped")])).toBe(
      "interrupted",
    );
    expect(
      foldTaskState([
        acquired("l1"),
        pr("r#1", "open"),
        released("l1", "stopped"),
        pr("r#1", "merged"),
      ]),
    ).toBe("done");
    // 報告で済みにした後なら、閉じ方によらず済みのまま
    expect(
      foldTaskState([acquired("l1"), doc(), worker("l1", "finished"), released("l1", "stopped")]),
    ).toBe("done");
  });

  it("最後の working の後に http(s) 成果物が付いてから閉じたら (stopped)、済みと同じ扱いにする", () => {
    const commit: TaskStateEvent = {
      type: "artifact",
      lease_id: null,
      payload: { kind: "commit", ref: "https://github.com/o/r/commit/0123abcd" },
    };
    // 済み報告の後に続きを送り (working)、成果物を付けてから閉じた場合
    expect(
      foldTaskState([
        acquired("l1"),
        worker("l1", "finished"),
        worker("l1", "working"),
        commit,
        released("l1", "stopped"),
      ]),
    ).toBe("done");
    // working より前に付いた成果物だけでは、閉じても中断のまま
    expect(
      foldTaskState([acquired("l1"), commit, worker("l1", "working"), released("l1", "stopped")]),
    ).toBe("interrupted");
    // 開いた PR の成果物が付いていればレビュー
    expect(
      foldTaskState([
        acquired("l1"),
        worker("l1", "working"),
        pr("https://github.com/o/r/pull/1", "open"),
        released("l1", "stopped"),
      ]),
    ).toBe("review");
    // 取り消しで閉じたものは、成果物が付いていても中断のまま
    expect(
      foldTaskState([acquired("l1"), worker("l1", "working"), commit, released("l1", "cancelled")]),
    ).toBe("interrupted");
  });

  it("Worker が付いている間は PR が動いても進行中、外れた後は PR で決まる", () => {
    const base = [acquired("l1"), pr("r#1", "open"), pr("r#1", "merged")];
    expect(foldTaskState(base)).toBe("in_progress");
    expect(foldTaskState([acquired("l1"), pr("r#1", "open"), released("l1", "closed")])).toBe(
      "review",
    );
    expect(
      foldTaskState([
        acquired("l1"),
        pr("r#1", "open"),
        released("l1", "closed"),
        pr("r#1", "merged"),
      ]),
    ).toBe("done");
    expect(
      foldTaskState([
        acquired("l1"),
        pr("r#1", "open"),
        released("l1", "closed"),
        pr("r#1", "closed"),
      ]),
    ).toBe("interrupted");
  });

  it("いちばん新しい移り変わりが取り消しなら取り消し、開き直せば未着手", () => {
    expect(foldTaskState([acquired("l1"), released("l1", "closed"), ev("task.cancelled")])).toBe(
      "cancelled",
    );
    expect(foldTaskState([ev("task.cancelled"), ev("task.reopened")])).toBe("open");
    expect(foldTaskState([ev("task.cancelled"), acquired("l1")])).toBe("in_progress");
  });

  it("報告して終えた後も lease を持つ Worker がいれば、開き直すと進行中で、次の済みの報告で完了", () => {
    const reopened = [acquired("l1"), doc(), worker("l1", "finished"), ev("task.reopened")];
    expect(foldTaskState(reopened)).toBe("in_progress");
    expect(foldTaskState([...reopened, worker("l1", "finished")])).toBe("done");
    // lease を閉じた後の開き直しは未着手
    expect(
      foldTaskState([
        acquired("l1"),
        doc(),
        worker("l1", "finished"),
        released("l1", "closed"),
        ev("task.reopened"),
      ]),
    ).toBe("open");
  });

  it("状態機械を入れる前の状態は state_seed で引き継ぎ、その後の出来事で動く", () => {
    expect(foldTaskState([ev("task.state_seed", { to: "done" })])).toBe("done");
    expect(foldTaskState([ev("task.state_seed", { to: "done" }), acquired("l1")])).toBe(
      "in_progress",
    );
  });

  it("成果物の URL が無ければ、済みの報告と済みでの返却は完了にせず中断 (reason: no_deliverable) にする", () => {
    expect(foldTaskState([acquired("l1"), worker("l1", "finished")])).toBe("interrupted");
    expect(foldTaskStateDetail([acquired("l1"), worker("l1", "finished")])).toEqual({
      state: "interrupted",
      reason: "no_deliverable",
      deploy_surfaces: [],
      deploy_newly_satisfied: [],
    });
    expect(foldTaskState([acquired("l1"), released("l1", "closed")])).toBe("interrupted");
    expect(foldTaskStateDetail([acquired("l1"), released("l1", "reassigned")])).toEqual({
      state: "interrupted",
      reason: "no_deliverable",
      deploy_surfaces: [],
      deploy_newly_satisfied: [],
    });
    // URL があれば完了し、理由は付かない
    expect(foldTaskState([acquired("l1"), doc(), worker("l1", "finished")])).toBe("done");
    expect(foldTaskStateDetail([acquired("l1"), doc(), released("l1", "closed")])).toEqual({
      state: "done",
      reason: null,
      deploy_surfaces: [],
      deploy_newly_satisfied: [],
    });
    // コミットの URL も成果物になる
    expect(
      foldTaskState([
        acquired("l1"),
        doc("https://github.com/o/r/commit/0123abcd"),
        released("l1", "closed"),
      ]),
    ).toBe("done");
    // 済まずに外れた中断には関門の理由は付かない
    expect(foldTaskStateDetail([acquired("l1"), released("l1", "stopped")])).toEqual({
      state: "interrupted",
      reason: null,
      deploy_surfaces: [],
      deploy_newly_satisfied: [],
    });
  });

  it("関門で中断したタスクに後から成果物の URL が付いたら完了に戻る。関門でない中断は動かない", () => {
    expect(foldTaskStateDetail([acquired("l1"), worker("l1", "finished"), doc()])).toEqual({
      state: "done",
      reason: null,
      deploy_surfaces: [],
      deploy_newly_satisfied: [],
    });
    expect(foldTaskState([acquired("l1"), released("l1", "closed"), doc()])).toBe("done");
    expect(foldTaskState([acquired("l1"), released("l1", "stopped"), doc()])).toBe("interrupted");
    // 関門で中断した後に開いた PR が付けばレビュー
    expect(foldTaskState([acquired("l1"), worker("l1", "finished"), pr("r#1", "open")])).toBe(
      "review",
    );
  });

  it("PR のマージでの完了は、成果物の URL が無くてもそのまま完了になる", () => {
    expect(
      foldTaskState([
        acquired("l1"),
        pr("r#1", "open"),
        released("l1", "closed"),
        pr("r#1", "merged"),
      ]),
    ).toBe("done");
    expect(
      foldTaskStateDetail([
        acquired("l1"),
        pr("r#1", "open"),
        released("l1", "stopped"),
        pr("r#1", "merged"),
      ]),
    ).toEqual({ state: "done", reason: null, deploy_surfaces: [], deploy_newly_satisfied: [] });
  });
});

describe("デプロイ待ち (docs/design/task-state.md 2.3)", () => {
  const commit = (
    sha: string,
    surfaces: string[] | null,
    satisfied?: string[],
  ): TaskStateEvent => ({
    type: "artifact",
    lease_id: null,
    payload: {
      kind: "commit",
      ref: `https://github.com/sample-team/quartetto/commit/${sha}`,
      deploy: { sha, surfaces, ...(satisfied ? { satisfied } : {}) },
    },
  });
  const deployed = (surface: string, includes: string[]): TaskStateEvent =>
    ev("deploy.recorded", { surface, sha: "f".repeat(40), includes });
  const deployedSha = (surface: string, sha: string): TaskStateEvent =>
    ev("deploy.recorded", { surface, sha, includes: [] });
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);

  it("面を変えたコミットを持つタスクは、デプロイの記録が含むまで完了にせずデプロイ待ちにする", () => {
    const events = [acquired("l1"), commit(shaA, ["console"]), worker("l1", "finished")];
    expect(foldTaskStateDetail(events)).toEqual({
      state: "deploy_waiting",
      reason: "awaiting_deploy",
      deploy_surfaces: ["console"],
      deploy_newly_satisfied: [],
    });
    expect(foldTaskState([...events, deployed("console", [shaA])])).toBe("done");
    // 別のコミットを含む記録では解けない
    expect(foldTaskState([...events, deployed("console", [shaB])])).toBe("deploy_waiting");
    // デプロイが報告より先でも、含んでいればそのまま完了
    expect(
      foldTaskState([
        deployed("console", [shaA]),
        acquired("l1"),
        commit(shaA, ["console"]),
        worker("l1", "finished"),
      ]),
    ).toBe("done");
  });

  it("両面を変えたコミットは、片面だけ出しても残りの面で待ち続ける", () => {
    const events = [acquired("l1"), commit(shaA, ["hub", "console"]), released("l1", "closed")];
    expect(foldTaskStateDetail([...events, deployed("console", [shaA])])).toEqual({
      state: "deploy_waiting",
      reason: "awaiting_deploy",
      deploy_surfaces: ["hub"],
      deploy_newly_satisfied: [{ sha: shaA, surfaces: ["console"] }],
    });
    expect(foldTaskState([...events, deployed("console", [shaA]), deployed("hub", [shaA])])).toBe(
      "done",
    );
  });

  it("複数のコミットは面ごとに見る。判定できなかったコミットは両面待ちにする", () => {
    const events = [
      acquired("l1"),
      commit(shaA, ["console"]),
      commit(shaB, null),
      worker("l1", "finished"),
    ];
    expect(foldTaskStateDetail([...events, deployed("console", [shaA, shaB])])).toEqual({
      state: "deploy_waiting",
      reason: "awaiting_deploy",
      deploy_surfaces: ["hub"],
      deploy_newly_satisfied: [
        { sha: shaA, surfaces: ["console"] },
        { sha: shaB, surfaces: ["console"] },
      ],
    });
    // 分類し直して面が無くなれば解ける
    expect(foldTaskState([...events, deployed("console", [shaA]), commit(shaB, [])])).toBe("done");
  });

  it("面の無いコミットと、分類の無いコミットは今までどおり完了にする", () => {
    expect(foldTaskState([acquired("l1"), commit(shaA, []), worker("l1", "finished")])).toBe(
      "done",
    );
    expect(foldTaskState([acquired("l1"), doc(), worker("l1", "finished")])).toBe("done");
  });

  it("レビュー・取り消し・進行中・中断にはかけない", () => {
    const base = [acquired("l1"), commit(shaA, ["console"])];
    expect(foldTaskState([...base, pr("o/r#1", "open"), worker("l1", "finished")])).toBe("review");
    expect(foldTaskState([...base, worker("l1", "finished"), ev("task.cancelled")])).toBe(
      "cancelled",
    );
    expect(foldTaskState(base)).toBe("in_progress");
    // 成果物が付いた後の stopped は済みと同じ扱いなので、済まずに外れた理由で見る
    expect(foldTaskState([...base, released("l1", "start_failed: x")])).toBe("interrupted");
  });

  it("一度含まれたコミットは、後の記録が含む一覧から外れても待ちに戻らない", () => {
    const events = [
      acquired("l1"),
      commit(shaA, ["console"]),
      worker("l1", "finished"),
      deployed("console", [shaA]),
    ];
    expect(foldTaskState(events)).toBe("done");
    expect(foldTaskStateDetail(events).deploy_newly_satisfied).toEqual([
      { sha: shaA, surfaces: ["console"] },
    ]);
    // Hub が deploy.satisfied を残した後は、記録が置き換わっても完了のまま
    const satisfied = ev("deploy.satisfied", { sha: shaA, surfaces: ["console"] });
    expect(foldTaskState([...events, satisfied, deployed("console", [])])).toBe("done");
    expect(foldTaskState([...events, satisfied, deployed("console", [shaB])])).toBe("done");
  });

  it("記録と同じ sha を後から付けてもデプロイ待ちに入らない。記録より新しい sha は待ちに入る", () => {
    // includes が空でも、記録の sha 自身はその版に含まれる
    const same = [
      deployedSha("hub", shaA),
      deployedSha("console", shaA),
      acquired("l1"),
      commit(shaA, ["hub", "console"]),
      worker("l1", "finished"),
    ];
    expect(foldTaskStateDetail(same)).toEqual({
      state: "done",
      reason: null,
      deploy_surfaces: [],
      deploy_newly_satisfied: [{ sha: shaA, surfaces: ["hub", "console"] }],
    });
    // 片面だけ記録と同じ sha なら、残りの面で待ち続ける
    expect(
      foldTaskState([
        deployedSha("console", shaA),
        acquired("l1"),
        commit(shaA, ["hub", "console"]),
        worker("l1", "finished"),
      ]),
    ).toBe("deploy_waiting");
    // 記録の sha と違うコミット (記録より新しいもの) は、includes に無ければ待ちに入る
    expect(
      foldTaskState([
        deployedSha("console", shaA),
        acquired("l1"),
        commit(shaB, ["console"]),
        worker("l1", "finished"),
      ]),
    ).toBe("deploy_waiting");
  });

  it("記録の祖先と判定された面 (data.deploy.satisfied) は済みとして数える", () => {
    expect(
      foldTaskStateDetail([
        acquired("l1"),
        commit(shaA, ["hub", "console"], ["hub", "console"]),
        worker("l1", "finished"),
      ]),
    ).toEqual({
      state: "done",
      reason: null,
      deploy_surfaces: [],
      deploy_newly_satisfied: [{ sha: shaA, surfaces: ["hub", "console"] }],
    });
    // 片面だけ祖先なら、残りの面で待ち続ける
    expect(
      foldTaskStateDetail([
        acquired("l1"),
        commit(shaA, ["hub", "console"], ["console"]),
        worker("l1", "finished"),
      ]),
    ).toEqual({
      state: "deploy_waiting",
      reason: "awaiting_deploy",
      deploy_surfaces: ["hub"],
      deploy_newly_satisfied: [{ sha: shaA, surfaces: ["console"] }],
    });
  });

  it("superseded のコミットは待ちに数えず、積み上げの前のコミットは待つ", () => {
    const superseded = (sha: string): TaskStateEvent => ({
      type: "artifact",
      lease_id: null,
      payload: {
        kind: "commit",
        ref: `https://github.com/sample-team/quartetto/commit/${sha}`,
        state: "superseded",
        deploy: { sha, surfaces: ["hub"] },
      },
    });
    // 載せ直しで置き換わった前のコミットだけが残っても、新しいコミットのデプロイで済む
    const replaced = [
      acquired("l1"),
      superseded(shaA),
      commit(shaB, ["hub"]),
      worker("l1", "finished"),
    ];
    expect(foldTaskState(replaced)).toBe("deploy_waiting");
    expect(foldTaskState([...replaced, deployed("hub", [shaB])])).toBe("done");
    // superseded になった出来事が後から来ても外れ、登録し直しでも待ちに戻らない
    const event: TaskStateEvent = {
      type: "artifact",
      lease_id: null,
      payload: {
        kind: "commit",
        ref: `https://github.com/sample-team/quartetto/commit/${shaA}`,
        from: null,
        to: "superseded",
      },
    };
    expect(
      foldTaskState([
        acquired("l1"),
        commit(shaA, ["hub"]),
        commit(shaB, ["hub"]),
        worker("l1", "finished"),
        deployed("hub", [shaB]),
        event,
        superseded(shaA),
      ]),
    ).toBe("done");
    // 積み上げは両方とも待つ
    const stacked = [
      acquired("l1"),
      commit(shaA, ["hub"]),
      commit(shaB, ["hub"]),
      worker("l1", "finished"),
    ];
    expect(foldTaskState([...stacked, deployed("hub", [shaB])])).toBe("deploy_waiting");
    expect(foldTaskState([...stacked, deployed("hub", [shaA, shaB])])).toBe("done");
  });
});

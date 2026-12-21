import { expect, it, vi } from "vitest";
import { codexSpec } from "../src/adapters/codex.js";
import { withRpc } from "./cli-rpc-fixture.js";

const server = String.raw`assert sys.argv[1:] == ["app-server"]
response(receive())
assert receive()["method"]=="initialized"
thread=receive()
assert thread["params"]["model"]=="test-model"
assert thread["params"]["approvalPolicy"]=="never"
assert thread["params"]["sandbox"]=="workspace-write"
response(thread,thread={"id":"t1"})
start=receive()
assert start["method"]=="turn/start"
assert start["params"]["threadId"]=="t1"
assert start["params"]["sandboxPolicy"]["type"]=="workspaceWrite"
assert start["params"]["sandboxPolicy"]["networkAccess"]
response(start,turn={"id":"turn-1"})
def event(method,**params):
    emit(method=method,params=dict(params,threadId="t1",turnId="turn-1"))
event("item/started",item={"type":"commandExecution","command":"テスト中"})
emit(method="turn/completed",params={"threadId":"other","turn":{"id":"turn-1","status":"completed"}})
emit(method="turn/completed",params={"threadId":"t1","turn":{"id":"other","status":"completed"}})
if thread["method"]=="thread/start":
    steer=receive()
    assert steer["method"]=="turn/steer"
    response(steer,turnId="other" if mode=="wrong" else "turn-1")
    summary=steer["params"]["input"][0]["text"]
else:
    assert thread["method"]=="thread/resume" and thread["params"]["threadId"]=="t1"
    summary=start["params"]["input"][0]["text"]
report={"lease_id":"lse_124567890abcdef0","task_id":"tsk_124567890abcdef0","status":"done","summary":summary,"artifacts":[],"questions":[]}
event("item/completed",item={"type":"agentMessage","text":"qt-report\n"+json.dumps(report)+"\n"})
event("turn/completed",turn={"id":"turn-1","status":"completed"})
`;

it("Codex の実行中に同じターンへ送り、終了後も同じスレッドを再開する", async () => {
  await withRpc(codexSpec, server, async (f) => {
    await f.start();
    await vi.waitFor(
      async () => expect(await f.status()).toMatchObject({ state: "working", note: "テスト中" }),
      { timeout: 5000 },
    );
    const pid = f.read("pid");
    await f.send("追加の条件");
    await f.wait();
    expect(f.read("pid")).toBe(pid);
    expect(await f.status()).toMatchObject({
      state: "finished",
      report: { summary: "追加の条件" },
    });
    const calls = f.trace();
    expect(calls.filter((c) => c.method === "turn/start")).toHaveLength(1);
    expect(calls.at(-1)).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "t1",
        expectedTurnId: "turn-1",
        input: [{ type: "text", text: "追加の条件" }],
      },
    });
    await f.send("再開後の条件");
    await f.wait();
    expect(await f.status()).toMatchObject({
      state: "finished",
      report: { summary: "再開後の条件" },
    });
    expect(f.trace().filter((c) => c.method === "thread/start")).toHaveLength(1);
  });
}, 15000);

it("Codex が異なるターンを返しても受領済みにせず再送しない", async () => {
  await withRpc(
    codexSpec,
    server,
    async (f) => {
      await f.start();
      await expect(f.send("一度だけ")).rejects.toThrow("受領確認");
      await f.wait();
      expect(f.trace().filter((c) => c.method === "turn/steer")).toHaveLength(1);
    },
    "wrong",
  );
}, 15000);

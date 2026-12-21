import { expect, it, vi } from "vitest";
import { antigravitySpec } from "../src/adapters/antigravity.js";
import { withRpc } from "./cli-rpc-fixture.js";

const acp = String.raw`assert sys.argv[1:3]==["acp","--stdio"]
assert os.environ.get("AGY_CLI_DISABLE_AUTO_UPDATE")=="true"
assert "--dangerously-skip-permissions" in sys.argv
initialize=receive()
response(initialize,protocolVersion=1,agentCapabilities={"sessionCapabilities":{"resume":{}}})
session=receive()
assert session["method"] in ("session/new","session/resume")
response(session,sessionId="s1",configOptions=[{"id":"model","options":[{"value":"test-model"}]}])
config=receive()
assert config["method"]=="session/set_config_option"
assert config["params"]["value"]=="test-model"
response(config)
initial=receive()
assert initial["method"]=="session/prompt"
def update(id, **data):
    emit(method="session/update",params={"sessionId":id,"update":data})
update("s1",sessionUpdate="tool_call",title="テスト中")
update("other",sessionUpdate="agent_message_chunk",content={"type":"text","text":"別の会話"})
if session["method"]=="session/new":
    extra=receive()
    assert extra["method"]=="session/prompt" and extra["params"]["sessionId"]=="s1"
    response(initial,stopReason="end_turn")
    if mode=="reject":
        emit(id=extra["id"],error={"code":-1,"message":"refused"})
        sys.exit()
    last=receive()
    assert last["method"]=="session/prompt" and last["params"]["sessionId"]=="s1"
    response(extra,stopReason="end_turn")
    summary=extra["params"]["prompt"][0]["text"]+last["params"]["prompt"][0]["text"]
else:
    assert session["params"]["sessionId"]=="s1"
    last=initial
    summary=initial["params"]["prompt"][0]["text"]
report={"lease_id":"lse_124567890abcdef0","task_id":"tsk_124567890abcdef0","status":"done","summary":summary,"artifacts":[],"questions":[]}
for text in ["qt-report\n", json.dumps(report)+"\n"]:
    update("s1",sessionUpdate="agent_message_chunk",content={"type":"text","text":text},messageId="answer")
response(last,stopReason="end_turn")
`;

it("agy は直前の応答の終了後も同じセッションで受領を確認し、追加条件を順に渡す", async () => {
  await withRpc(antigravitySpec, acp, async (f) => {
    const first = "fa3f61d8-4da4-452b-a9e5-5a03df819995";
    await f.start();
    await vi.waitFor(
      async () => expect(await f.status()).toMatchObject({ state: "working", note: "テスト中" }),
      { timeout: 5000 },
    );
    const pid = f.read("pid");
    expect(await f.delivery?.send(f.ctx, "条件A", first)).toBe("sending");
    expect((await f.status()).state).toBe("working");
    expect(await f.delivery?.receipt(f.ctx, first)).toBe("sending");
    await f.send("条件B");
    await f.wait();
    expect(f.read("pid")).toBe(pid);
    expect(await f.delivery?.receipt(f.ctx, first)).toBe("delivered");
    expect(await f.status()).toMatchObject({
      state: "finished",
      report: { summary: "条件A条件B" },
    });
    expect(f.read("events.jsonl")).not.toContain("別の会話");
    expect(f.trace().filter((c) => c.method === "session/prompt")).toHaveLength(3);
    const resumed = "1b5037e6-f10f-4aba-b8e5-d25ddd2281c6";
    expect(await f.delivery?.send(f.ctx, "再開", resumed)).toBe("delivered_after_turn");
    await f.wait();
    expect(await f.status()).toMatchObject({ state: "finished", report: { summary: "再開" } });
    expect(f.trace().filter((c) => c.method === "session/new")).toHaveLength(1);
    expect(f.trace().filter((c) => c.method === "session/resume")).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ sessionId: "s1" }) }),
    ]);
  });
}, 15000);

it("agy が追加のプロンプトを拒否したら完了扱いにしない", async () => {
  await withRpc(
    antigravitySpec,
    acp,
    async (f) => {
      await f.start();
      await expect(f.send("条件")).rejects.toThrow("拒否");
      await f.wait();
      expect((await f.status()).state).toBe("failed");
    },
    "reject",
  );
}, 15000);

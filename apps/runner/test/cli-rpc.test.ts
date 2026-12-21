import { expect, it } from "vitest";
import { rpcInput } from "../src/adapters/cli-rpc.js";
import { codexSpec } from "../src/adapters/codex.js";
import { InstructionRejected } from "../src/adapters/instruction-error.js";
import { withRpc } from "./cli-rpc-fixture.js";

const spec = {
  ...codexSpec,
  input: rpcInput({
    command: "test-rpc",
    deferredReceipt: true,
    program: String.raw`class Driver(RpcClient):
    def start(self):
        self.call("start",{},lambda result:self.open())
    def steer(self,key,text):
        self.call("send",{"text":text},lambda result:self.ack(key),key)
    def notify(self,method,params):
        if method=="done":
            self.finish()
`,
  }),
};
const stub = String.raw`response(receive())
msg=receive()
if mode=="ok":
    response(msg)
if mode=="refused":
    emit(id=msg["id"],error={"message":"private"})
if mode=="lost":
    emit(id=msg["id"]+5,result={})
emit(method="done")
`;

it.each(["ok", "refused", "lost"])(
  "応答 ID を照合して拒否と受領不明を区別する (%s)",
  async (mode) => {
    await withRpc(
      spec,
      stub,
      async (f) => {
        await f.start();
        const send = f.send("追加の指示");
        if (mode === "ok") await send;
        if (mode === "refused") await expect(send).rejects.toBeInstanceOf(InstructionRejected);
        if (mode === "lost") await expect(send).rejects.toThrow("受領確認");
        await f.wait();
        expect(f.trace().map((x) => x.method)).toEqual(["start", "send"]);
        expect(f.read("events.jsonl")).not.toMatch(/private|追加の指示/);
      },
      mode,
    );
  },
  15000,
);

it.each([
  ["lse_d429a0123456789a not found", "failed"],
  ["HTTP 429", "usage_limited"],
] as const)("RPC の識別子と HTTP の状態を区別する (%s)", async (message, state) => {
  await withRpc(
    spec,
    `msg=receive()
emit(id=msg["id"],error={"message":mode})
`,
    async (f) => {
      await f.start();
      await f.wait();
      expect((await f.status()).state).toBe(state);
      expect(f.read("events.jsonl")).not.toContain(message);
    },
    message,
  );
});

it("応答前に送信元が離れても同じ配送を二重に渡さず、終了後に結果を照合する", async () => {
  await withRpc(
    spec,
    String.raw`import time
response(receive())
msg=receive()
time.sleep(1.5)
response(msg)
emit(method="done")
`,
    async (f) => {
      const id = "cc98db84-9935-47f0-804e-a4f4a94027af";
      await f.start();
      expect(await f.delivery?.send(f.ctx, "条件", id)).toBe("sending");
      expect(await f.delivery?.receipt(f.ctx, id)).toBe("sending");
      expect(await f.delivery?.send(f.ctx, "条件", id)).toBe("sending");
      await f.wait();
      expect(await f.delivery?.receipt(f.ctx, id)).toBe("delivered");
      expect(f.trace().filter((row) => row.method === "send")).toHaveLength(1);
      expect(f.read("events.jsonl")).not.toContain(id);
    },
  );
}, 15000);

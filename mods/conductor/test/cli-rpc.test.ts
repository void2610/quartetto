import { expect, it } from "vitest";
import { rpcInput } from "../src/adapters/cli-rpc.js";
import { codexSpec } from "../src/adapters/codex.js";
import { InstructionRejected } from "../src/adapters/instruction-error.js";
import { withRpc } from "./cli-rpc-fixture.js";

const spec = {
  ...codexSpec,
  input: rpcInput({
    command: "test-rpc",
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

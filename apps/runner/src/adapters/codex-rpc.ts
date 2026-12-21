import { rpcInput } from "./cli-rpc.js";

export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";

export const codexInput = rpcInput({
  command: "app-server",
  defaultModel: DEFAULT_CODEX_MODEL,
  program: String.raw`class Driver(RpcClient):
    def start(self):
        self.turn = None
        self.partial = ""
        self.call("initialize",{"clientInfo":self.info},self.initialized)

    def initialized(self, result):
        self.send({"jsonrpc":"2.0","method":"initialized"})
        options = {"model":self.model,"cwd":self.cwd,"approvalPolicy":"never","sandbox":"workspace-write"}
        if self.session:
            self.call("thread/resume",dict(options,threadId=self.session),self.started)
        else:
            self.call("thread/start",options,self.started)

    def started(self, result):
        thread = result.get("thread",{}).get("id")
        if not thread or (self.session and self.session != thread):
            self.finish("Codex の会話を照合できません")
            return
        self.session = thread
        self.emit({"type":"qt.session","id":thread})
        roots = [path for flag,path in zip(self.args[::2], self.args[1::2]) if flag=="--add-dir"]
        policy = {"type":"workspaceWrite","writableRoots":roots,"networkAccess":True}
        self.call("turn/start",{"threadId":thread,"input":[{"type":"text","text":self.prompt}],
            "cwd":self.cwd,"sandboxPolicy":policy,"approvalPolicy":"never"},self.started_turn)

    def started_turn(self, result):
        turn = result.get("turn",{}).get("id")
        if not turn:
            self.finish("Codex のターンを照合できません")
            return
        self.turn = turn
        self.open()

    def steer(self, key, text):
        # 別のターンに切り替わっていれば Codex 側でも拒否する。
        self.call("turn/steer",{"threadId":self.session,"expectedTurnId":self.turn,
            "input":[{"type":"text","text":text}]},
            lambda result: self.ack(key) if result.get("turnId")==self.turn else None,key)

    def notify(self, method, params):
        if not self.turn or params.get("threadId") != self.session:
            return
        if method == "turn/completed":
            turn = params.get("turn") or {}
            if turn.get("id")==self.turn:
                self.finish(None if turn.get("status")=="completed" else self.failure("Codex",turn.get("error")))
            return
        if params.get("turnId") != self.turn:
            return
        if method == "item/agentMessage/delta":
            self.partial = (self.partial + str(params.get("delta") or ""))[-240:]
            if len(self.partial) < 240:
                self.progress(self.partial)
        elif method in ("item/started","item/completed"):
            item = params.get("item",{})
            kind = item.get("type")
            if kind == "agentMessage":
                self.partial = ""
                if method=="item/completed":
                    self.answer = item.get("text") or ""
                    self.progress(self.answer)
            elif kind=="commandExecution":
                self.progress(item.get("command") or "コマンドを実行中")
            elif kind=="mcpToolCall":
                self.progress(item.get("tool") or "ツールを実行中")
            elif kind=="fileChange":
                self.progress("ファイルを編集中")
`,
});

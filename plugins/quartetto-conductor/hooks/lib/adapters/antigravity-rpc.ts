import { rpcInput } from "./cli-rpc.js";

export const antigravityInput = rpcInput({
  command: "acp",
  flags: ["--stdio", "--dangerously-skip-permissions", "--disable-telemetry"],
  environment: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  deferredReceipt: true,
  program: String.raw`class Driver(RpcClient):
    def start(self):
        self.active = set()
        self.message = None
        self.call("initialize",{"protocolVersion":1,"clientInfo":self.info,"clientCapabilities":{}},self.initialized)

    def initialized(self, result):
        options = {"cwd":self.cwd,"mcpServers":[]}
        if not self.session:
            self.call("session/new",options,self.started)
            return
        caps = result.get("agentCapabilities") or {}
        if "resume" in (caps.get("sessionCapabilities") or {}):
            method = "session/resume"
        elif caps.get("loadSession"):
            method = "session/load"
        else:
            self.finish("agy が会話の再開に対応していません")
            return
        self.call(method,dict(options,sessionId=self.session),self.started)

    def started(self, result):
        session = result.get("sessionId",self.session)
        if not session or (self.session and session != self.session):
            self.finish("agy の会話を照合できません")
            return
        self.session = session
        self.emit({"type":"qt.session","id":session})
        configs = result.get("configOptions") or []
        values = [v.get("value") for c in configs if c.get("id")=="model" for v in c.get("options",[])]
        if not self.model:
            self.begin({})
        elif self.model in values:
            self.call("session/set_config_option",{"sessionId":session,"configId":"model","value":self.model},self.begin)
        else:
            self.call("session/set_model",{"sessionId":session,"modelId":self.model},self.begin)

    def begin(self, result):
        self.steer(None,self.prompt)
        self.open()

    def steer(self, key, text):
        self.active.add(key)
        self.call("session/prompt",{"sessionId":self.session,"prompt":[{"type":"text","text":text}]},
            lambda result: self.complete(key, result.get("stopReason")),key)

    def rejected(self, method, key, error):
        if method!="session/prompt":
            super().rejected(method,key,error)
            return
        self.complete(key,None,self.failure(method,error))

    def complete(self, key, reason, error=None):
        self.active.discard(key)
        if key is not None and (reason or error):
            self.ack(key, error is None)
        # 途中指示の受付時に直前の prompt へ end_turn が返るため、最後の応答まで会話を保つ。
        if not self.active:
            if not error and reason!="end_turn":
                error = "agy が応答を完了できませんでした"
            self.finish(error)

    def notify(self, method, params):
        if method!="session/update" or params.get("sessionId")!=self.session or not self.ready:
            return
        update = params.get("update") or {}
        kind = update.get("sessionUpdate")
        if kind=="agent_message_chunk":
            message = update.get("messageId")
            if message != self.message:
                self.message = message
                self.answer = ""
            chunk = (update.get("content") or {}).get("text") or ""
            self.answer += chunk
            if len(self.answer)-len(chunk)<240:
                self.progress(self.answer)
        elif kind in ("tool_call","tool_call_update"):
            self.progress(update.get("title") or update.get("kind"))
`,
});

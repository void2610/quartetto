import type { CliInputProtocol } from "./cli-channel.js";

export interface RpcDriver {
  command: string;
  flags?: readonly string[];
  environment?: Record<string, string>;
  program: string;
  defaultModel?: string;
  deferredReceipt?: boolean;
}

export function rpcInput(rpc: RpcDriver): CliInputProtocol {
  return {
    rpc,
    message: (text) => ({ text }),
    idField: "uuid",
    acknowledgements: [
      { match: { type: "qt.accepted" }, phase: "started", idField: "uuid" },
      { match: { type: "qt.rejected" }, phase: "rejected", idField: "uuid" },
    ],
    complete: { type: "qt.result" },
  };
}

// 実行ホストに Node.js や Mod を置かなくても、同じ入力ソケットで CLI と対話できるようにする。
export const RPC_CLIENT = String.raw`class RpcClient:
    def __init__(self, send, emit, options, cwd, args):
        self.send = send
        self.emit = emit
        self.session = options.get("resume")
        self.model = options.get("model")
        self.cwd = cwd
        self.args = args
        self.pending = {}
        self.sequence = 0
        self.ready = False
        self.finished = False
        self.queue = []
        self.prompt = None
        self.answer = ""
        self.info = {"name":"quartetto","version":"0.1.0"}

    def call(self, method, params, callback, key=None):
        self.sequence += 1
        self.pending[self.sequence] = (method, callback, key)
        self.send({"jsonrpc":"2.0", "method":method, "id":self.sequence, "params":params})

    def input(self, key, text):
        if self.prompt is None:
            self.prompt = text
            self.start()
        elif self.finished:
            self.ack(key, False)
        elif self.ready:
            self.steer(key, text)
        else:
            self.queue.append((key,text))

    def open(self):
        self.ready = True
        for key, text in self.queue:
            self.steer(key, text)
        self.queue = []

    def ack(self, key, accepted=True):
        self.emit({"type":"qt.accepted" if accepted else "qt.rejected", "uuid":key})

    def progress(self, note):
        if isinstance(note, str) and note.strip():
            self.emit({"type":"qt.progress","note":note.strip()[:240]})

    def finish(self, error=None, waiting=False):
        if self.finished:
            return
        self.finished = True
        for key, _ in self.queue:
            self.ack(key, False)
        self.queue = []
        self.emit({"type":"qt.result","text":self.answer,"error":error,"waiting":waiting})

    def failure(self, method, error):
        # サーバーのエラーには入力や認証情報が含まれ得るので、生の本文は保存しない。
        import re
        message = str(error).lower()
        codes = re.findall(r"(?<![a-z0-9_/])(429|401)(?![a-z0-9_/])", message)
        if "429" in codes or any(s in message for s in ("rate limit","rate_limit","quota","usage limit")):
            return "usage limit"
        if "401" in codes or any(s in message for s in ("auth","login","unauthorized")):
            return "CLI の認証が必要です"
        return method + " に失敗しました"

    def rejected(self, method, key, error):
        if key is not None:
            self.ack(key, False)
        else:
            self.finish(self.failure(method,error))

    def receive(self, msg):
        if "method" in msg:
            if "id" in msg:
                # CLI に設定した権限の外で追加の承認を求められても、代理承認しない。
                self.send({"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32601,"message":"unsupported"}})
            elif not self.finished:
                self.notify(msg["method"], msg.get("params") or {})
            return
        request = self.pending.pop(msg.get("id"), None)
        if not request:
            return
        method, callback, key = request
        if msg.get("error") is not None:
            self.rejected(method,key,msg["error"])
        elif "result" in msg:
            callback(msg["result"] or {})

`;

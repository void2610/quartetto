import { shellQuote } from "../host-shell.js";
import type { RpcDriver } from "./cli-rpc.js";

type EventMatch = Record<string, string | boolean | readonly string[]>;

// CLI の入出力の違いはアダプターで宣言し、ホストでは共通の中継だけを動かす。
export interface CliInputProtocol {
  rpc?: RpcDriver;
  message(text: string): Record<string, unknown>;
  idField: string;
  acknowledgements: readonly {
    match: EventMatch;
    idField: string;
    phase: "queued" | "started" | "completed" | "rejected";
  }[];
  complete: EventMatch;
}

export function channelInput(
  input: CliInputProtocol,
  text: string,
  model?: string | null,
  resume?: string | null,
) {
  const { message, rpc, ...protocol } = input;
  return JSON.stringify({
    protocol,
    message: message(text),
    ...(rpc
      ? {
          rpc: {
            argv: [rpc.command, ...(rpc.flags ?? [])],
            environment: rpc.environment,
            model: model ?? rpc.defaultModel,
            resume,
          },
        }
      : {}),
  });
}

export const CHANNEL_PROGRAM = String.raw`import asyncio, contextlib, json, os, signal, sys, uuid

def matches(event, fields):
    return all(event.get(key) in values if isinstance(values, list) else event.get(key) == values
               for key, values in fields.items())

async def run():
    workdir = os.getcwd()
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    os.umask(0o077)
    identity = sys.argv[1]
    first = json.load(sys.stdin.buffer)
    protocol = first["protocol"]
    receipts = {}
    pending = {}
    waiting = set()
    close_timer = None
    with contextlib.suppress(FileNotFoundError):
        os.unlink("input.sock")
    rpc = first.get("rpc")
    argv = [sys.argv[2], *rpc["argv"]] if rpc else sys.argv[2:]
    process = await asyncio.create_subprocess_exec(
        *argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        cwd=workdir, env={**os.environ, **(rpc or {}).get("environment",{})}, start_new_session=True, limit=64*1024*1024)
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, asyncio.current_task().cancel)

    def send(body):
        message = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        process.stdin.write((message + "\n").encode("utf-8"))

    def write(key, body):
        if driver:
            driver.input(key, body["text"])
        else:
            body[protocol["idField"]] = key
            send(body)

    def close_input():
        server.close()
        process.stdin.close()

    def save_receipt(path, state):
        with open(path+".tmp", "w") as receipt:
            receipt.write(state+" "+identity)
        os.replace(path+".tmp", path)

    async def accept(reader, writer):
        key = str(uuid.uuid4())
        try:
            body = json.loads(await asyncio.wait_for(reader.readline(), 4))
            if body["identity"] != identity or not server.is_serving() or process.stdin.is_closing():
                writer.write(b"closed\n")
            else:
                # 受領が不明なら書き直さず、呼び出し元にも未確認として返す。
                ticket = body.get("delivery")
                if ticket:
                    path = "receipt-" + str(uuid.UUID(ticket))
                    if os.path.exists(path):
                        writer.write(b"pending\n")
                        await writer.drain()
                        return
                    save_receipt(path,"sending")
                    receipts[key] = path
                received = loop.create_future()
                pending[key] = (writer, received)
                waiting.add(key)
                write(key, body["message"])
                await process.stdin.drain()
                try:
                    await asyncio.wait_for(received, 0.3 if ticket else 12)
                except asyncio.TimeoutError:
                    if ticket:
                        writer.write(b"pending\n")
            await writer.drain()
        except (asyncio.TimeoutError, OSError, KeyError, ValueError, ConnectionError):
            pass
        finally:
            pending.pop(key, None)
            writer.close()

    def receive(event):
        nonlocal close_timer
        if rpc:
            print(json.dumps(event, ensure_ascii=False), flush=True)
        for rule in protocol["acknowledgements"]:
            if matches(event, rule["match"]):
                accepted = event.get(rule["idField"])
                if not isinstance(accepted, str):
                    continue
                if accepted in waiting and rule["phase"] != "queued":
                    waiting.remove(accepted)
                    if close_timer and rule["phase"] == "started":
                        close_timer.cancel()
                        close_timer = None
                path = receipts.pop(accepted,None)
                if path:
                    save_receipt(path,"failed" if rule["phase"]=="rejected" else "delivered")
                entry = pending.get(accepted)
                if entry and not entry[1].done():
                    # 受領直後に CLI が終了しても応答を残せるよう、同じ処理の中で書き込む。
                    client, received = entry
                    with contextlib.suppress(OSError):
                        client.write(b"rejected\n" if rule["phase"] == "rejected" else b"accepted\n")
                    received.set_result(True)
        if server.is_serving() and matches(event, protocol["complete"]):
            # 未着手の指示が次の応答に回る場合は同じ入力先を保つ。開始通知が欠けても待ち続けない。
            if close_timer:
                close_timer.cancel()
            if waiting:
                close_timer = loop.call_later(2, close_input)
            else:
                close_input()

    driver = Driver(send, receive, rpc, workdir, sys.argv[3:]) if rpc else None
    try:
        async with await asyncio.start_unix_server(accept, path="input.sock", limit=128*1024) as server:
            write(str(uuid.uuid4()), first["message"])
            await process.stdin.drain()
            while True:
                try:
                    if driver and (driver.finished or not driver.ready):
                        line = await asyncio.wait_for(process.stdout.readline(), 2 if driver.finished else 90)
                    else:
                        line = await process.stdout.readline()
                except asyncio.TimeoutError:
                    driver.finish("CLI の開始を確認できません")
                    break
                if not line:
                    break
                if not driver:
                    sys.stdout.buffer.write(line)
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                if driver:
                    driver.receive(event)
                    if driver.finished and not waiting:
                        break
                else:
                    receive(event)
            if driver and not driver.finished:
                driver.finish("CLI の終了結果を確認できません")
            if driver and driver.finished:
                # ターン完了後も次の RPC を待つ CLI は標準入力を閉じ、残れば子プロセスごと回収する。
                close_input()
                try:
                    await asyncio.wait_for(process.communicate(), 3)
                except asyncio.TimeoutError:
                    pass
                return 0
            return await process.wait()
    finally:
        if close_timer:
            close_timer.cancel()
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(process.wait(), 5)
            except asyncio.TimeoutError:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                await process.wait()
        with contextlib.suppress(FileNotFoundError):
            os.unlink("input.sock")

try:
    sys.exit(asyncio.run(run()))
except asyncio.CancelledError:
    sys.exit(143)
`;

const CLIENT = String.raw`import os, socket, sys, time
os.chdir(sys.argv[1])
data = sys.stdin.buffer.read()
with socket.socket(socket.AF_UNIX) as sock:
    sock.settimeout(16)
    for attempt in range(41):
        try:
            sock.connect("input.sock")
            break
        except (FileNotFoundError, ConnectionRefusedError):
            if os.path.exists("exit_code") or attempt == 40:
                sys.exit(75)
            time.sleep(0.05)
    sock.sendall(data + b"\n")
    reply = sock.makefile("rb").readline()
    if reply == b"closed\n":
        sys.exit(75)
    if reply == b"pending\n":
        sys.exit(78)
    if reply == b"rejected\n":
        sys.exit(77)
    if reply != b"accepted\n":
        sys.exit(76)
`;

// 作業フォルダの Python モジュールを読み込まず、メッセージは引数として展開しない。
export function sendOnChannel(dir: string) {
  return `python3 -I -c ${shellQuote(CLIENT)} ${shellQuote(dir)}`;
}

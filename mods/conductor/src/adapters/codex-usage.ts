import type { UsageWindow } from "@quartetto/core/pure/usage";
import { UsageReadError, type UsageReader, checkUsageCommand } from "./usage-common.js";

// process.run は標準入力を書き終えると閉じるが、App Server は初期化の応答後も接続を保つ必要がある。
const READ_LIMITS = String.raw`
import json, os, shutil, signal, subprocess, sys

os.environ["PATH"] += ":/opt/homebrew/bin"
cli = os.path.expanduser(sys.argv[1])
if "/" not in cli or not os.access(cli, os.X_OK):
    cli = shutil.which(os.path.basename(cli))
if not cli:
    sys.exit(127)

def timeout(*args):
    raise TimeoutError()

signal.signal(signal.SIGALRM, timeout)
proc = subprocess.Popen([cli, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL, text=True)
def send(msg):
    print(json.dumps(msg), file=proc.stdin, flush=True)

def request(msg):
    send(msg)
    for line in proc.stdout:
        response = json.loads(line)
        if response.get("id") == msg["id"] and "method" not in response:
            if "error" in response:
                error = response["error"]
                message = str(error.get("message", "")).lower()
                if error.get("code") in (401, 403) or any(term in message for term in
                    ("not logged in", "not authenticated", "login required", "unauthorized", "requires chatgpt authentication")):
                    sys.exit(77)
                sys.exit(1)
            return response["result"]
    raise EOFError()

try:
    signal.alarm(12)
    request({"id":1, "method":"initialize", "params":{"clientInfo":{"name":"quartetto","version":"1.0.0"}}})
    send({"method":"initialized"})
    result = request({"id":2, "method":"account/rateLimits/read"})
    print(json.dumps(result))
except TimeoutError:
    sys.exit(124)
except (json.JSONDecodeError, KeyError, AttributeError):
    sys.exit(65)
finally:
    signal.alarm(0)
    try:
        proc.stdin.close()
    except BrokenPipeError:
        pass
    try:
        proc.wait(timeout=1)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
`;

interface RateWindow {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}
interface RateLimits {
  limitId?: unknown;
  primary?: RateWindow | null;
  secondary?: RateWindow | null;
}

function windowKind(minutes: unknown, key: "primary" | "secondary"): string {
  if (minutes === 300) return "five_hour";
  if (minutes === 10080) return "seven_day";
  if (typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes > 0) {
    return `minutes_${minutes}`;
  }
  return key;
}

export function parseCodexUsage(value: unknown): UsageWindow[] {
  if (!value || typeof value !== "object") return [];
  const result = value as { rateLimitsByLimitId?: { codex?: RateLimits }; rateLimits?: RateLimits };
  const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
  if (!limits || (limits.limitId != null && limits.limitId !== "codex")) return [];
  const windows: UsageWindow[] = [];
  // 週間枠だけの契約では primary が一週間を指す。
  for (const key of ["primary", "secondary"] as const) {
    const window = limits[key];
    const percent = window?.usedPercent;
    if (
      !window ||
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100
    )
      continue;
    const kind = windowKind(window.windowDurationMins, key);
    const reset = typeof window.resetsAt === "number" ? new Date(window.resetsAt * 1000) : null;
    windows.push({
      kind: windows.some((w) => w.kind === kind) ? key : kind,
      percent_used: percent,
      resets_at: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    });
  }
  return windows;
}

export const readCodexUsage: UsageReader = async (caps, agent) => {
  const cli = agent.config?.cli_path;
  if (typeof cli !== "string" || !cli) throw new UsageReadError("configuration");
  const result = await caps.processRun(["python3", "-c", READ_LIMITS, cli], { timeoutMs: 15_000 });
  if (result.exitCode === 77) throw new UsageReadError("unauthenticated");
  if (result.exitCode === 65) throw new UsageReadError("invalid_response");
  checkUsageCommand(result);
  try {
    return parseCodexUsage(JSON.parse(result.stdout));
  } catch {
    return [];
  }
};

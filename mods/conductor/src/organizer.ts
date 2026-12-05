// 記憶の整理役 (docs/design/memory-review.md)。Conductor の会話の外の、新しいクラウドのセッションで1回ずつ走らせる
import { MEMORY_RULE_CONTENT_MAX } from "@quartetto/core/pure/memory-review";
import type { Caps } from "./caps.js";
import { asRecord, callRemoteTool, normalizeBucket } from "./executors/claude-cloud.js";
import { hubGet } from "./hub-client.js";
import { homeDir } from "./wake-queue.js";

/** 整理役を走らせる環境 (Default)。Hub の鍵は環境のネットワークの秘密で自動で付く */
export const ORGANIZER_ENVIRONMENT_ID = "env_011CUKawfvBMQFhHbEXpWPg9";
/** 指示が来てから起こすまで待つ時間。間に次の指示が来たら、その時刻から数え直す */
export const ORGANIZER_GATHER_MS = 5 * 60_000;
/** 毎日の起こしは、Hub の dreaming (日本時間の日付が変わった最初の cron) の後にする */
export const ORGANIZER_DAILY_AFTER_JST_MIN = 30;
/** これより長く終わらないセッションは止まったとみなして片付ける (次を起こせなくなるため) */
export const ORGANIZER_MAX_RUN_MS = 2 * 60 * 60_000;
export const ORGANIZER_FILE = ".local/share/quartetto/organizer.json";

/** 整理役が受け持つ agenda (見直しへの指示と dreaming の提案)。Conductor の起こしには出さない */
export function isOrganizerAgenda(a: { ref?: string | null }): boolean {
  const ref = a.ref ?? "";
  return ref.startsWith("mrv_") || ref.startsWith("dreaming:");
}

export type OrganizerTrigger = "daily" | "instruction" | "dreaming";

export interface OrganizerState {
  running: { sessionId: string; startedAt: number; trigger: OrganizerTrigger } | null;
  /** 毎日の起こしをした日本時間の日付 */
  lastDailyDate: string | null;
  lastStartAt: number;
}

let org: OrganizerState = { running: null, lastDailyDate: null, lastStartAt: 0 };
let loaded = false;

export function resetOrganizer(next?: Partial<OrganizerState>): void {
  org = { running: null, lastDailyDate: null, lastStartAt: 0, ...next };
  loaded = next !== undefined;
}

export function organizerState(): OrganizerState {
  return org;
}

function jstParts(now: number): { date: string; minutes: number } {
  const d = new Date(now + 9 * 60 * 60_000);
  return {
    date: d.toISOString().slice(0, 10),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

async function load(caps: Caps): Promise<void> {
  if (loaded) return;
  loaded = true;
  if (typeof caps.fsRead !== "function") return;
  const home = await homeDir(caps);
  if (!home) return;
  try {
    const saved = JSON.parse(
      await caps.fsRead(`${home}/${ORGANIZER_FILE}`),
    ) as Partial<OrganizerState>;
    org = { ...org, ...saved };
  } catch {
    // 初めての起動
  }
}

async function persist(caps: Caps): Promise<void> {
  if (typeof caps.fsWrite !== "function") return;
  const home = await homeDir(caps);
  if (!home) return;
  await caps.fsWrite(`${home}/${ORGANIZER_FILE}`, JSON.stringify(org)).catch(() => undefined);
}

/** 整理役を待っている見直しのうち、最後に起こした後に答えられた一番新しい時刻 (ms)。無ければ null */
async function latestNewAnswer(caps: Caps, hubUrl: string): Promise<number | null> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/memory-reviews", {
    status: "answered",
  }).catch(() => null)) as { items?: { answered_at?: string | null }[] } | null;
  const times = (out?.items ?? [])
    .map((r) => Date.parse(r.answered_at ?? ""))
    .filter((t) => Number.isFinite(t) && t > org.lastStartAt);
  return times.length ? Math.max(...times) : null;
}

/** 最新の dreaming の提案が、最後に起こした後に作られていればその時刻 (ms)。無ければ null */
async function latestNewDreaming(caps: Caps, hubUrl: string): Promise<number | null> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/dreaming/latest").catch(() => null)) as {
    latest?: { created_at?: string } | null;
  } | null;
  const t = Date.parse(out?.latest?.created_at ?? "");
  return Number.isFinite(t) && t > org.lastStartAt ? t : null;
}

export interface OrganizerTickResult {
  started?: { sessionId: string; trigger: OrganizerTrigger };
  archived?: string;
  running?: string;
  error?: string;
}

/** 見回りの各回に呼ぶ。終わったセッションを片付け、走らせる時なら1つだけ起こす */
export async function organizerTick(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<OrganizerTickResult> {
  await load(caps);
  const result: OrganizerTickResult = {};
  if (org.running) {
    const { sessionId, startedAt } = org.running;
    const session = await callRemoteTool(caps, "get_session", { session_id: sessionId }).catch(
      () => null,
    );
    const rec = asRecord(session);
    const bucket = session ? normalizeBucket(rec.status_bucket ?? rec.status) : "working";
    if (bucket === "working" && now - startedAt < ORGANIZER_MAX_RUN_MS) {
      result.running = sessionId;
      return result;
    }
    if (bucket === "working") {
      await callRemoteTool(caps, "interrupt_session", { session_id: sessionId }).catch(
        () => undefined,
      );
    }
    await callRemoteTool(caps, "archive_session", { session_id: sessionId }).catch(() => undefined);
    org.running = null;
    result.archived = sessionId;
    await persist(caps);
  }

  const jst = jstParts(now);
  const dailyDue = org.lastDailyDate !== jst.date && jst.minutes >= ORGANIZER_DAILY_AFTER_JST_MIN;
  const latest = await latestNewAnswer(caps, hubUrl);
  const instructionDue = latest !== null && now >= latest + ORGANIZER_GATHER_MS;
  const dreamingDue =
    !dailyDue && !instructionDue && (await latestNewDreaming(caps, hubUrl)) !== null;
  if (!dailyDue && !instructionDue && !dreamingDue) return result;
  const trigger: OrganizerTrigger = dailyDue
    ? "daily"
    : instructionDue
      ? "instruction"
      : "dreaming";

  try {
    const created = asRecord(
      await callRemoteTool(caps, "create_session", {
        environment_id: ORGANIZER_ENVIRONMENT_ID,
        prompt: organizerBrief(hubUrl, jst.date),
        title: "[qt] 記憶の整理役",
        tags: ["quartetto", "memory-organizer"],
      }),
    );
    const id = created.session_id ?? created.id;
    if (typeof id !== "string" || !id)
      throw new Error("create_session が session_id を返しませんでした");
    org.running = { sessionId: id, startedAt: now, trigger };
    org.lastStartAt = now;
    // 整理役は1回で指示の直しも洗い出しもするので、どちらで起こしても毎日の分を済ませたことにする
    // 0:30 前に cron の提案で起きた分も、その日の提案を扱ったので毎日の分に数える
    if (jst.minutes >= ORGANIZER_DAILY_AFTER_JST_MIN || trigger === "dreaming")
      org.lastDailyDate = jst.date;
    result.started = { sessionId: id, trigger };
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  await persist(caps);
  return result;
}

/** 整理役への指示書。入力は Hub の記録だけで、Conductor の会話は渡さない */
export function organizerBrief(hubUrl: string, today: string): string {
  const hub = hubUrl.replace(/\/+$/, "");
  return `# 記憶の整理役

あなたは Quartetto の記憶の整理役です。Conductor（人間とやりとりして作業を回す常駐のエージェント）の長期記憶を、Conductor の会話の外で整理します。Conductor の会話も文脈も持たず、入力は Hub の記録だけです。今日は ${today}（日本時間）です。

## Hub の使い方

- Hub は ${hub} の HTTP API です。curl で叩きます。認証の Authorization ヘッダーは、この環境のネットワークの設定で自動で付くので、自分で付けません。
- 書くときは \`-H 'content-type: application/json'\` を付けて JSON を送ります。
- 例: \`curl -sS '${hub}/v1/memories?status=active&touch=false'\`

## 読むもの

| 道 | 中身 |
|---|---|
| \`GET /v1/memories?status=active&touch=false\` | いまの記憶。\`touch=false\` を必ず付ける（付けないと、引かれていない記憶の見分けが壊れる） |
| \`GET /v1/memories?status=superseded&touch=false\` | 置き換え済みの記憶 |
| \`GET /v1/memory-reviews?status=answered\` | 人間の答えを待っている直し（自由記述の答えと、記憶を開いて出した指示） |
| \`GET /v1/memory-reviews?status=open\`・\`?status=applied\`・\`?status=dismissed\` | 出し済みの見直し |
| \`GET /v1/artifacts?kind=dreaming_proposal&limit=1\` | Hub の日次の dreaming が決まった規則で見つけた候補（食い違い・古い記憶など） |
| \`GET /v1/console/messages\` | 人間と Conductor の直近の発言（読むだけ） |
| \`GET /v1/journal/<YYYY-MM-DD>\` | その日の出来事（今日と昨日） |

## 1. 人間の答えどおりに記憶を直す（先にする）

\`status=answered\` の見直しを1件ずつ読みます。\`instruction\` が人間の言葉で、\`memory_ids\` が対象の記憶です。\`kind\` が \`instruction\` なら記憶を開いて出した指示、それ以外は見直しへの「自分で書く」の答えです。

- 書き直すときは置き換えで残します: \`POST /v1/memories/<古い記憶の id>/supersede\` に \`{"scope", "kind", "content", "source": "memory-review:<見直しの id>", "source_kind": "human"}\`。scope と kind は、指示に無ければ古い記憶のものを使います。
- 複数の記憶を1つにまとめるときは、1件を supersede でまとめた文に置き換え、残りを \`PATCH /v1/memories/<id>\` の \`{"status": "superseded"}\` にします。
- 新しく足すときは \`POST /v1/memories\` に同じ形で送ります。
- 消すのは、人間が消す・外すと言ったときだけです: \`PATCH /v1/memories/<id>\` の \`{"status": "deleted"}\`。
- 直し終えたら \`POST /v1/memory-reviews/<id>/applied\` で済みにします。
- 教訓・決定・好み（lesson・decision・preference）は、何をする・しないを${MEMORY_RULE_CONTENT_MAX}字までの1行で書きます。経緯・日付・発言は content に書きません（発言は quote に残ります）。事実（fact）は1件1事実で、1000字までです。人間の言葉を足したり狭めたりしません。
- 指示の意味が取れないときは、記憶を変えず、その見直しを済みにしないで残します。

## 2. 長すぎる教訓・決定・好みを書き直す

lesson・decision・preference で content が${MEMORY_RULE_CONTENT_MAX}字を超える記憶を、意味を変えずに、何をする・しないの1行（${MEMORY_RULE_CONTENT_MAX}字まで）へ書き直します。経緯・日付・発言・具体の場面は外します（発言は quote に残ります）。

- 置き換えで残します: \`POST /v1/memories/<古い記憶の id>/supersede\` に \`{"scope", "kind", "content", "source": "organizer:shorten", "source_kind", "utterance_id", "quote"}\`。content 以外は古い記憶のものをそのまま送ります。
- 事実（fact）は書き直しません。

## 3. 見直しの項目を作る

いまの記憶を全部読み、次のものを見つけたら \`POST /v1/memory-reviews\` で見直しの項目にします。人間が Console の記憶の画面で答えます。記憶そのものは変えません。

| kind | 出すもの | memory_ids | why | proposal |
|---|---|---|---|---|
| \`conflict\` | 同じ対象について逆のことを言っている2件（同じ行為の担い手が違う、同じ命題の肯定と否定）。語の重なりや主題の一致だけでは出さない | 古い・新しいの順の2件 | 何が逆かの1行 | 1つにまとめ直した文（書けるときだけ） |
| \`overlap\` | 同じことを言っている複数件 | 対象の全件 | なぜ重なるかの1行 | まとめた1つの文（必須） |
| \`empty\` | 何の話か読み取れない記録（「はい」だけ、など） | 対象の全件 | なぜ読み取れないか | なし |
| \`stale\` | 中身がもう当てはまらない記憶（後の記憶や決まりで変わった） | 1件 | なぜもう当てはまらないかの見立て | なし |

- 送る形: \`{"kind", "scope", "title", "why", "memory_ids", "proposal"}\`。title は一覧に出す1行（200字まで）、why は500字まで。scope は対象の記憶の scope です。
- dreaming の候補は手がかりにし、記憶を読んで確かめてから出します。
- 同じ記憶の組で、同じ kind の見直しがすでに open・answered にあれば出しません。applied・dismissed で人間が残す（\`choice\` が \`keep\`）と答えた組も出し直しません。
- 引かれていない日数だけで古いとは決めません。

## してはいけないこと

- 記憶と見直し以外（タスク・lease・agenda・判断のカード・Console の発言の pick や返事・イベント）には触りません。
- 人間への問いは作りません。リポジトリも変えません。
- Hub の記録に無いことを推測で書きません。

## 終わり方

最後に、直した見直しの数・作った見直しの数（kind ごと）・済みにできずに残した見直しとその理由を、短く書いて終えます。
`;
}

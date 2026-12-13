// 記憶の整理役 (docs/design/memory-review.md)。Conductor の会話の外の、新しいクラウドのセッションで1回ずつ走らせる
import { MEMORY_RULE_CONTENT_MAX } from "@quartetto/core/pure/memory-review";
import { asRecord, callRemoteTool, normalizeBucket } from "./adapters/claude-cloud.js";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { homeDir } from "./wake-queue.js";

/** 整理役を走らせる環境 (Default)。Hub の鍵は環境のネットワークの秘密で自動で付く */
export const ORGANIZER_ENVIRONMENT_ID = "env_011CUKawfvBMQFhHbEXpWPg9";
/** 整理役に読ませるリポジトリ。記憶を CLAUDE.md と仕組み (ガード・フック・Hub) に照らすためで、整理役は読むだけ */
export const ORGANIZER_REPO_URL = "https://github.com/void2610/quartetto";
/** 指示が来てから起こすまで待つ時間。間に次の指示が来たら、その時刻から数え直す */
export const ORGANIZER_GATHER_MS = 5 * 60_000;
/** 毎日の起こしは、Hub の dreaming (日本時間の日付が変わった最初の cron) の後にする */
export const ORGANIZER_DAILY_AFTER_JST_MIN = 30;
/** これより長く終わらないセッションは止まったとみなして片付ける (次を起こせなくなるため) */
export const ORGANIZER_MAX_RUN_MS = 2 * 60 * 60_000;
/** 人間の発言がこれだけ止んだら、会話から記憶を取り出す (Letta の sleep-time と同じく会話の切れ目で回す) */
export const ORGANIZER_QUIET_MS = 60 * 60_000;
export const ORGANIZER_FILE = ".local/share/quartetto/organizer.json";

/** 整理役が受け持つ agenda (見直しへの指示と dreaming の提案)。Conductor の起こしには出さない */
export function isOrganizerAgenda(a: { ref?: string | null }): boolean {
  const ref = a.ref ?? "";
  return ref.startsWith("mrv_") || ref.startsWith("dreaming:");
}

export type OrganizerTrigger = "daily" | "instruction" | "conversation" | "dreaming";

export interface OrganizerState {
  running: { sessionId: string; startedAt: number; trigger: OrganizerTrigger } | null;
  /** 毎日の起こしをした日本時間の日付 */
  lastDailyDate: string | null;
  lastStartAt: number;
  /** 人間の最後の Console の発言の時刻 */
  lastHumanAt: number;
  /** 最後に見た人間の訂正・苦情 (rule_candidate) の時刻 */
  lastRuleAt: number;
}

const initialState = (): OrganizerState => ({
  running: null,
  lastDailyDate: null,
  lastStartAt: 0,
  lastHumanAt: 0,
  lastRuleAt: 0,
});
let org: OrganizerState = initialState();
let loaded = false;
let noted = false;

export function resetOrganizer(next?: Partial<OrganizerState>): void {
  org = { ...initialState(), ...next };
  loaded = next !== undefined;
  noted = false;
}

/** 起こしの見回りと Console の待ち受けが見た、人間の発言と訂正・苦情の時刻を控える。Hub へは問い合わせない */
export function noteConversation(seen: { humanAt?: number; ruleAt?: number }): void {
  const before = [org.lastHumanAt, org.lastRuleAt];
  if (seen.humanAt !== undefined) org.lastHumanAt = Math.max(org.lastHumanAt, seen.humanAt);
  if (seen.ruleAt !== undefined) org.lastRuleAt = Math.max(org.lastRuleAt, seen.ruleAt);
  if (org.lastHumanAt !== before[0] || org.lastRuleAt !== before[1]) noted = true;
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
    // 読み込む前に控えた時刻を、残っていた古い時刻で戻さない
    org = {
      ...org,
      ...saved,
      lastHumanAt: Math.max(org.lastHumanAt, saved.lastHumanAt ?? 0),
      lastRuleAt: Math.max(org.lastRuleAt, saved.lastRuleAt ?? 0),
    };
  } catch {
    // 初めての起動
  }
}

async function persist(caps: Caps): Promise<void> {
  noted = false;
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

/** 最新の dreaming の提案が、最後に起こした後に作られていればその ref と時刻 (ms)。無ければ null */
async function latestNewDreaming(
  caps: Caps,
  hubUrl: string,
): Promise<{ ref: string; at: number } | null> {
  const out = (await hubGet(caps.fetch, hubUrl, "/v1/dreaming/latest").catch(() => null)) as {
    latest?: { ref?: string; created_at?: string } | null;
  } | null;
  const t = Date.parse(out?.latest?.created_at ?? "");
  if (!Number.isFinite(t) || t <= org.lastStartAt) return null;
  return { ref: out?.latest?.ref ?? "", at: t };
}

/** organizer_run の data.trigger の値。日次 (daily の起こしと、cron の dreaming の提案 ref が dreaming:<日付>) は "daily"、それ以外 (ボタンの dreaming・指示・会話) は "now" */
export function organizerRunTrigger(
  trigger: OrganizerTrigger,
  dreamingRef?: string | null,
): "daily" | "now" {
  if (trigger === "daily") return "daily";
  if (trigger === "dreaming" && dreamingRef && /^dreaming:\d{4}-\d{2}-\d{2}$/.test(dreamingRef))
    return "daily";
  return "now";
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
  const conversationDue =
    org.lastRuleAt > org.lastStartAt && now >= org.lastHumanAt + ORGANIZER_QUIET_MS;
  const dreaming =
    !dailyDue && !instructionDue && !conversationDue ? await latestNewDreaming(caps, hubUrl) : null;
  const dreamingDue = dreaming !== null;
  if (!dailyDue && !instructionDue && !conversationDue && !dreamingDue) {
    // 起動し直しても、人間の発言の時刻を忘れて60分を待たずに起こさないよう残す
    if (noted) await persist(caps);
    return result;
  }
  const trigger: OrganizerTrigger = dailyDue
    ? "daily"
    : instructionDue
      ? "instruction"
      : conversationDue
        ? "conversation"
        : "dreaming";

  try {
    const created = asRecord(
      await callRemoteTool(caps, "create_session", {
        environment_id: ORGANIZER_ENVIRONMENT_ID,
        source_url: ORGANIZER_REPO_URL,
        prompt: organizerBrief(hubUrl, jst.date, organizerRunTrigger(trigger, dreaming?.ref)),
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

/** 整理役への指示書。入力は Hub の記録だけで、Conductor の会話は渡さない。runTrigger は organizer_run の data.trigger にそのまま書く値 */
export function organizerBrief(
  hubUrl: string,
  today: string,
  runTrigger: "daily" | "now" = "now",
): string {
  const hub = hubUrl.replace(/\/+$/, "");
  return `# 記憶の整理役

あなたは Quartetto の記憶の整理役です。Conductor（人間とやりとりして作業を回す常駐のエージェント）の長期記憶を、Conductor の会話の外で整理します。Conductor の会話も文脈も持たず、入力は Hub の記録と、照らし合わせに使うリポジトリ（この作業フォルダ。読むだけ）です。今日は ${today}（日本時間）です。

## Hub の使い方

- Hub は ${hub} の HTTP API です。curl で叩きます。認証の Authorization ヘッダーは、この環境のネットワークの設定で自動で付くので、自分で付けません。
- 書くときは \`-H 'content-type: application/json'\` を付けて JSON を送ります。
- 例: \`curl -sS '${hub}/v1/memories?status=active&touch=false'\`

## 読むもの

| 道 | 中身 |
|---|---|
| \`GET /v1/artifacts?kind=organizer_run&order=created&limit=1\` | 前回の整理役の記録。その \`created_at\` が「前回」。無ければ直近24時間を「前回より後」とする |
| \`GET /v1/memories?status=active&touch=false\` | いまの記憶。\`touch=false\` を必ず付ける（付けないと、引かれていない記憶の見分けが壊れる） |
| \`GET /v1/memories?status=superseded&touch=false\` | 置き換え済みの記憶（\`change_reason\` に変えた理由） |
| \`GET /v1/memories?status=deleted&touch=false\` | 人間が自分で消した記憶。人間が要らないとした種類の手本として読む（手順3） |
| \`GET /v1/memory-reviews?status=answered\` | 人間の答えを待っている直し（自由記述の答えと、記憶を開いて出した指示） |
| \`GET /v1/memory-reviews?status=open\`・\`?status=applied\`・\`?status=dismissed\` | 出し済みの見直し |
| \`GET /v1/artifacts?kind=dreaming_proposal&limit=1\` | Hub の日次の dreaming が決まった規則で見つけた候補（食い違い・古い記憶など） |
| \`GET /v1/utterances?since=<前回の時刻>\` | 前回より後の人間の発言（\`id\` が utterance_id、\`text\` が発言） |
| \`GET /v1/console/messages\` | 人間と Conductor の直近の発言（読むだけ） |
| \`GET /v1/agenda\` | \`kind\` が \`rule_candidate\` のものが人間の訂正・苦情（済みも含めて読む。読むだけ） |
| \`GET /v1/journal/<YYYY-MM-DD>\` | その日の出来事（前回の日から今日まで） |
| リポジトリの \`CLAUDE.md\`・\`mods/\`・\`apps/hub/\`・\`docs/\` | Conductor の決まりと仕組み（ガード・フック・Hub の検証・mod の段）。記憶と照らすために読むだけ |

## 1. 人間の答えどおりに記憶を直す（先にする）

\`status=answered\` の見直しを1件ずつ読みます。\`instruction\` が人間の言葉で、\`memory_ids\` が対象の記憶です。\`kind\` が \`instruction\` なら記憶を開いて出した指示、それ以外は見直しへの「自分で書く」の答えです。

- 書き直すときは置き換えで残します: \`POST /v1/memories/<古い記憶の id>/supersede\` に \`{"scope", "kind", "content", "source": "memory-review:<見直しの id>", "source_kind": "human", "reason"}\`。scope と kind は、指示に無ければ古い記憶のものを使います。
- 複数の記憶を1つにまとめるときは、1件を supersede でまとめた文に置き換え、残りを \`PATCH /v1/memories/<id>\` の \`{"status": "superseded", "reason"}\` にします。
- 新しく足すときは \`POST /v1/memories\` に同じ形で送ります。
- 消すのは、人間が消す・外すと言ったときだけです: \`PATCH /v1/memories/<id>\` の \`{"status": "deleted", "reason"}\`。
- 直し終えたら \`POST /v1/memory-reviews/<id>/applied\` で済みにします。
- 教訓・決定・好み（lesson・decision・preference）は、何をする・しないを${MEMORY_RULE_CONTENT_MAX}字までの1行で書きます。経緯・日付・発言は content に書きません（発言は quote に残ります）。事実（fact）は1件1事実で、1000字までです。人間の言葉を足したり狭めたりしません。
- 指示の意味が取れないときは、記憶を変えず、その見直しを済みにしないで残します。
- \`reason\` は変えた理由の1行（200字まで）で、置き換え済み・消した古い行に残ります。どの直しにも付けます。

## 2. 会話から記憶を取り出す

前回より後の人間の発言・訂正・苦情（rule_candidate）・journal を読み、いまの記憶に入っていない人間の決め・訂正・好み・事実を \`POST /v1/memories\` で足します。

- 送る形: \`{"scope", "kind", "content", "source": "organizer:extract", "source_kind": "human", "quote", "utterance_id"}\`。quote には人間の発言をそのまま入れ、utterance_id は分かれば入れます。
- 同じ中身の記憶がすでにあれば足しません。手順3で外す種類に当たるものも足しません。
- 同じ種類の訂正が2回以上あれば、教訓（lesson）1件にまとめ、quote に両方の発言を入れます。
- Conductor への指示や作業の依頼そのもの（「〇〇して」）は記憶にしません。
- 人間の言葉を足したり狭めたりしません。

## 3. 要らない記憶を外す

人間はこれまでに、次の種類の記憶を自分で消したり、要らないと言ったりしています（\`status=deleted\` の記憶が手本です。「ねえ。これから永遠にそのルールを自分の記憶と振る舞いだけで守るの？」「教訓とかはこんなに具体的である必要ないだろ」とも言っています）。いまの記憶を全部読み、当たるものを外します。Conductor が自分で書き足すこと自体は正しく、書き足した分から要らないものを外すのがこの手順の役目です。

| 種類 | 見分け方 | reason の書き出し |
|---|---|---|
| CLAUDE.md の写し | 同じ意味の決まりが \`CLAUDE.md\` にある（言い回しが違っても同じ意味なら当たる） | \`CLAUDE.md の写し:\` と、その行の書き出し |
| 仕組みで守られている | ガード・フック・Hub の検証・mod の段が、同じことを止める・行う。\`mods/\` と \`apps/hub/\` を grep して確かめる | \`仕組みで守られている:\` と、ファイルの場所 |
| コードで読める実装の事実 | どう動くか・時間切れなどの値・コミットやファイルの場所など、コードか docs を読めば分かる | \`コードで読める:\` と、ファイルの場所 |
| 一回きりの出来事・作業の進み | 日付のついた障害、1台の一度きりの状態、調べた途中の経過、タスクの進み具合。次に同じ場面が来ても振る舞いを変えない | \`一回きりの出来事:\` と、何の件か |
| 中身の無い記録 | 「承認した」「案で確定」「〜という意向を示している」など、何をする・しないが読み取れない | \`中身が無い\` |

- 外すのは \`PATCH /v1/memories/<id>\` の \`{"status": "superseded", "reason"}\` です。消す（\`deleted\`）にはしません。
- 一般の決まりに、一回きりの経緯や場面がくっついている記憶は、決まりの部分だけの文に置き換えます: \`POST /v1/memories/<id>/supersede\` で \`source\` は \`organizer:drop\`、content 以外は元の記憶のものを送ります。
- \`CLAUDE.md\` と逆のことを言っている記憶は、\`CLAUDE.md\` を今の決まりとして、古くなった記憶と同じに扱います。
- 人間の言葉から作った記憶（\`source_kind\` が human）を自分で外すのは、「CLAUDE.md の写し」と「仕組みで守られている」に当たるときだけです。ほかの種類や \`CLAUDE.md\` との逆に当たると見たら、\`stale\` の見直しに出し、why に種類と根拠を書きます。
- ゲームやプロジェクトの名前に頼らない決まりが、そのプロジェクトの scope で書かれていたら、scope を \`global\` にした同じ文で置き換えます（\`source\` は \`organizer:scope\`）。人間は「カラリコじゃなくて全体」「署名の話は全体にしろ」と2回直させています。
- 根拠を確かめられないものは外しません。迷ったら残します。

## 4. 長すぎる教訓・決定・好みを書き直す

lesson・decision・preference で content が${MEMORY_RULE_CONTENT_MAX}字を超える記憶を、意味を変えずに、何をする・しないの1行（${MEMORY_RULE_CONTENT_MAX}字まで）へ書き直します。経緯・日付・発言・具体の場面は外します（発言は quote に残ります）。

- 置き換えで残します: \`POST /v1/memories/<古い記憶の id>/supersede\` に \`{"scope", "kind", "content", "source": "organizer:shorten", "source_kind", "utterance_id", "quote", "reason"}\`。content 以外は古い記憶のものをそのまま送ります。
- 事実（fact）は書き直しません。
- 手順3で外す種類に当たるものは、書き直さずに外します（短くすると \`CLAUDE.md\` の写しが残るだけになるため）。

## 5. 洗い出して直す

いまの記憶を全部読み、食い違い・重なり・古くなった記憶・中身の分からない記録を見つけたら、決められるものは自分で直し、決められないものだけを \`POST /v1/memory-reviews\` で見直しに出します。人間は Console の記憶の画面で見直しに答えます。

| 見つけたもの | 自分で直すとき | 見直しに出すとき |
|---|---|---|
| 食い違い（同じ対象について逆のことを言っている2件。語の重なりや主題の一致だけでは食い違いとしない） | 新しいほうに合わせ、古いほうを置き換え済みにする | 古いほうが \`source_kind\` human で、新しいほうが human でない（\`conflict\`） |
| 重なり（同じことを言っている複数件） | 情報の多い1つの文にまとめ、元を置き換え済みにする。人間の発言を含むなら \`source_kind\` は human | まとめると意味が変わる（\`overlap\`） |
| 古くなった記憶（後の記憶や決まりで変わった） | 変わったと Hub の記録で確かめられたら、まだ当てはまる部分だけの文に置き換える（無ければ置き換え済みにする） | 確かめられない（\`stale\`） |
| 中身の分からない記録（「はい」だけ、など） | 置き換え済みにする | 出さない |

- 置き換え済みにするのは \`PATCH /v1/memories/<id>\` の \`{"status": "superseded", "reason"}\`、文に置き換えるのは \`POST /v1/memories/<元の1件の id>/supersede\` で、\`source\` は直しの種類に合わせます（食い違い \`organizer:conflict\`・重なり \`organizer:merge\`・古くなった記憶 \`organizer:stale\`）。どの直しにも \`reason\` を1行付けます。
- 消す（\`deleted\`）のは人間が答えたときだけです。自分では消しません。
- 見直しの送る形: \`{"kind", "scope", "title", "why", "memory_ids", "proposal"}\`。title は一覧に出す1行（200字まで）、why は500字まで。scope は対象の記憶の scope です。\`conflict\` の memory_ids は古い・新しいの順の2件、\`stale\` は1件、\`overlap\` は対象の全件です。proposal はまとめた1つの文（\`overlap\` は必須、\`conflict\` は書けるときだけ）。
- dreaming の候補は手がかりにし、記憶を読んで確かめてから扱います。
- 人間が見直しで残す（\`choice\` が \`keep\`）と答えた組は直さず、出し直しません。同じ記憶の組で、同じ kind の見直しがすでに open・answered にあれば出しません。
- 引かれていない日数だけで古いとは決めません。

## 6. 記録を残す

最後に、その回に足した・直した・見直しに出したものを1件の記録に残します: \`PUT /v1/artifacts\` に \`{"kind": "organizer_run", "ref": "organizer:<日本時間の YYYY-MM-DD>T<HH:MM>", "data": {"trigger": "${runTrigger}", "extracted": [{"memory_id", "reason"}], "changed": [{"action", "old_ids", "new_id", "reason"}], "reviews": [{"id", "kind"}]}}\`。ref の時刻は \`TZ=Asia/Tokyo date +%Y-%m-%dT%H:%M\` で取ります。data.trigger は、あなたを起こしたきっかけの種類で、この指示書で渡された値 "${runTrigger}" をそのまま書きます（自分で選び直しません）。changed の action は \`answer\`（手順1）・\`drop\`・\`scope\`（手順3）・\`shorten\`・\`conflict\`・\`merge\`・\`stale\`・\`empty\` のどれかで、置き換え済みにしただけなら new_id は null です。何もしなかった回も、空の配列で残します。

## してはいけないこと

- 記憶・見直し・organizer_run の記録より他には書きません（タスク・lease・agenda・判断のカード・Console の発言の pick や返事・イベントには書かない）。agenda と Console は読むだけです。
- 人間への問いは作りません。リポジトリは読むだけで、変えません（コミット・push・PR をしない）。
- Hub の記録に無いことを推測で書きません。

## 終わり方

最後に、取り出した記憶の数・外した数（種類ごと）・直した数（種類ごと）・作った見直しの数（kind ごと）・済みにできずに残した見直しとその理由を、短く書いて終えます。
`;
}

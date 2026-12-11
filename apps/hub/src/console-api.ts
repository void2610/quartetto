// Hub が export する ConsoleApi (CN-03)。サービスバインディングの RPC だけで呼ばれ、
// 外には公開されない。本体は console-service.ts。
import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  ConsoleAgendaListQuery,
  ConsoleArtifactQuery,
  ConsoleConversationCursor,
  ConsoleMemoryCreate,
  ConsoleMemoryReviewAnswer,
  ConsoleMessage,
  ConsoleMessageCreate,
} from "@quartetto/core/pure/console";
import {
  type PowerAction,
  relayPowerSend,
  requestConductorPower,
  reviveConductorIfDown,
} from "./conductor-power.js";
import { consoleInboxClient } from "./console-inbox.js";
import { type RelayStatusFn, createConsoleService } from "./console-service.js";
import type { Env } from "./env.js";

export class ConsoleApi extends WorkerEntrypoint<Env> {
  private service() {
    // CN-12 (1): 伝言を足したら ConsoleInbox に知らせる (バインディングが無い環境では知らせない)
    const notify = this.env.CONSOLE_INBOX ? () => consoleInboxClient(this.env).notify() : undefined;
    // CN-23: executors のつながりは RelayHub の /status に聞く
    const relayStatus: RelayStatusFn | undefined = this.env.RELAY_HUB
      ? async (host: string) => {
          const stub = this.env.RELAY_HUB?.getByName(host);
          if (!stub) return false;
          const res = await stub.fetch(
            new Request(`https://relay/v1/relay/${encodeURIComponent(host)}/status`),
          );
          if (!res.ok) return false;
          const body = (await res.json()) as { agent_connected?: unknown };
          return body.agent_connected === true;
        }
      : undefined;
    // CN-25: Console の長い待ち受けも同じ ConsoleInbox で待つ
    const wait = this.env.CONSOLE_INBOX
      ? (timeoutMs: number) => consoleInboxClient(this.env).wait(timeoutMs)
      : undefined;
    const send = relayPowerSend(this.env);
    const power = send
      ? (action: PowerAction) => requestConductorPower(this.env.DB, action, send)
      : undefined;
    return createConsoleService(this.env.DB, notify, relayStatus, wait, power);
  }
  async summary() {
    return this.service().summary();
  }
  async agenda() {
    return this.service().agenda();
  }
  /** 控えの画面の1ページ (判断のカード以外、30件ずつ) */
  async agendaList(query: ConsoleAgendaListQuery) {
    return this.service().agendaList(query);
  }
  async tasks() {
    return this.service().tasks();
  }
  async finishedTasks(projectId: string | null, limit?: number, offset?: number) {
    return this.service().finishedTasks(projectId, limit, offset);
  }
  async leases() {
    return this.service().leases();
  }
  async prs() {
    return this.service().prs();
  }
  async events() {
    return this.service().events();
  }
  async projects() {
    return this.service().projects();
  }
  async executors() {
    return this.service().executors();
  }
  async pools() {
    return this.service().pools();
  }
  async agents() {
    return this.service().agents();
  }
  async hosts() {
    return this.service().hosts();
  }
  async task(id: string) {
    return this.service().task(id);
  }
  async executor(id: string) {
    return this.service().executor(id);
  }
  async agent(id: string) {
    return this.service().agent(id);
  }
  async host(id: string) {
    return this.service().host(id);
  }
  async searchTasks(q: string) {
    return this.service().searchTasks(q);
  }
  async snapshot() {
    return this.service().snapshot();
  }
  async conversationBefore(before: ConsoleConversationCursor, limit: number) {
    return this.service().conversationBefore(before, limit);
  }
  async postMessage(input: ConsoleMessageCreate): Promise<ConsoleMessage> {
    const message = await this.service().postMessage(input);
    const send = relayPowerSend(this.env);
    // 起こし直しの失敗で人間の発言を失敗にしない
    if (send) {
      await reviveConductorIfDown(this.env.DB, send).catch((err: unknown) => console.error(err));
    }
    return message;
  }

  /** Console の起動・終了ボタン */
  async conductorPower(action: PowerAction) {
    return this.service().conductorPower(action);
  }

  /** CN-29: answer の取り消し */
  async unanswer(ref: string) {
    return this.service().unanswer(ref);
  }

  /** FIX-58: プロジェクトの目印と表示名だけを変える */
  async updateProjectLabel(
    id: string,
    input: { emoji: string | null; display_name: string | null },
  ) {
    return this.service().updateProjectLabel(id, input);
  }

  /** FIX-66: プロジェクトの並びをまとめて保存する */
  async reorderProjects(ids: string[]) {
    return this.service().reorderProjects(ids);
  }

  /** 左の一覧からプロジェクトを隠す・戻す */
  async setProjectHidden(id: string, hidden: boolean) {
    return this.service().setProjectHidden(id, hidden);
  }

  /** 実行先の使う／使わない・同時に動かせる数を変える */
  async updateExecutorSettings(
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ) {
    return this.service().updateExecutorSettings(id, input);
  }

  /** エージェントの使う／使わない・同時に動かせる数を変える */
  async updateAgentSettings(id: string, input: { enabled?: unknown; max_concurrency?: unknown }) {
    return this.service().updateAgentSettings(id, input);
  }

  /** 台の使う／使わない・同時に動かせる数を変える */
  async updateHostSettings(id: string, input: { enabled?: unknown; max_concurrency?: unknown }) {
    return this.service().updateHostSettings(id, input);
  }

  /** 実行先の優先の順をまとめて保存する */
  async reorderExecutors(ids: string[]) {
    return this.service().reorderExecutors(ids);
  }

  /** エージェントの優先の順をまとめて保存する */
  async reorderAgents(ids: string[]) {
    return this.service().reorderAgents(ids);
  }

  /** 台の優先の順をまとめて保存する */
  async reorderHosts(ids: string[]) {
    return this.service().reorderHosts(ids);
  }

  /** CN-26: 添付の実体 (Console の画像表示と mod の取得の両方が使う) */
  async attachment(id: string) {
    return this.service().attachment(id);
  }

  async media(id: string, range: string | null) {
    if (!/^med_[0-9a-f]{16}$/.test(id) || !this.env.MEDIA_STORE) {
      return { status: 404, headers: {}, body: null };
    }
    const res = await this.env.MEDIA_STORE.getByName("media").fetch(`https://media/${id}`, {
      headers: range ? { Range: range } : {},
    });
    const headers: Record<string, string> = {};
    for (const key of [
      "Content-Type",
      "Content-Length",
      "Content-Range",
      "Accept-Ranges",
      "Cache-Control",
    ]) {
      const v = res.headers.get(key);
      if (v) headers[key] = v;
    }
    const body =
      res.status === 200 || res.status === 206 ? new Uint8Array(await res.arrayBuffer()) : null;
    return { status: res.status, headers, body };
  }

  /** CN-25: 返事・伝言・様子の変化を待つ (最大25秒) */
  async waitForChange(timeoutMs: number) {
    return this.service().waitForChange(timeoutMs);
  }

  /** 記憶の画面の中身 (active と置き換え済みの記憶、答え待ちの見直し) */
  async memoryData() {
    return this.service().memoryData();
  }

  /** 「いま整理する」: dreaming をその場で回す (POST /v1/dreaming/run と同じ) */
  async runDreaming() {
    return this.service().runDreaming();
  }

  /** 見直しに答える (POST /v1/memory-reviews/:id/answer と同じ直し) */
  async answerMemoryReview(id: string, input: ConsoleMemoryReviewAnswer) {
    return this.service().answerMemoryReview(id, input);
  }

  /** 記憶への指示 (POST /v1/memories/:id/instruction と同じ直し) */
  async memoryInstruction(memoryId: string, text: string) {
    return this.service().memoryInstruction(memoryId, text);
  }

  /** 記憶を足す (POST /v1/memories と同じ。人間が Console で足したもの) */
  async addMemory(input: ConsoleMemoryCreate) {
    return this.service().addMemory(input);
  }

  /** 記憶を消す (PATCH /v1/memories/:id {status: "deleted"} と同じ) */
  async deleteMemory(id: string) {
    return this.service().deleteMemory(id);
  }

  /** タスクを消す (PATCH /v1/tasks/:id {status: "cancelled"} と同じ) */
  async cancelTask(id: string) {
    return this.service().cancelTask(id);
  }

  /** 成果物の画面の1ページ */
  async artifacts(query: ConsoleArtifactQuery) {
    return this.service().artifacts(query);
  }
}

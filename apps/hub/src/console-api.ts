// Hub が export する ConsoleApi (CN-03)。サービスバインディングの RPC だけで呼ばれ、
// 外には公開されない。本体は console-service.ts。
import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  ConsoleAgendaChange,
  ConsoleAgendaListQuery,
  ConsoleArtifactQuery,
  ConsoleConversationCursor,
  ConsoleMemoryCreate,
  ConsoleMemoryReviewAnswer,
  ConsoleMessage,
  ConsoleMessageCreate,
} from "@quartetto/core/pure/console";
import type {
  RunnerChange,
  RunnerConsole,
  WorkspaceChange,
} from "@quartetto/core/pure/runner-setup";
import type { InstructionInput } from "@quartetto/core/pure/worker-instruction";
import {
  type PowerAction,
  relayPowerSend,
  requestConductorPower,
  reviveConductorIfDown,
} from "./conductor-power.js";
import { consoleInboxClient, notifyConsoleView } from "./console-inbox.js";
import { createConsoleService } from "./console-service.js";
import type { Env } from "./env.js";
import { createTaskEventScheduler } from "./mcp-events.js";
import { changeRunner, runnerDevices } from "./runner-devices.js";
import { readyRunners } from "./runner-hosts.js";
import { inviteRunner } from "./runner-invitations.js";
import { changeWorkspace } from "./workspace-settings.js";

export class ConsoleApi extends WorkerEntrypoint<Env> implements RunnerConsole {
  private service() {
    // CN-12 (1): 伝言を足したら ConsoleInbox に知らせる (バインディングが無い環境では知らせない)
    const notify = this.env.CONSOLE_INBOX ? () => consoleInboxClient(this.env).notify() : undefined;
    // CN-23: 台のつながりは D1 の relay_agent_status を読む (RelayHub は呼ばない)
    // CN-25: Console の長い待ち受けも同じ ConsoleInbox で待つ
    const wait = this.env.CONSOLE_INBOX
      ? (timeoutMs: number) => consoleInboxClient(this.env).wait(timeoutMs, "view")
      : undefined;
    const send = relayPowerSend(this.env);
    const power = send
      ? (action: PowerAction) => requestConductorPower(this.env.DB, action, send)
      : undefined;
    return createConsoleService(this.env.DB, {
      runners: () => readyRunners(this.env),
      notifyInbox: notify,
      waitInbox: wait,
      conductorPower: power,
      scheduleTaskEvent: createTaskEventScheduler(this.env, this.ctx),
    });
  }
  async summary() {
    return this.service().summary();
  }
  async agenda() {
    return this.service().agenda();
  }
  /** 確認事項の画面の1ページ (判断のカード以外、30件ずつ) */
  async agendaList(query: ConsoleAgendaListQuery) {
    return this.service().agendaList(query);
  }
  async changeAgenda(change: ConsoleAgendaChange) {
    return this.service().changeAgenda(change);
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
  async pools() {
    return this.service().pools();
  }
  async agents() {
    return this.service().agents();
  }
  async hosts() {
    return this.service().hosts();
  }
  async runnerDevices() {
    return { hub_url: this.env.RUNNER_HUB_URL ?? null, devices: await runnerDevices(this.env) };
  }
  async changeRunner(input: RunnerChange) {
    return changeRunner(this.env, input);
  }
  async inviteRunner(host: string) {
    return inviteRunner(this.env, host);
  }
  async changeWorkspace(input: WorkspaceChange) {
    const result = await changeWorkspace(this.env.DB, input);
    await notifyConsoleView(this.env);
    return result;
  }
  async connectionKeys() {
    return this.service().connectionKeys();
  }
  async providers() {
    return this.service().providers();
  }
  async task(id: string) {
    return this.service().task(id);
  }
  async submitWorkerInstruction(input: InstructionInput) {
    return this.service().submitWorkerInstruction(input);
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

  /** エージェントの使う／使わない・同時に動かせる数を変える */
  async updateAgentSettings(
    id: string,
    input: { is_primary?: unknown; enabled?: unknown; max_concurrency?: unknown },
  ) {
    return this.service().updateAgentSettings(id, input);
  }

  /** 台の使う／使わない・同時に動かせる数を変える */
  async updateHostSettings(id: string, input: { enabled?: unknown; max_concurrency?: unknown }) {
    return this.service().updateHostSettings(id, input);
  }

  /** 提供先の使う／使わない・同時に動かせる数を変える */
  async updateProviderSettings(
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ) {
    return this.service().updateProviderSettings(id, input);
  }

  /** 提供先の優先の順をまとめて保存する */
  async reorderProviders(ids: string[]) {
    return this.service().reorderProviders(ids);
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

  /** 整理役の担当の保存 (PUT /v1/organizer/settings と同じ判定) */
  async updateOrganizerSettings(input: {
    agent_id: string | null;
    provider_id: string | null;
    host_id: string | null;
  }) {
    return this.service().updateOrganizerSettings(input);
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

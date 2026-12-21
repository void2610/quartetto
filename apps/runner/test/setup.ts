// 設定の口の控えは mod のプロセス内で共有されるため、試験ごとに新しいプロセスの状態へ戻す。
// 試験ごとに偽 Hub の応答が変わるのに前の試験の控えが残ると、順序で結果が変わってしまう。
import { beforeEach } from "vitest";
import { clearHubConfigCache } from "../src/hub-client.js";
import { state } from "../src/state.js";

beforeEach(() => {
  state.operations = {
    repository: "sample-team/quartetto",
    runner_owners: ["sample-team-org", "sample-team"],
    organizer_environment_id: "env_demo",
  };
  clearHubConfigCache();
});

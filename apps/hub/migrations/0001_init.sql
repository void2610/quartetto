-- 0080 までの番号は、先に作られた Hub で適用済みになっている。次の移行は 0081 から付ける

CREATE TABLE pools (
  id TEXT PRIMARY KEY,
  capacity INTEGER CHECK (capacity IS NULL OR capacity >= 1),
  paused_until TEXT,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  usage TEXT,
  usage_paused_until TEXT,
  usage_failed_at TEXT,
  usage_failure TEXT
);

-- 組めるかは表に持たず、agents.needs が hosts.labels に含まれるかで決める (docs/design/agents-hosts.md)
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  pool_id TEXT REFERENCES pools(id),
  needs TEXT NOT NULL,
  abilities TEXT NOT NULL,
  max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency >= 1),
  config TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  start TEXT NOT NULL CHECK (start IN ('relay', 'container')),
  labels TEXT NOT NULL,
  labels_reported_at TEXT,
  max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency >= 1),
  one_lease_per_project INTEGER NOT NULL CHECK (one_lease_per_project IN (0, 1)),
  access_policy TEXT,
  config TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  report TEXT,
  report_notes TEXT
);

-- 枠と同時数は提供先ごとに持つ (有料の契約と無料の提供元は別の財布のため)
CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pool_id TEXT REFERENCES pools(id),
  base_url TEXT,
  auth_env TEXT NOT NULL CHECK (auth_env IN ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN')),
  api_key_file TEXT NOT NULL,
  model TEXT,
  max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 1 行に限り、切り替えと同時に前のプライマリを元の優先順位に戻す
CREATE TABLE primary_agent (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  emoji TEXT,
  display_name TEXT,
  sort_order INTEGER,
  hidden_at TEXT
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  parent_id TEXT REFERENCES tasks(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  notes TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX tasks_parent ON tasks(parent_id);
CREATE INDEX tasks_project ON tasks(project_id);
CREATE INDEX tasks_status ON tasks(status);
-- デプロイ待ちのタスクを古い順に引く。status だけの索引だと並べ替えで全体を読む
CREATE INDEX tasks_status_updated ON tasks (status, updated_at);
CREATE INDEX tasks_updated ON tasks(updated_at);

-- 状態ごとのタスク数。GROUP BY は終わったタスクも毎回すべて読むため、トリガーで数えておく
CREATE TABLE task_status_counts (
  status TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);

CREATE TABLE leases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT REFERENCES tasks(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  external_ref TEXT NOT NULL DEFAULT '{}',
  acquired_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_at TEXT,
  release_reason TEXT,
  activity_text TEXT,
  last_activity_at TEXT,
  agent_id TEXT REFERENCES agents(id),
  host_id TEXT REFERENCES hosts(id),
  provider_id TEXT REFERENCES providers(id),
  instruction_revision INTEGER NOT NULL DEFAULT 0,
  instruction_pending INTEGER NOT NULL DEFAULT 0,
  instruction_closed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX leases_agent_active ON leases(status, agent_id);
CREATE INDEX leases_host_active ON leases(status, host_id, project_id);
CREATE INDEX leases_provider_active ON leases(status, provider_id);
-- 提供先ごとの使用数と最後に使った時刻を、lease 全体を読まずに引く
CREATE INDEX leases_provider_used ON leases(provider_id, acquired_at);
CREATE INDEX leases_task ON leases(task_id);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT REFERENCES tasks(id),
  lease_id TEXT REFERENCES leases(id),
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX events_lease ON events(lease_id, seq);
-- lease ごとの最新の worker.status を 1 行だけ読む。type の索引を選ぶと全件読む
CREATE INDEX events_lease_type ON events(lease_id, type, seq);
CREATE INDEX events_task ON events(task_id, seq);
CREATE INDEX events_type_created ON events(type, created_at);
CREATE INDEX events_type_seq ON events(type, seq);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  lease_id TEXT REFERENCES leases(id),
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  state TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (kind, ref)
);
-- デプロイの記録が含むコミットを持つタスクだけを決め直すため、data.deploy.sha で引く
CREATE INDEX artifacts_deploy_sha
  ON artifacts (json_extract(data, '$.deploy.sha'))
  WHERE kind = 'commit';
CREATE INDEX artifacts_kind_created ON artifacts(kind, created_at);
CREATE INDEX artifacts_kind_state ON artifacts(kind, state);
CREATE INDEX artifacts_task ON artifacts(task_id);
CREATE INDEX artifacts_updated ON artifacts(updated_at);

CREATE TABLE connection_keys (
  id TEXT PRIMARY KEY NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('hub','relay','runner','request')),
  device TEXT NOT NULL,
  invitation_hash TEXT UNIQUE,
  invitation_expires_at TEXT NOT NULL,
  key_hash TEXT UNIQUE,
  created_at TEXT NOT NULL,
  redeemed_at TEXT,
  revoked_at TEXT
);
CREATE INDEX connection_keys_device ON connection_keys(device, created_at);

CREATE TABLE runner_invitations (
  host_id TEXT PRIMARY KEY NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL
);

-- 中継の端末鍵だけではタスクを実行できない。管理者が承認した鍵だけを connection_keys に登録する
CREATE TABLE runner_nodes (
  host_id TEXT PRIMARY KEY NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL UNIQUE,
  pending_hash TEXT UNIQUE,
  relay_key_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  checked_at TEXT,
  health TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  CHECK (pending_hash IS NULL OR enabled = 0)
);

-- 中継の接続の有無。問い合わせのたびに RelayHub (Durable Object) を起こさないよう、接続と切断のときに書く
CREATE TABLE relay_agent_status (
  host TEXT PRIMARY KEY,
  connected INTEGER NOT NULL CHECK (connected IN (0, 1)),
  updated_at TEXT NOT NULL
);

-- 鍵の平文は発行時に 1 度だけ返し、ここには SHA-256 だけを置く
CREATE TABLE muse_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  hosts TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

-- 再試行では前の lease の結果を残し、同時進行だけを禁止する
CREATE TABLE worker_starts (
  request_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  input TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','starting','running','held','failed','finished')),
  reason TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  host_id TEXT,
  lease_id TEXT UNIQUE REFERENCES leases(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  control TEXT CHECK(control IN ('cancel','close','interrupt')),
  branch_override TEXT,
  previous_lease_id TEXT REFERENCES leases(id),
  requester TEXT
);
CREATE UNIQUE INDEX worker_starts_active ON worker_starts(task_id) WHERE status IN ('queued','starting','running','held');
CREATE INDEX worker_starts_history ON worker_starts(task_id,created_at DESC);
CREATE INDEX worker_starts_owner ON worker_starts(host_id,status);
CREATE INDEX worker_starts_queue ON worker_starts(status,updated_at);
CREATE UNIQUE INDEX worker_starts_reuse ON worker_starts(previous_lease_id) WHERE previous_lease_id IS NOT NULL;

-- Runner の保留報告の控え。カードの権限や人の承認そのものではない
CREATE TABLE worker_approval_observations (
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES worker_starts(request_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  start_version INTEGER NOT NULL CHECK (start_version > 0),
  observed_at TEXT NOT NULL
);

CREATE TABLE worker_instructions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  lease_id TEXT NOT NULL REFERENCES leases(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  text TEXT NOT NULL,
  timing TEXT NOT NULL CHECK (timing IN ('midway','after_turn')),
  state TEXT NOT NULL CHECK (state IN ('queued','sending','delivered','failed','unknown')),
  delivery_id TEXT UNIQUE,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  receipt_pending INTEGER NOT NULL DEFAULT 0 CHECK (receipt_pending IN (0,1))
);
CREATE INDEX worker_instructions_lease ON worker_instructions(lease_id,seq);
CREATE INDEX worker_instructions_pending ON worker_instructions(lease_id,seq) WHERE state IN ('queued','sending');
CREATE INDEX worker_instructions_task ON worker_instructions(task_id,seq);

CREATE TABLE external_start_inbox (
  client_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  input TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','refused')),
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  mcp_owner TEXT,
  PRIMARY KEY (client_id, request_id)
);
CREATE INDEX external_start_inbox_pending ON external_start_inbox(status, created_at, client_id, request_id);

-- 既存のタスクへの起動は、新しく認可された MCP の依頼だけが結び付けられる
CREATE TABLE mcp_existing_task_starts (
  run_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  expected_updated_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  source_request_id TEXT,
  source_lease_id TEXT,
  source_version INTEGER,
  UNIQUE(client_id,request_id),
  FOREIGN KEY(client_id,request_id) REFERENCES external_start_inbox(client_id,request_id) ON DELETE CASCADE
);

-- タスクを消した後の再送で作り直さないよう、task_id は外部キーにしない
CREATE TABLE mcp_task_write_requests (
  principal_digest TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  task_id TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (principal_digest, project_id, request_id)
);

CREATE TABLE mcp_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed','worker.status','worker.needs_input','instruction.status','loop.tick')),
  target TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_digest TEXT NOT NULL,
  previous_secret_ciphertext TEXT,
  previous_secret_until INTEGER,
  verified_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  loop_interval_ms INTEGER,
  loop_next_at INTEGER,
  CHECK ((event_name='loop.tick' AND project_id IS NULL AND loop_interval_ms BETWEEN 60000 AND 86400000
    AND loop_interval_ms IS NOT NULL AND loop_next_at IS NOT NULL)
    OR (event_name<>'loop.tick' AND project_id IS NOT NULL AND loop_interval_ms IS NULL AND loop_next_at IS NULL))
);
CREATE INDEX mcp_event_subscriptions_expiry ON mcp_event_subscriptions(expires_at);
CREATE INDEX mcp_event_subscriptions_filter ON mcp_event_subscriptions(project_id,event_name,expires_at);
CREATE INDEX mcp_event_subscriptions_loop ON mcp_event_subscriptions(loop_next_at) WHERE event_name='loop.tick';
CREATE INDEX mcp_event_subscriptions_loop_owner ON mcp_event_subscriptions(principal_id,target) WHERE event_name='loop.tick';

CREATE TABLE mcp_task_events (
  id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL CHECK (event_name IN ('task.stalled','task.completed','worker.status','worker.needs_input','instruction.status','loop.tick')),
  project_id TEXT,
  task_id TEXT,
  lease_id TEXT,
  activity_at TEXT,
  occurred_at TEXT NOT NULL,
  lifecycle_status TEXT,
  instruction_seq INTEGER,
  UNIQUE(event_name,lease_id,activity_at),
  CHECK ((event_name='loop.tick' AND project_id IS NULL AND task_id IS NULL AND activity_at IS NOT NULL)
    OR (event_name<>'loop.tick' AND project_id IS NOT NULL AND task_id IS NOT NULL)),
  CHECK (
    (event_name='worker.status' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status IN ('starting','running','held','needs_input','usage_limited','finished','failed') AND instruction_seq IS NULL)
    OR (event_name='worker.needs_input' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status='needs_input' AND instruction_seq IS NULL)
    OR (event_name='instruction.status' AND lease_id IS NOT NULL AND lifecycle_status IS NOT NULL
      AND lifecycle_status IN ('delivered','failed','unknown') AND instruction_seq IS NOT NULL)
    OR (event_name IN ('task.stalled','task.completed','loop.tick') AND lifecycle_status IS NULL AND instruction_seq IS NULL)
  )
);
CREATE INDEX mcp_task_events_retention ON mcp_task_events(occurred_at);
CREATE INDEX mcp_task_events_task_occurrence ON mcp_task_events(task_id,occurred_at);

CREATE TABLE mcp_event_deliveries (
  event_id TEXT NOT NULL REFERENCES mcp_task_events(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES mcp_event_subscriptions(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','failed')),
  response_code INTEGER,
  PRIMARY KEY(event_id,subscription_id)
);
CREATE INDEX mcp_event_deliveries_claim ON mcp_event_deliveries(claim_id) WHERE claim_id IS NOT NULL;
CREATE INDEX mcp_event_deliveries_due ON mcp_event_deliveries(status,due_at);
CREATE INDEX mcp_event_deliveries_subscription ON mcp_event_deliveries(subscription_id);

CREATE TABLE mcp_task_progress_samples (
  lease_id TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
  progress_at TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX mcp_task_progress_expiry ON mcp_task_progress_samples(last_seen);

-- MCP から頼まれた再起動。Runner が poll で受け取り、結果を書き戻す
CREATE TABLE host_restarts (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  mcp_owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('runner', 'muse')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  reason TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (client_id, mcp_owner, request_id)
);
CREATE INDEX host_restarts_open ON host_restarts (host_id, status, created_at)
  WHERE status IN ('pending', 'running');

CREATE TABLE github_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE idempotency (
  key TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 期限の切れた持ち主の解放で、新しい持ち主の印を消さないための更新できる印
CREATE TABLE usage_monitor (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Hub を置いている Cloudflare の 1 日ごとの使用量。Monitor が書き、Console が読む
CREATE TABLE platform_usage (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  days TEXT NOT NULL,
  measured_at TEXT NOT NULL
);

CREATE VIEW dispatch_agents AS
SELECT a.*, EXISTS(SELECT 1 FROM primary_agent p WHERE p.agent_id=a.id) AS is_primary FROM agents a;

CREATE VIEW pool_state AS
 SELECT id, capacity, description, usage, usage_failed_at, usage_failure, created_at, updated_at,
        paused_until AS manual_paused_until, usage_paused_until,
        CASE WHEN paused_until IS NULL OR usage_paused_until > paused_until
             THEN usage_paused_until ELSE paused_until END AS paused_until
 FROM pools;

CREATE TRIGGER invalidate_runner_root AFTER UPDATE OF config ON hosts
WHEN json_extract(OLD.config,'$.repo_root') IS NOT json_extract(NEW.config,'$.repo_root')
  OR json_extract(OLD.config,'$.ssh_host') IS NOT json_extract(NEW.config,'$.ssh_host')
BEGIN
  UPDATE runner_nodes SET revision=revision+1,checked_at=NULL,health=NULL
    WHERE host_id=NEW.id AND enabled=1;
END;

-- 設定の変更と同時に、変わった端末とプロジェクトの検査結果だけを捨てる
CREATE TRIGGER invalidate_project_workspace AFTER UPDATE OF config,repo,status ON projects
WHEN OLD.repo IS NOT NEW.repo OR OLD.status IS NOT NEW.status
  OR json_extract(OLD.config,'$.local') IS NOT json_extract(NEW.config,'$.local')
  OR json_extract(OLD.config,'$.repo_paths') IS NOT json_extract(NEW.config,'$.repo_paths')
BEGIN
  UPDATE runner_nodes SET revision=revision+1,health=json_remove(health,'$.projects."'||NEW.id||'"')
    WHERE enabled=1 AND (OLD.repo IS NOT NEW.repo OR OLD.status IS NOT NEW.status
      OR json_extract(OLD.config,'$.local') IS NOT json_extract(NEW.config,'$.local')
      OR json_extract(OLD.config,'$.repo_paths."'||host_id||'"') IS NOT json_extract(NEW.config,'$.repo_paths."'||host_id||'"'));
END;

-- Worker の報告では終わらせず、タスクが done になった書き込みと同時に 1 回だけ出す
CREATE TRIGGER mcp_task_completed AFTER UPDATE OF status ON tasks
WHEN OLD.status<>'done' AND NEW.status='done' AND NEW.project_id IS NOT NULL BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,occurred_at)
    SELECT 'evt_'||lower(hex(randomblob(16))),'task.completed',NEW.project_id,NEW.id,NEW.updated_at
    WHERE EXISTS (SELECT 1 FROM mcp_event_subscriptions WHERE project_id=NEW.project_id
      AND event_name='task.completed' AND expires_at>unixepoch()*1000);
END;

CREATE TRIGGER task_status_counts_ad AFTER DELETE ON tasks BEGIN
  UPDATE task_status_counts SET n = n - 1 WHERE status = old.status;
  DELETE FROM task_status_counts WHERE status = old.status AND n <= 0;
END;

CREATE TRIGGER task_status_counts_ai AFTER INSERT ON tasks BEGIN
  INSERT INTO task_status_counts (status, n) VALUES (new.status, 1)
    ON CONFLICT(status) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER task_status_counts_au AFTER UPDATE OF status ON tasks WHEN old.status IS NOT new.status BEGIN
  UPDATE task_status_counts SET n = n - 1 WHERE status = old.status;
  DELETE FROM task_status_counts WHERE status = old.status AND n <= 0;
  INSERT INTO task_status_counts (status, n) VALUES (new.status, 1)
    ON CONFLICT(status) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER worker_instructions_cancel AFTER UPDATE OF status ON tasks
WHEN new.status IN ('cancelled','done') AND new.status<>old.status BEGIN
  UPDATE worker_instructions SET state=CASE state WHEN 'queued' THEN 'failed' ELSE 'unknown' END,
    detail='タスクが終了しました', updated_at=new.updated_at WHERE task_id=old.id AND state IN ('queued','sending');
END;

-- どの経路で更新しても、内容が変わったときだけ経過に残す
CREATE TRIGGER leases_worker_activity AFTER UPDATE OF activity_text ON leases
WHEN new.activity_text IS NOT NULL AND new.activity_text IS NOT old.activity_text AND new.status='active' BEGIN
  INSERT INTO events(task_id,lease_id,type,payload,created_at)
    VALUES (new.task_id,new.id,'worker.activity',json_object('agent_id',new.agent_id,'text',new.activity_text),new.updated_at);
END;

-- 返却や取り消しの後に、別の作業へ待機中の指示を持ち越さない
CREATE TRIGGER worker_instructions_release AFTER UPDATE OF status,task_id ON leases
WHEN old.instruction_pending>0 AND (new.status='released' OR new.task_id IS NOT old.task_id) BEGIN
  UPDATE worker_instructions SET state=CASE state WHEN 'queued' THEN 'failed' ELSE 'unknown' END,
    detail='作業が終了しました', updated_at=new.updated_at WHERE lease_id=old.id AND state IN ('queued','sending');
END;

-- 招待を引き換えた瞬間に実行用の鍵を切り替え、新しい端末から作業先の確認を受け直す
CREATE TRIGGER rotate_runner_key AFTER UPDATE OF redeemed_at ON connection_keys
WHEN NEW.role='runner' AND OLD.redeemed_at IS NULL AND NEW.redeemed_at IS NOT NULL
  AND NEW.revoked_at IS NULL AND NEW.key_hash IS NOT NULL
BEGIN
  UPDATE runner_nodes SET key_id=NEW.id,revision=revision+1,checked_at=NULL,health=NULL
    WHERE host_id=NEW.device AND pending_hash IS NULL;
END;

CREATE TRIGGER mcp_worker_needs_input AFTER UPDATE OF status,result,lease_id ON worker_starts
WHEN NEW.lease_id IS NOT NULL AND (
  (NEW.status='held' AND json_extract(NEW.result,'$.state')='needs_input'
    AND (OLD.status<>'held' OR json_extract(OLD.result,'$.state') IS NOT 'needs_input' OR OLD.lease_id IS NOT NEW.lease_id))
  OR (NEW.status='finished' AND json_extract(NEW.result,'$.status')='needs_input' AND OLD.status<>'finished')
) BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,lease_id,occurred_at,lifecycle_status)
    SELECT 'evt_'||lower(hex(randomblob(16))),'worker.needs_input',t.project_id,NEW.task_id,NEW.lease_id,NEW.updated_at,'needs_input'
    FROM tasks t WHERE t.id=NEW.task_id AND EXISTS (
      SELECT 1 FROM mcp_event_subscriptions s WHERE s.project_id=t.project_id
        AND s.event_name='worker.needs_input' AND s.expires_at>unixepoch()*1000);
END;

-- 生存の知らせ・保留結果の調べ直し・受領の再試行では出さない
CREATE TRIGGER mcp_worker_status AFTER UPDATE OF status,result,lease_id ON worker_starts
WHEN NEW.lease_id IS NOT NULL AND NEW.status<>'queued'
AND (OLD.status <> NEW.status OR OLD.lease_id IS NOT NEW.lease_id
  OR (NEW.status='held' AND
    (CASE WHEN json_extract(OLD.result,'$.state') IN ('needs_input','usage_limited')
      THEN json_extract(OLD.result,'$.state') ELSE 'held' END)
    <>
    (CASE WHEN json_extract(NEW.result,'$.state') IN ('needs_input','usage_limited')
      THEN json_extract(NEW.result,'$.state') ELSE 'held' END))) BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,lease_id,occurred_at,lifecycle_status)
    SELECT 'evt_'||lower(hex(randomblob(16))),'worker.status',t.project_id,NEW.task_id,NEW.lease_id,NEW.updated_at,
      CASE WHEN NEW.status='held' AND json_extract(NEW.result,'$.state') IN ('needs_input','usage_limited')
        THEN json_extract(NEW.result,'$.state') ELSE NEW.status END
    FROM tasks t WHERE t.id=NEW.task_id AND EXISTS (
      SELECT 1 FROM mcp_event_subscriptions s WHERE s.project_id=t.project_id
        AND s.event_name='worker.status' AND s.expires_at>unixepoch()*1000);
END;

CREATE TRIGGER mcp_instruction_status AFTER UPDATE OF state ON worker_instructions
WHEN OLD.state<>NEW.state AND NEW.state IN ('delivered','failed','unknown') BEGIN
  INSERT INTO mcp_task_events(id,event_name,project_id,task_id,lease_id,occurred_at,lifecycle_status,instruction_seq)
    SELECT 'evt_'||lower(hex(randomblob(16))),'instruction.status',l.project_id,NEW.task_id,NEW.lease_id,NEW.updated_at,NEW.state,NEW.seq
    FROM leases l JOIN tasks t ON t.id=NEW.task_id AND t.project_id=l.project_id
    WHERE l.id=NEW.lease_id AND EXISTS (
      SELECT 1 FROM mcp_event_subscriptions s WHERE s.project_id=t.project_id
        AND s.event_name='instruction.status' AND s.expires_at>unixepoch()*1000);
END;

-- 見回りでは本文を読まず、未送信の有無と観測中の変更だけを lease の行で判定する
CREATE TRIGGER worker_instructions_ai AFTER INSERT ON worker_instructions BEGIN
  UPDATE leases SET instruction_revision=instruction_revision+1, instruction_pending=instruction_pending+1 WHERE id=new.lease_id;
END;

CREATE TRIGGER worker_instructions_au AFTER UPDATE OF state ON worker_instructions WHEN old.state<>new.state BEGIN
  UPDATE leases SET instruction_revision=instruction_revision+1,
    instruction_pending=instruction_pending-(old.state IN ('queued','sending'))+(new.state IN ('queued','sending')) WHERE id=new.lease_id;
END;

-- 時刻は、購読先への送信の記録と同時にだけ進める
CREATE TRIGGER mcp_loop_tick AFTER UPDATE OF loop_next_at ON mcp_event_subscriptions
WHEN NEW.event_name='loop.tick' AND NEW.loop_interval_ms=OLD.loop_interval_ms
AND NEW.loop_next_at>OLD.loop_next_at AND NEW.verified_at=OLD.verified_at
AND NEW.expires_at=OLD.expires_at BEGIN
  INSERT INTO mcp_task_events(id,event_name,activity_at,occurred_at)
    VALUES (
      'loop_'||NEW.id||'_'||(NEW.loop_next_at-NEW.loop_interval_ms),
      'loop.tick',
      strftime('%Y-%m-%dT%H:%M:%fZ',(NEW.loop_next_at-NEW.loop_interval_ms)/1000.0,'unixepoch'),
      strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  INSERT INTO mcp_event_deliveries(event_id,subscription_id,due_at)
    VALUES ('loop_'||NEW.id||'_'||(NEW.loop_next_at-NEW.loop_interval_ms),NEW.id,unixepoch()*1000);
END;

CREATE TRIGGER mcp_task_event_fanout AFTER INSERT ON mcp_task_events
WHEN NEW.event_name<>'loop.tick' BEGIN
  INSERT INTO mcp_event_deliveries(event_id,subscription_id,due_at)
    SELECT NEW.id,id,unixepoch()*1000 FROM mcp_event_subscriptions
    WHERE project_id=NEW.project_id AND event_name=NEW.event_name AND expires_at>unixepoch()*1000;
END;

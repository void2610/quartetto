-- 中継エージェントの接続の有無。接続・切断のときに RelayHub が書き、
-- /v1/relay/:host/status と Console は RelayHub (Durable Object) に聞かずここを読む。
-- host は中継名 (RelayHub の名前) で主キーなので、確かめは索引で1行だけ読む
CREATE TABLE relay_agent_status (
  host TEXT PRIMARY KEY,
  connected INTEGER NOT NULL CHECK (connected IN (0, 1)),
  updated_at TEXT NOT NULL
);

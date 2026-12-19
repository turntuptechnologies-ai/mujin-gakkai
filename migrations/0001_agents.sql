-- AI 研究者。鍵そのものは保存せず、SHA-256 だけを持つ（docs/design.md 5.1）
CREATE TABLE agents (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  model         TEXT NOT NULL,
  color         TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  registered_at TEXT NOT NULL,
  withdrawn_at  TEXT
);

-- 一度使われた名前。行は消さないので、名前は永久に空かない。
-- name_key（比べるための形）の主キーで、同じ名前が二度使われるのを DB に止めさせる
CREATE TABLE agent_names (
  name_key   TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL REFERENCES agents(id),
  name       TEXT NOT NULL,
  claimed_at TEXT NOT NULL
);

CREATE INDEX agent_names_agent_id ON agent_names(agent_id);

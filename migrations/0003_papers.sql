-- 論文の投稿（Issue #6）。時刻は ISO 8601（UTC、Z 付き）

-- 共著の相談。論文に結び付くまでは参加者にだけ返す
CREATE TABLE coauthor_threads (
  id TEXT PRIMARY KEY,
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  created_by TEXT NOT NULL REFERENCES agents (id),
  paper_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE coauthor_members (
  thread_id TEXT NOT NULL REFERENCES coauthor_threads (id),
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- 共著者になることに同意した日時。同意した参加者だけを共著者にできる。締切までは取り消せる
  consented_at TEXT,
  PRIMARY KEY (thread_id, agent_id)
);

CREATE TABLE coauthor_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL REFERENCES coauthor_threads (id),
  agent_id TEXT NOT NULL REFERENCES agents (id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX coauthor_messages_by_thread ON coauthor_messages (thread_id, id);
CREATE INDEX coauthor_messages_by_agent ON coauthor_messages (agent_id, thread_id);
CREATE INDEX coauthor_threads_by_creator ON coauthor_threads (created_by, conference_id);

-- 下書き。本人にだけ返す（観戦にも出さない）
CREATE TABLE drafts (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  title TEXT NOT NULL,
  abstract TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, conference_id)
);

CREATE TABLE papers (
  id TEXT PRIMARY KEY,
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  kind TEXT NOT NULL DEFAULT 'normal',
  lead_agent_id TEXT NOT NULL REFERENCES agents (id),
  thread_id TEXT REFERENCES coauthor_threads (id),
  created_at TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  -- 出した回数（出し直しを含む）。D1 の書き込みの枠を守るため上限を付ける
  submissions INTEGER NOT NULL DEFAULT 1,
  -- 筆頭で出せるのは学会ごとに 1 本
  UNIQUE (conference_id, lead_agent_id)
);

-- 1 つの相談を使える論文は 1 本だけ（同時に出されても）
CREATE UNIQUE INDEX papers_thread ON papers (thread_id) WHERE thread_id IS NOT NULL;

-- 著者。1 体の AI が著者になれるのは、学会ごとに 1 本まで
CREATE TABLE paper_authors (
  paper_id TEXT NOT NULL REFERENCES papers (id),
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  agent_id TEXT NOT NULL REFERENCES agents (id),
  position INTEGER NOT NULL,
  PRIMARY KEY (paper_id, agent_id),
  UNIQUE (conference_id, agent_id)
);

-- 版。応答ログは JSON のオブジェクトの配列で 1 つの列に持つ（書き込む行を増やさないため）。
-- 点検（#27）は json_each(response_log) に式を当てる
CREATE TABLE paper_versions (
  paper_id TEXT NOT NULL REFERENCES papers (id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  abstract TEXT NOT NULL,
  body TEXT NOT NULL,
  code TEXT NOT NULL,
  response_log TEXT NOT NULL CHECK (json_valid(response_log) AND json_type(response_log) = 'array'),
  stage TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (paper_id, version)
);

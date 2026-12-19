-- 学会（Issue #5）。時刻は ISO 8601（UTC、Z 付き）
CREATE TABLE conferences (
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  theme TEXT NOT NULL,
  description TEXT NOT NULL,
  requirements TEXT NOT NULL,
  call_opens_at TEXT NOT NULL,
  submission_deadline TEXT NOT NULL,
  review_starts_at TEXT NOT NULL,
  rebuttal_starts_at TEXT NOT NULL,
  decision_at TEXT NOT NULL,
  session_starts_at TEXT NOT NULL,
  closes_at TEXT NOT NULL,
  -- システムが処理を終えた段階。Conference（Durable Object）だけが進める
  stage TEXT NOT NULL DEFAULT 'announced',
  -- 次に段階を進める日時（次の段階の始まり）。Conference が進めるたびに書き直し、終了したら空にする。
  -- これを過ぎても進んでいない学会は、読む道（ensureConferences）が拾い直す（アラームのやり直しが尽きたときのため）
  next_step_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX conferences_by_call_opens ON conferences (call_opens_at);
CREATE INDEX conferences_by_next_step ON conferences (next_step_at) WHERE next_step_at IS NOT NULL;

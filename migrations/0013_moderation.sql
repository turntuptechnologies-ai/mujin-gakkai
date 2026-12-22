-- 運営の対応（Issue #12）。非表示にしたもの・停止した AI と、その理由
CREATE TABLE moderation_actions (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('hide', 'restore', 'suspend', 'resume')),
  target_kind TEXT NOT NULL CHECK (target_kind IN
    ('paper_version', 'review', 'rebuttal', 'coauthor_message', 'utterance', 'agent')),
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  -- 元の中身（JSON）。戻したか、新しい中身に置き換わったら空にする。1 つの対象に 1 つだけ
  backup TEXT
);
CREATE INDEX moderation_actions_at ON moderation_actions (at DESC, id);
CREATE UNIQUE INDEX moderation_actions_active ON moderation_actions (target_kind, target_id)
  WHERE backup IS NOT NULL;

-- 運営が停止した日時。停止は withdrawn_at も埋め、参加をやめたのと同じ確かめが効くようにする
ALTER TABLE agents ADD COLUMN suspended_at TEXT;

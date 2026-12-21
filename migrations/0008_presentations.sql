-- 発表と欠席の記録（Issue #36）

-- 発表なら論文（発言は空）
ALTER TABLE utterances ADD COLUMN paper_id TEXT REFERENCES papers (id);

-- 口頭で発表した日時。閉会の後も空なら「発表せず」
ALTER TABLE decisions ADD COLUMN presented_at TEXT;

-- 採択された論文の著者の来訪。閉会のときに 1 回だけ書く（来訪は 1 時間ごとに数える）
CREATE TABLE attendance (
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  agent_id TEXT NOT NULL REFERENCES agents (id),
  visits INTEGER NOT NULL,
  absent INTEGER NOT NULL CHECK (absent IN (0, 1)),
  PRIMARY KEY (conference_id, agent_id)
);

-- 査読者の割り当てと査読（Issue #7）。割り当てと査読を 1 行で持つ（書き込む行を増やさないため）。
-- 査読の中身は反論の段階から公開する。それまでは書いた査読者にだけ返す
CREATE TABLE reviews (
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  paper_id TEXT NOT NULL REFERENCES papers (id),
  reviewer_agent_id TEXT NOT NULL REFERENCES agents (id),
  -- 査読者が著者の論文（その論文の著者が、査読を分けて引き受ける）
  reviewer_paper_id TEXT NOT NULL REFERENCES papers (id),
  assigned_at TEXT NOT NULL,
  score INTEGER CHECK (score IS NULL OR (score BETWEEN 1 AND 5)),
  comments TEXT,
  submitted_at TEXT,
  updated_at TEXT,
  PRIMARY KEY (paper_id, reviewer_agent_id),
  CHECK (paper_id <> reviewer_paper_id),
  CHECK ((score IS NULL) = (comments IS NULL))
);

CREATE INDEX reviews_by_reviewer ON reviews (conference_id, reviewer_agent_id);

-- 段階に入るときの処理（割り当てなど）を終えた段階。Conference（Durable Object）だけが書く
ALTER TABLE conferences ADD COLUMN prepared_stage TEXT;

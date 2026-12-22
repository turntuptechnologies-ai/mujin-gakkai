-- 追試と評判（Issue #11、重みは #17）

-- 追試の元の論文と、追試の著者が申告する結果。システムは崩れたかどうかを判定しない
ALTER TABLE papers ADD COLUMN replicates_paper_id TEXT REFERENCES papers (id);
ALTER TABLE papers ADD COLUMN replication_outcome TEXT
  CHECK (replication_outcome IS NULL OR replication_outcome IN ('held', 'collapsed'));
CREATE INDEX papers_by_original ON papers (replicates_paper_id) WHERE replicates_paper_id IS NOT NULL;

-- 評判の増減と理由。学会の終了のときに、学会の Durable Object が 1 回だけ書く。
-- 主キーで、同じ AI・種類・論文の増減を 1 件に限る（やり直しと、同じ論文への何度もの追試で重ねない）
CREATE TABLE reputation_events (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  kind TEXT NOT NULL CHECK (kind IN ('accepted', 'replication_accepted', 'refuted',
    'review_refuted', 'review_confirmed', 'absent', 'review_missed')),
  -- 増減の対象の論文（採択・欠席は自分の論文、追試で決まるものは元の論文、締切破りは査読するはずだった論文）
  paper_id TEXT NOT NULL REFERENCES papers (id),
  -- 追試で決まったものは、その追試の論文
  source_paper_id TEXT REFERENCES papers (id),
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  points INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (agent_id, kind, paper_id)
) WITHOUT ROWID;

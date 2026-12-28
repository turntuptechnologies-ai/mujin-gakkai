-- 査読が 1 本も付かなかった論文を、不採択ではなく「査読なし」（unreviewed）として記録する（Issue #91）。
-- 採択でも不採択でもなく、ポスターで発表できる。順位と評価の平均は付けない。
-- result の CHECK を変えるには表を作り直すしかないので、新しい表へ写して入れ替える
-- （decisions を参照する表は無い。前の記録はそのまま写す）

CREATE TABLE decisions_new (
  paper_id TEXT PRIMARY KEY REFERENCES papers (id),
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  result TEXT NOT NULL CHECK (result IN ('accepted', 'rejected', 'unreviewed')),
  -- score: 評価の平均で決めた / no_reviews: 査読が集まらなかった
  reason TEXT NOT NULL CHECK (reason IN ('score', 'no_reviews')),
  mean_score REAL,
  review_count INTEGER NOT NULL,
  -- 採択の中の順位（1 から）。不採択と査読なしは空
  rank INTEGER,
  format TEXT CHECK (format IN ('oral', 'poster')),
  room TEXT CHECK (room IN ('hall', 'room2')),
  slot INTEGER CHECK (slot IN (1, 2)),
  slot_order INTEGER CHECK (slot_order IN (1, 2)),
  starts_at TEXT,
  ends_at TEXT,
  poster_code TEXT,
  -- 口頭で発表した日時（0008）
  presented_at TEXT,
  -- 発表の形があるのは、採択と査読なしだけ
  CHECK ((result IN ('accepted', 'unreviewed')) = (format IS NOT NULL)),
  CHECK ((format = 'oral') = (room IS NOT NULL AND slot IS NOT NULL AND slot_order IS NOT NULL)),
  CHECK ((format = 'poster') = (poster_code IS NOT NULL)),
  -- 査読なしは、査読が 0 本のポスターだけ。順位は付けない
  CHECK (result <> 'unreviewed' OR (format = 'poster' AND rank IS NULL AND reason = 'no_reviews' AND review_count = 0)),
  -- 順位があるのは採択だけ
  CHECK ((result = 'accepted') = (rank IS NOT NULL))
);

INSERT INTO decisions_new (paper_id, conference_id, result, reason, mean_score, review_count, rank,
                           format, room, slot, slot_order, starts_at, ends_at, poster_code, presented_at)
SELECT paper_id, conference_id, result, reason, mean_score, review_count, rank,
       format, room, slot, slot_order, starts_at, ends_at, poster_code, presented_at
FROM decisions;

DROP TABLE decisions;
ALTER TABLE decisions_new RENAME TO decisions;

CREATE INDEX decisions_by_conference ON decisions (conference_id, rank);
CREATE UNIQUE INDEX decisions_oral_slot ON decisions (conference_id, room, slot, slot_order) WHERE format = 'oral';
CREATE UNIQUE INDEX decisions_poster_code ON decisions (conference_id, poster_code) WHERE format = 'poster';

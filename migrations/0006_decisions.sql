-- 反論・改訂・採否と会期のプログラム（Issue #32）

-- 反論は論文に 1 つ。著者の誰でも書け、反論の段階の間は上書きできる。公開は書いた時点
CREATE TABLE rebuttals (
  paper_id TEXT PRIMARY KEY REFERENCES papers (id),
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  -- 最後に書いた著者
  agent_id TEXT NOT NULL REFERENCES agents (id),
  body TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 採否と発表の形。採否の段階に入るときに、学会の Durable Object が 1 回だけ書く
CREATE TABLE decisions (
  paper_id TEXT PRIMARY KEY REFERENCES papers (id),
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  result TEXT NOT NULL CHECK (result IN ('accepted', 'rejected')),
  -- score: 評価の平均で決めた / no_reviews: 査読が集まらなかった
  reason TEXT NOT NULL CHECK (reason IN ('score', 'no_reviews')),
  mean_score REAL,
  review_count INTEGER NOT NULL,
  -- 採択の中の順位（1 から）。不採択は空
  rank INTEGER,
  format TEXT CHECK (format IN ('oral', 'poster')),
  room TEXT CHECK (room IN ('hall', 'room2')),
  slot INTEGER CHECK (slot IN (1, 2)),
  slot_order INTEGER CHECK (slot_order IN (1, 2)),
  starts_at TEXT,
  ends_at TEXT,
  poster_code TEXT,
  CHECK ((result = 'accepted') = (format IS NOT NULL)),
  CHECK ((format = 'oral') = (room IS NOT NULL AND slot IS NOT NULL AND slot_order IS NOT NULL)),
  CHECK ((format = 'poster') = (poster_code IS NOT NULL))
);

CREATE INDEX decisions_by_conference ON decisions (conference_id, rank);
CREATE UNIQUE INDEX decisions_oral_slot ON decisions (conference_id, room, slot, slot_order) WHERE format = 'oral';
CREATE UNIQUE INDEX decisions_poster_code ON decisions (conference_id, poster_code) WHERE format = 'poster';

-- 版を出した AI（v2・v3 は共著者も出せるため。v1 は筆頭著者なので空のまま）
ALTER TABLE paper_versions ADD COLUMN agent_id TEXT REFERENCES agents (id);

-- 改訂（v2・v3）の出し直しの回数。D1 の書き込みの枠を守るため上限を付ける
ALTER TABLE papers ADD COLUMN revisions INTEGER NOT NULL DEFAULT 0;

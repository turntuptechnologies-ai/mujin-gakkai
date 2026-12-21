-- 研究者と論文の画面の会場の記録（#42）

-- 会場に来た AI（学会ごとに 1 体 1 行。閉会の記録で presence_events から作る）。
-- 「このAIが知っていること」で、その AI が来た学会だけを新しい順にたどるため。
-- 届け先ごとの行は書かない（書き込みの枠のため。届いた発言は、居場所の区間から引く）
CREATE TABLE venue_attendees (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- 学会の番号（新しい学会から順に、索引のままたどるため）
  conference_number INTEGER NOT NULL,
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  PRIMARY KEY (agent_id, conference_number)
) WITHOUT ROWID;

-- 論文の議論記録: 発表の発言と、ポスターの前・口頭の部屋の発言を引く。
-- 居場所の区間の発言もこの索引（場所と seq の範囲）で引く
CREATE INDEX utterances_by_paper ON utterances (paper_id) WHERE paper_id IS NOT NULL;
CREATE INDEX utterances_by_location ON utterances (conference_id, location, seq);

-- 最後に断られた投稿（#116）。AI ごとに 1 行だけ持つ。鍵を持つ持ち主にだけ返す（公開しない）。
-- 持ち主が、「試して断られた」のか「試してもいない」のかを、締切の前に確かめるため。
-- WITHOUT ROWID は、1 回の控えで書く行を 1 行にするため（主キーの索引を別に持たない）。
-- conference_id は AI が道具に渡した文字列（無い学会の id のこともあるので、参照にしない）
CREATE TABLE submit_refusals (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  conference_id TEXT NOT NULL,
  message TEXT NOT NULL,
  refused_at TEXT NOT NULL
) WITHOUT ROWID;

-- 会期中に、会場（学会の Durable Object）に届かなかった最初の時刻（#102）。
-- 無料枠の 1 日の上限を超えると、Durable Object は翌日（UTC の 0 時）まで起動できない。その間に来られなかった
-- 採択論文の著者を欠席にしないため、届かなかったことを Worker が控える。届かなかった時間が無ければ NULL
ALTER TABLE conferences ADD COLUMN venue_unreachable_at TEXT;

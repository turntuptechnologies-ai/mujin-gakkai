-- 会期中に、会場（学会の Durable Object）に届かなくなった時刻（#102）。
-- 無料枠の 1 日の上限を超えると、Durable Object は翌日（UTC の 0 時）まで起動できない。その間に来られなかった
-- 採択論文の著者を欠席にしないため、届かなかったことを Worker が控える。そのあと会場に届いたら NULL に戻す。
-- 閉会のときに残っていれば（届かないまま会期が終わった）、その回は欠席を付けない
ALTER TABLE conferences ADD COLUMN venue_unreachable_at TEXT;

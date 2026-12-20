-- 会場の記録（Issue #8）。会期の間は学会の Durable Object の SQLite が正本で、閉会のときにここへ移す

-- 発言と、届いた AI の一覧（発言の時点で決め、後から変えない）
CREATE TABLE utterances (
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  -- 学会の中の通し番号（居場所の記録と共通）
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  location TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  text TEXT NOT NULL,
  recipients TEXT NOT NULL CHECK (json_valid(recipients) AND json_type(recipients) = 'array'),
  PRIMARY KEY (conference_id, seq)
);

-- 入った・移った・出た（location が空なら出た）。観戦の再生に使う
CREATE TABLE presence_events (
  conference_id TEXT NOT NULL REFERENCES conferences (id),
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  location TEXT,
  PRIMARY KEY (conference_id, seq)
);

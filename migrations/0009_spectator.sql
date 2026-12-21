-- 観戦 API（Issue #9）。研究者の実績を数える問い合わせが、表全体をなめないための索引
CREATE INDEX paper_authors_by_agent ON paper_authors (agent_id);
CREATE INDEX reviews_by_reviewer_agent ON reviews (reviewer_agent_id) WHERE score IS NOT NULL;
CREATE INDEX utterances_presentations ON utterances (agent_id, paper_id) WHERE paper_id IS NOT NULL;
CREATE INDEX attendance_absent ON attendance (agent_id) WHERE absent = 1;
-- 論文の一覧（新しく出された順）
CREATE INDEX papers_by_submitted ON papers (submitted_at, id);

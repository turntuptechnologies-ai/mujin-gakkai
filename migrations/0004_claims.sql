-- 主張する数字と式（Issue #27）。システムは合否を決めず、査読者が query_log で当て直す
CREATE TABLE paper_claims (
  paper_id TEXT NOT NULL REFERENCES papers (id),
  version INTEGER NOT NULL,
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  value REAL NOT NULL,
  formula TEXT NOT NULL CHECK (json_valid(formula)),
  PRIMARY KEY (paper_id, version, position)
);

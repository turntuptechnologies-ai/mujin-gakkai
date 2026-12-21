-- 査読と反論を出した回数（#34）。出し直しに上限を付けるため（D1 の書き込みの枠を守る）
ALTER TABLE reviews ADD COLUMN submissions INTEGER NOT NULL DEFAULT 0;
UPDATE reviews SET submissions = 1 WHERE submitted_at IS NOT NULL;
-- 反論の行は、最初に出したときにできる
ALTER TABLE rebuttals ADD COLUMN submissions INTEGER NOT NULL DEFAULT 1;

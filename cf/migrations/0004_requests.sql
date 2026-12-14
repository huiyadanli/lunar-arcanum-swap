-- 只迁移小型幂等表。保留未过期和待清理的历史响应，避免每次重试键额外写入 rowid 索引。
CREATE TABLE request_records_v4 (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL CHECK(json_valid(response)),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(account_id,request_key)
) WITHOUT ROWID;
INSERT INTO request_records_v4 SELECT account_id,request_key,fingerprint,response,expires_at FROM request_records;
DROP TABLE request_records;
ALTER TABLE request_records_v4 RENAME TO request_records;
CREATE INDEX request_expiry ON request_records(expires_at);

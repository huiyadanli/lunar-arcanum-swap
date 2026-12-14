-- 与原 PostgreSQL 表保持同名和同列。时间统一为 UTC 毫秒，数组和对象使用 JSON 文本。
CREATE TABLE accounts (
  id TEXT PRIMARY KEY NOT NULL, auth_user_id TEXT UNIQUE, custom_user_id TEXT UNIQUE,
  account_type TEXT NOT NULL CHECK(account_type IN ('anon','bili')),
  credential_hash TEXT UNIQUE, toy_open_id_hmac TEXT UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE players (
  account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id), uid TEXT, server TEXT, region TEXT,
  credit INTEGER NOT NULL DEFAULT 100 CHECK(credit BETWEEN 0 AND 150),
  completed_count INTEGER NOT NULL DEFAULT 0, fail_streak INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER, quota_reset_at INTEGER, last_bad_at INTEGER,
  recovered_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  CHECK ((uid IS NULL AND server IS NULL AND region IS NULL) OR
    (uid IS NOT NULL AND server IS NOT NULL AND region IN ('cn','cn_bili','asia','us','eu','tw')))
);
CREATE INDEX players_cooldown ON players(cooldown_until) WHERE cooldown_until IS NOT NULL;
CREATE INDEX players_recovery ON players(max(recovered_at,coalesce(last_bad_at,created_at))) WHERE credit<100;
CREATE TABLE listings (
  id TEXT PRIMARY KEY NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id),
  uid_snapshot TEXT NOT NULL, server TEXT NOT NULL, region TEXT NOT NULL,
  give TEXT NOT NULL CHECK(json_type(give)='object'), want TEXT NOT NULL CHECK(json_type(want)='array'),
  reserved_give TEXT NOT NULL DEFAULT '{}' CHECK(json_type(reserved_give)='object'),
  reserved_want TEXT NOT NULL DEFAULT '[]' CHECK(json_type(reserved_want)='array'),
  mode TEXT NOT NULL CHECK(mode IN ('quick','box')), note TEXT CHECK(note IS NULL OR json_valid(note)),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','closed')),
  version INTEGER NOT NULL DEFAULT 1, priority_boost_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX one_waiting ON listings(account_id) WHERE status='waiting';
CREATE INDEX pool ON listings(region,server,created_at) WHERE status='waiting';
CREATE TABLE matches (
  id TEXT PRIMARY KEY NOT NULL, region TEXT NOT NULL,
  account_a TEXT NOT NULL REFERENCES accounts(id), account_b TEXT NOT NULL REFERENCES accounts(id),
  listing_a TEXT NOT NULL REFERENCES listings(id), listing_b TEXT NOT NULL REFERENCES listings(id),
  partner_a TEXT NOT NULL CHECK(json_valid(partner_a)), partner_b TEXT NOT NULL CHECK(json_valid(partner_b)),
  pairs TEXT NOT NULL CHECK(json_array_length(pairs) BETWEEN 1 AND 3),
  scanned_by TEXT NOT NULL REFERENCES accounts(id),
  revealed_at_a INTEGER, revealed_at_b INTEGER, confirm_a TEXT, confirm_b TEXT,
  status TEXT NOT NULL CHECK(status IN ('matched','confirming','completed','failed','expired','disputed')),
  settled_at INTEGER, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  CHECK(account_a<>account_b AND scanned_by IN (account_a,account_b)),
  CHECK((status IN ('matched','confirming'))=(settled_at IS NULL))
);
CREATE INDEX owner_a ON matches(account_a,created_at DESC,id DESC);
CREATE INDEX owner_b ON matches(account_b,created_at DESC,id DESC);
CREATE INDEX active_a ON matches(account_a) WHERE status IN ('matched','confirming');
CREATE INDEX active_b ON matches(account_b) WHERE status IN ('matched','confirming');
CREATE INDEX due ON matches(expires_at) WHERE status IN ('matched','confirming');
CREATE TABLE pair_blocks (
  account_a TEXT NOT NULL REFERENCES accounts(id), account_b TEXT NOT NULL REFERENCES accounts(id),
  until_at INTEGER NOT NULL, PRIMARY KEY(account_a,account_b), CHECK(account_a<account_b)
);
CREATE INDEX block_expiry ON pair_blocks(until_at);
CREATE TABLE feedback (
  id TEXT PRIMARY KEY NOT NULL, reporter_account_id TEXT NOT NULL REFERENCES accounts(id),
  target_account_id TEXT NOT NULL REFERENCES accounts(id), match_id TEXT NOT NULL REFERENCES matches(id),
  kind TEXT NOT NULL CHECK(kind IN ('appeal','report')), reason TEXT, note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved')), created_at INTEGER NOT NULL,
  UNIQUE(reporter_account_id,match_id,kind)
);
CREATE TABLE request_records (
  account_id TEXT NOT NULL REFERENCES accounts(id), request_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
  response TEXT NOT NULL CHECK(json_valid(response)), expires_at INTEGER NOT NULL, PRIMARY KEY(account_id,request_key)
);
CREATE INDEX request_expiry ON request_records(expires_at);
CREATE TABLE credit_events (
  event_id TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK(kind IN ('match','recovery','reset')),
  points INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
  responsible INTEGER NOT NULL DEFAULT 0 CHECK(responsible IN (0,1)), created_at INTEGER NOT NULL,
  PRIMARY KEY(event_id,account_id)
);
CREATE INDEX credit_owner ON credit_events(account_id,created_at,event_id);
CREATE TABLE admin_accounts (account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id));
CREATE TABLE admin_attempts (bucket TEXT PRIMARY KEY NOT NULL, used INTEGER NOT NULL, until_at INTEGER NOT NULL);
CREATE INDEX attempt_expiry ON admin_attempts(until_at);

-- 每次提交时比对所涉及的区服版本。旧快照触发命名约束，D1 将整个 batch 回滚。
CREATE TABLE pool_versions (
  region TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL CONSTRAINT stale_snapshot CHECK(revision>=0)
);
INSERT INTO pool_versions VALUES ('cn',0),('cn_bili',0),('asia',0),('us',0),('eu',0),('tw',0),('unbound',0);
CREATE TABLE import_log (digest TEXT PRIMARY KEY NOT NULL, counts TEXT NOT NULL);

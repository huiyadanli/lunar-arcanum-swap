-- 保留原主键。WITHOUT ROWID 避免主键和隐式行号重复写入，旧平台登录映射仅匿名用户使用。
PRAGMA defer_foreign_keys=ON;
CREATE TABLE accounts_v2 (
  id TEXT PRIMARY KEY, auth_user_id TEXT, custom_user_id TEXT,
  account_type TEXT NOT NULL CHECK(account_type IN ('anon','bili')),
  credential_hash TEXT, toy_open_id_hmac TEXT, created_at INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO accounts_v2 SELECT * FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_v2 RENAME TO accounts;
CREATE UNIQUE INDEX account_cred ON accounts(credential_hash) WHERE credential_hash IS NOT NULL;
CREATE UNIQUE INDEX toy_link ON accounts(toy_open_id_hmac) WHERE toy_open_id_hmac IS NOT NULL;
CREATE UNIQUE INDEX anon_auth ON accounts(auth_user_id) WHERE account_type='anon' AND auth_user_id IS NOT NULL;
CREATE TABLE players_v2 (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id), uid TEXT, server TEXT, region TEXT,
  credit INTEGER NOT NULL DEFAULT 100 CHECK(credit BETWEEN 0 AND 150),
  completed_count INTEGER NOT NULL DEFAULT 0, fail_streak INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER, quota_reset_at INTEGER, last_bad_at INTEGER,
  recovered_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  CHECK ((uid IS NULL AND server IS NULL AND region IS NULL) OR
    (uid IS NOT NULL AND server IS NOT NULL AND region IN ('cn','cn_bili','asia','us','eu','tw')))
) WITHOUT ROWID;
INSERT INTO players_v2 SELECT * FROM players;
DROP TABLE players;
ALTER TABLE players_v2 RENAME TO players;
CREATE INDEX players_cooldown ON players(cooldown_until) WHERE cooldown_until IS NOT NULL;
CREATE INDEX players_recovery ON players(max(recovered_at,coalesce(last_bad_at,created_at))) WHERE credit<100;

-- 历史按所属账号分页。交易双方各有一份只读视图，后台只取 A 方，避免双计。
CREATE TABLE archive (
  owner TEXT NOT NULL REFERENCES accounts(id), part INTEGER NOT NULL,
  events TEXT NOT NULL CHECK(json_valid(events)), blocks TEXT NOT NULL CHECK(json_valid(blocks)),
  exchanges TEXT NOT NULL CHECK(json_valid(exchanges)), closed TEXT NOT NULL CHECK(json_valid(closed)),
  PRIMARY KEY(owner,part)
) WITHOUT ROWID;
CREATE VIEW all_credit_events AS
SELECT event_id,account_id,kind,points,completed,responsible,created_at FROM credit_events
UNION ALL SELECT e.value->>'$.event_id',a.owner,e.value->>'$.kind',e.value->>'$.points',
  e.value->>'$.completed',e.value->>'$.responsible',e.value->>'$.created_at'
FROM archive a,json_each(a.events) e
WHERE NOT EXISTS (SELECT 1 FROM credit_events v WHERE v.account_id=a.owner AND v.event_id=(e.value->>'$.event_id'));
CREATE VIEW archived_matches AS SELECT a.owner,
  j.value->>'$.id' id,j.value->>'$.region' region,j.value->>'$.account_a' account_a,j.value->>'$.account_b' account_b,
  j.value->>'$.listing_a' listing_a,j.value->>'$.listing_b' listing_b,j.value->>'$.partner_a' partner_a,j.value->>'$.partner_b' partner_b,
  j.value->>'$.pairs' pairs,j.value->>'$.scanned_by' scanned_by,j.value->>'$.revealed_at_a' revealed_at_a,
  j.value->>'$.revealed_at_b' revealed_at_b,j.value->>'$.confirm_a' confirm_a,j.value->>'$.confirm_b' confirm_b,
  j.value->>'$.status' status,j.value->>'$.settled_at' settled_at,j.value->>'$.expires_at' expires_at,j.value->>'$.created_at' created_at
FROM archive a,json_each(a.exchanges) j;
CREATE VIEW all_matches AS SELECT * FROM matches UNION ALL
  SELECT id,region,account_a,account_b,listing_a,listing_b,partner_a,partner_b,pairs,scanned_by,
    revealed_at_a,revealed_at_b,confirm_a,confirm_b,status,settled_at,expires_at,created_at FROM archived_matches WHERE owner=account_a;
CREATE VIEW all_listings AS SELECT * FROM listings UNION ALL
  SELECT j.value->>'$.id',a.owner,j.value->>'$.uid_snapshot',j.value->>'$.server',j.value->>'$.region',
    j.value->>'$.give',j.value->>'$.want',j.value->>'$.reserved_give',j.value->>'$.reserved_want',j.value->>'$.mode',
    j.value->>'$.note',j.value->>'$.status',j.value->>'$.version',j.value->>'$.priority_boost_until',j.value->>'$.created_at',j.value->>'$.updated_at'
  FROM archive a,json_each(a.closed) j;

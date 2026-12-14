-- 22 张牌分别占一位。先用掩码筛掉不互补的需求，再对少量候选计算完整排名。
CREATE TABLE pool_index (
  region TEXT NOT NULL, part TEXT NOT NULL, id TEXT NOT NULL, server TEXT NOT NULL,
  offers INTEGER NOT NULL, needs INTEGER NOT NULL, give TEXT NOT NULL, want TEXT NOT NULL,
  PRIMARY KEY(region,part,id)
) WITHOUT ROWID;
CREATE VIEW eligible_cards AS
SELECT l.region,substr(l.id,-2) part,l.id,l.server,
  (SELECT sum(1 << key) FROM json_each(l.give)) offers,
  (SELECT sum(1 << value) FROM json_each(l.want)) needs,l.give,l.want
FROM listings l JOIN players p ON p.account_id=l.account_id
WHERE l.status='waiting' AND l.give<>'{}' AND json_array_length(l.want)>0
  AND p.credit>=30 AND (p.cooldown_until IS NULL OR p.cooldown_until<=unixepoch('subsec')*1000);
INSERT INTO pool_index SELECT * FROM eligible_cards;

-- 按 UUID 末两位分组，修改一条需求只重算所在的小组。主表和统计在同一事务内更新。
CREATE TABLE pool_segments (
  region TEXT NOT NULL, part TEXT NOT NULL, waiting INTEGER NOT NULL, supply TEXT NOT NULL, demand TEXT NOT NULL,
  PRIMARY KEY(region,part)
) WITHOUT ROWID;
CREATE VIEW segment_stats AS
SELECT s.region,s.part,count(*) waiting,
  (SELECT json_group_object(card,n) FROM (
    SELECT j.key card,sum(j.value) n FROM pool_index i,json_each(i.give) j
    WHERE i.region=s.region AND i.part=s.part GROUP BY j.key
  )) supply,
  (SELECT json_group_object(card,n) FROM (
    SELECT j.value card,count(*) n FROM pool_index i,json_each(i.want) j
    WHERE i.region=s.region AND i.part=s.part GROUP BY j.value
  )) demand
FROM pool_index s GROUP BY s.region,s.part;
INSERT INTO pool_segments SELECT * FROM segment_stats;

CREATE TRIGGER pool_add AFTER INSERT ON listings WHEN NEW.status='waiting' BEGIN
  DELETE FROM pool_index WHERE region=NEW.region AND part=substr(NEW.id,-2) AND id=NEW.id;
  INSERT INTO pool_index SELECT * FROM eligible_cards WHERE id=NEW.id;
  DELETE FROM pool_segments WHERE region=NEW.region AND part=substr(NEW.id,-2);
  INSERT INTO pool_segments SELECT * FROM segment_stats WHERE region=NEW.region AND part=substr(NEW.id,-2);
END;
-- 需求 ID 和区服在其生命周期内固定。撤回和结算均按关闭处理。
CREATE TRIGGER pool_change AFTER UPDATE ON listings WHEN NEW.status='waiting' OR OLD.status='waiting' BEGIN
  DELETE FROM pool_index WHERE region=NEW.region AND part=substr(NEW.id,-2) AND id=NEW.id;
  INSERT INTO pool_index SELECT * FROM eligible_cards WHERE id=NEW.id;
  DELETE FROM pool_segments WHERE region=NEW.region AND part=substr(NEW.id,-2);
  INSERT INTO pool_segments SELECT * FROM segment_stats WHERE region=NEW.region AND part=substr(NEW.id,-2);
END;
CREATE TRIGGER pool_credit AFTER UPDATE OF credit,cooldown_until ON players
WHEN (NEW.credit>=30)<>(OLD.credit>=30) OR NEW.cooldown_until IS NOT OLD.cooldown_until BEGIN
  UPDATE listings SET status=status WHERE account_id=NEW.account_id AND status='waiting';
END;

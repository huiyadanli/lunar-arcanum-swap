-- 只更新后端匹配排序，不改动需求、配对、信用、额度或权限数据。
CREATE OR REPLACE FUNCTION swap_private.scan(actor text, lid uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public, swap_private AS $$
DECLARE a public.listings; b public.listings; candidate record; budget integer := 3; n integer; i integer;
  pairs jsonb; m public.matches; created jsonb := '[]'; pool_stats jsonb;
BEGIN
  IF (SELECT credit FROM public.players WHERE account_id=actor) < 60 THEN RETURN created; END IF;
  LOOP
    EXIT WHEN budget = 0;
    SELECT * INTO STRICT a FROM public.listings WHERE id=lid;
    pool_stats := swap_private.pool_stats(a.region);
    SELECT l.id, x.gives, y.gets, least(cardinality(x.gives),cardinality(y.gets),budget) AS k INTO candidate
    FROM public.listings l JOIN public.players player ON player.account_id=l.account_id
    CROSS JOIN LATERAL (SELECT array_agg(card ORDER BY coalesce((pool_stats->'rarity'->>card::text)::numeric,0) DESC,card) AS gives FROM unnest(l.want) card WHERE coalesce((a.give->>card::text)::integer,0)>0) x
    CROSS JOIN LATERAL (SELECT array_agg(card ORDER BY coalesce((pool_stats->'rarity'->>card::text)::numeric,0) DESC,card) AS gets FROM unnest(a.want) card WHERE coalesce((l.give->>card::text)::integer,0)>0) y
    -- 分区和实际区服均须一致，不能把天空岛与世界树配到一起。
    WHERE l.region=a.region AND l.server=a.server AND l.status='waiting' AND l.account_id<>actor AND player.credit>=30
      AND (player.cooldown_until IS NULL OR player.cooldown_until<=now())
      AND NOT EXISTS (SELECT 1 FROM public.pair_blocks block WHERE block.account_a=least(actor,l.account_id)
        AND block.account_b=greatest(actor,l.account_id) AND block.until_at>now())
      AND cardinality(x.gives)>0 AND cardinality(y.gets)>0
    -- 新发布的需求优先；按需求时间而不是账号注册时间划档，编辑或重新匹配不刷新年龄。
    -- 先比较新鲜度，同档再比较可交换数量、信用、回池补偿与稀缺牌；旧需求仍可作为候选。
    ORDER BY CASE
      WHEN l.created_at > now()-interval '1 hour' THEN 0
      WHEN l.created_at > now()-interval '6 hours' THEN 1
      WHEN l.created_at > now()-interval '24 hours' THEN 2
      WHEN l.created_at > now()-interval '48 hours' THEN 3
      ELSE 4 END,
      least(cardinality(x.gives),cardinality(y.gets),budget) DESC,
      (CASE WHEN player.credit>=90 THEN 1.0 WHEN player.credit>=60 THEN 0.6 ELSE 0.3 END) +
      CASE WHEN l.priority_boost_until>now() THEN 5 ELSE 0 END +
      (SELECT coalesce(sum((pool_stats->'rarity'->>card::text)::numeric),0) FROM unnest(x.gives||y.gets) card) DESC,
      l.created_at DESC,l.id LIMIT 1;
    EXIT WHEN NOT FOUND;
    SELECT * INTO STRICT b FROM public.listings WHERE id=candidate.id;
    n := candidate.k; pairs := '[]';
    FOR i IN 1..n LOOP
      PERFORM swap_private.reserve(a.id,candidate.gives[i],candidate.gets[i]);
      PERFORM swap_private.reserve(b.id,candidate.gets[i],candidate.gives[i]);
      pairs := pairs || jsonb_build_array(jsonb_build_object('aGives',candidate.gives[i],'bGives',candidate.gets[i]));
    END LOOP;
    INSERT INTO public.matches(region,account_a,account_b,listing_a,listing_b,partner_a,partner_b,pairs,scanned_by)
    VALUES (a.region,actor,b.account_id,a.id,b.id,
      jsonb_build_object('uid',a.uid_snapshot,'uidMasked',swap_private.mask_uid(a.uid_snapshot),'server',a.server,'note',a.note),
      jsonb_build_object('uid',b.uid_snapshot,'uidMasked',swap_private.mask_uid(b.uid_snapshot),'server',b.server,'note',b.note),pairs,actor) RETURNING * INTO m;
    created := created || jsonb_build_array(swap_private.match_view(m,actor)); budget := budget-n;
  END LOOP;
  RETURN created;
END $$;

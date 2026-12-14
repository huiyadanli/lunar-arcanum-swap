import { maskUid } from '../src/lib/uid.js';
import { DAY, decode, fail, json, read, sql, uid } from './db.js';

export const eligible = `l.status='waiting' AND l.give<>'{}' AND json_array_length(l.want)>0
  AND p.credit>=30 AND (p.cooldown_until IS NULL OR p.cooldown_until<=?1)`;

// 数据库内聚合，轮询和全量状态都无需下载整个匹配池。
function poolQuery(region) {
  return ['SELECT waiting,supply,demand FROM pool_segments WHERE region=?', region];
}
export function poolStats(rows) {
  const stats = { waiting: 0, supply: {}, demand: {}, rarity: {} };
  for (const row of rows) {
    stats.waiting += row.waiting;
    for (const kind of ['supply', 'demand']) {
      const values = JSON.parse(row[kind]);
      for (const card in values) stats[kind][card] = (stats[kind][card] || 0) + values[card];
    }
  }
  return rarity(stats);
}
function rarity(stats) {
  stats.rarity = {};
  for (const [k, n] of Object.entries(stats.demand)) stats.rarity[k] = n / ((stats.supply[k] || 0) + 1);
  return stats;
}
function adjust(stats, l, sign) {
  if (!l.want.length || !Object.keys(l.give).length) return;
  for (const [k, n] of Object.entries(l.give)) stats.supply[k] = (stats.supply[k] || 0) + sign * n;
  for (const k of l.want) stats.demand[k] = (stats.demand[k] || 0) + sign;
}
export function close(l, now) {
  if (l.status !== 'waiting') return;
  Object.assign(l, { status: 'closed', give: {}, want: [], version: l.version + 1, updated_at: now });
}
function reserve(l, give, get, now) {
  if (!l.give[give] || !l.want.includes(get)) fail('CARDS_LOCKED');
  if (--l.give[give] === 0) delete l.give[give];
  l.want = l.want.filter((c) => c !== get);
  l.reserved_give[give] = (l.reserved_give[give] || 0) + 1;
  l.reserved_want.push(get);
  l.updated_at = now;
  l.version++;
}

function snapshot(l) {
  return { uid: l.uid_snapshot, uidMasked: maskUid(l.uid_snapshot), server: l.server, note: l.note };
}

// 每次选中者必定用尽一个方向的互补牌或本轮预算，故不会再参与本轮下一次选择。
// 大池候选过多时沿用 SQL 排名，给 Worker 的 CPU 和返回体设上界。
const maxCandidates = 1024;
const bits = (cards) => cards.reduce((n, c) => n | (1 << c), 0);
function candidateQuery(a, now) {
  return [
    `SELECT i.id,i.offers,i.needs,p.credit,l.created_at,l.priority_boost_until
    FROM pool_index i CROSS JOIN listings l ON l.id=i.id CROSS JOIN players p ON p.account_id=l.account_id
    WHERE i.region=?2 AND i.server=?3 AND (i.offers & ?6) AND (i.needs & ?5)
      AND ${eligible} AND l.account_id<>?4
      AND l.account_id NOT IN (SELECT b.value->>'$.partner' FROM archive h,json_each(h.blocks) b
        WHERE h.owner=?4 AND (b.value->>'$.until_at')>?1)
      AND NOT EXISTS (SELECT 1 FROM pair_blocks WHERE account_a=min(?4,l.account_id)
        AND account_b=max(?4,l.account_id) AND until_at>?1)
    LIMIT ${maxCandidates + 1}`,
    now,
    a.region,
    a.server,
    a.account_id,
    bits(Object.keys(a.give)),
    bits(a.want),
  ];
}
function cardList(mask) {
  const cards = [];
  while (mask) {
    const bit = mask & -mask;
    cards.push(31 - Math.clz32(bit));
    mask ^= bit;
  }
  return cards;
}
function cardCount(mask, limit) {
  let count = 0;
  while (mask && count < limit) {
    mask &= mask - 1;
    count++;
  }
  return count;
}
const ageTier = (ms) => (ms < 3600000 ? 0 : ms < 21600000 ? 1 : ms < DAY ? 2 : ms < 2 * DAY ? 3 : 4);
async function choose(tx, a, rows, stats, budget) {
  const give = bits(Object.keys(a.give)),
    want = bits(a.want);
  let top;
  for (const row of rows) {
    const x = row.needs & give,
      y = row.offers & want;
    if (!x || !y) continue;
    const tier = ageTier(tx.now - row.created_at);
    if (top && tier > top.tier) continue;
    const n = Math.min(cardCount(x, budget), cardCount(y, budget));
    if (top && tier === top.tier && n < top.n) continue;
    let rare = 0;
    for (let mask = x | y; mask; mask &= mask - 1) rare += stats.rarity[31 - Math.clz32(mask & -mask)] || 0;
    const score =
      (row.credit >= 90 ? 1 : row.credit >= 60 ? 0.6 : 0.3) +
      (row.priority_boost_until > tx.now ? 5 : 0) +
      rare;
    const diff =
      top &&
      (top.tier - tier ||
        n - top.n ||
        score - top.score ||
        row.created_at - top.row.created_at ||
        (row.id < top.row.id ? 1 : -1));
    if (!top || diff > 0) top = { row, tier, n, score, x, y };
  }
  if (!top) return null;
  const { row, x, y } = top;
  const b = decode(
    await sql(tx.db, "SELECT * FROM listings WHERE id=? AND status='waiting'", row.id).first(),
  );
  // 排名后另一位玩家可能已占牌，交给区服版本校验重试。
  if (!b || bits(Object.keys(b.give)) !== row.offers || bits(b.want) !== row.needs)
    fail('RESERVATION_INCONSISTENT', 500);
  const byRarity = (x, y) => (stats.rarity[y] || 0) - (stats.rarity[x] || 0) || x - y;
  return { b, credit: row.credit, gives: cardList(x).sort(byRarity), gets: cardList(y).sort(byRarity) };
}

async function best(tx, a, used, stats, budget) {
  const mask = (cards) => cards.reduce((bits, card) => bits | (1 << card), 0);
  const row = await sql(
    tx.db,
    `WITH candidates AS MATERIALIZED (
    SELECT l.*,p.credit,
      (SELECT json_group_array(x.value) FROM json_each(l.want) x WHERE ?5 & (1 << x.value)) offers,
      (SELECT json_group_array(CAST(y.key AS INTEGER)) FROM json_each(l.give) y WHERE ?6 & (1 << y.key)) needs
    FROM listings l JOIN players p ON p.account_id=l.account_id
    WHERE l.id IN (SELECT id FROM pool_index WHERE region=?2 AND server=?3 AND (offers & ?6) AND (needs & ?5))
      AND ${eligible} AND l.account_id<>?4
      AND l.id NOT IN (SELECT value FROM json_each(?7))
      AND l.account_id NOT IN (SELECT b.value->>'$.partner' FROM archive h,json_each(h.blocks) b
        WHERE h.owner=?4 AND (b.value->>'$.until_at')>?1)
      AND NOT EXISTS (SELECT 1 FROM pair_blocks WHERE account_a=min(?4,l.account_id)
        AND account_b=max(?4,l.account_id) AND until_at>?1)
  )
  SELECT * FROM candidates WHERE json_array_length(offers)>0 AND json_array_length(needs)>0
  ORDER BY CASE WHEN created_at>?1-3600000 THEN 0 WHEN created_at>?1-21600000 THEN 1
    WHEN created_at>?1-86400000 THEN 2 WHEN created_at>?1-172800000 THEN 3 ELSE 4 END,
    min(json_array_length(offers),json_array_length(needs),?8) DESC,
    (CASE WHEN credit>=90 THEN 1.0 WHEN credit>=60 THEN 0.6 ELSE 0.3 END
      + CASE WHEN priority_boost_until>?1 THEN 5 ELSE 0 END
      + (SELECT coalesce(sum(json_extract(?9,'$."'||value||'"')),0) FROM
        (SELECT value FROM json_each(offers) UNION SELECT value FROM json_each(needs)))) DESC,
    created_at DESC,id LIMIT 1`,
    tx.now,
    a.region,
    a.server,
    a.account_id,
    mask(Object.keys(a.give)),
    mask(a.want),
    json(used),
    budget,
    json(stats.rarity),
  ).first();
  if (!row) return null;
  const { offers, needs, credit, ...listing } = row;
  const byRarity = (x, y) => (stats.rarity[y] || 0) - (stats.rarity[x] || 0) || x - y;
  return {
    b: decode(listing),
    credit,
    gives: JSON.parse(offers).sort(byRarity),
    gets: JSON.parse(needs).sort(byRarity),
  };
}

export async function scan(tx, a, player, isNew = true, sqlOnly = false) {
  if (player.credit < 60 || !a.want.length || !Object.keys(a.give).length) return [];
  const [groups, candidates] = await read(
    tx.db,
    poolQuery(a.region),
    ...(sqlOnly ? [] : [candidateQuery(a, tx.now)]),
  );
  const stats = poolStats(groups);
  // 重匹配时本人的未预留牌已计入统计，新发布的需求尚未入库。
  if (isNew) adjust(stats, a, 1);
  let budget = 3;
  const created = [];
  while (budget && a.want.length && Object.keys(a.give).length) {
    const choice =
      candidates && candidates.length <= maxCandidates
        ? await choose(tx, a, candidates, rarity(stats), budget)
        : await best(
            tx,
            a,
            created.map((m) => m.listing_b),
            rarity(stats),
            budget,
          );
    if (!choice) break;
    const { b, credit, gives, gets } = choice;
    const pairs = [];
    adjust(stats, a, -1);
    adjust(stats, b, -1);
    for (let i = 0; i < Math.min(gives.length, gets.length, budget); i++) {
      reserve(a, gives[i], gets[i], tx.now);
      reserve(b, gets[i], gives[i], tx.now);
      pairs.push({ aGives: gives[i], bGives: gets[i] });
    }
    adjust(stats, a, 1);
    adjust(stats, b, 1);
    budget -= pairs.length;
    tx.save('listings', b, ['id']);
    created.push({
      id: uid(),
      region: a.region,
      account_a: a.account_id,
      account_b: b.account_id,
      listing_a: a.id,
      listing_b: b.id,
      partner_a: snapshot(a),
      partner_b: snapshot(b),
      pairs,
      scanned_by: a.account_id,
      status: 'matched',
      created_at: tx.now,
      expires_at: tx.now + 2 * DAY,
      confirm_a: null,
      confirm_b: null,
      credit_b: credit,
    });
  }
  return created;
}

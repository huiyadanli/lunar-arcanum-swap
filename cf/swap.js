import { Buffer } from 'node:buffer';
import { maskUid } from '../src/lib/uid.js';
import { DAY, decode, fail, json, read, sql, transact, uid } from './db.js';
import { scan, close } from './matching.js';
import { appeal, confirm } from './settlement.js';

const level = (n) => (n >= 90 ? 5 : n >= 60 ? 4 : n >= 30 ? 2 : 1);
const matchQuery = `SELECT m.*,a.credit credit_a,b.credit credit_b FROM matches m
  JOIN players a ON a.account_id=m.account_a JOIN players b ON b.account_id=m.account_b
  WHERE (m.account_a=?1 OR m.account_b=?1)`;
const waiting = "SELECT * FROM listings WHERE account_id=? AND status='waiting'";
const active = "status IN ('matched','confirming')";
function me(p, type) {
  return {
    accountId: p.account_id,
    accountType: type,
    uid: p.uid,
    uidMasked: maskUid(p.uid) || null,
    server: p.server,
    region: p.region,
    creditLevel: level(p.credit),
    completedCount: p.completed_count,
    cooldownUntil: p.cooldown_until,
  };
}
function listing(l) {
  if (!l) return null;
  return {
    id: l.id,
    give: l.give,
    want: l.want,
    reservedGive: l.reserved_give,
    reservedWant: l.reserved_want,
    mode: l.mode,
    note: l.note,
    server: l.server,
    region: l.region,
    version: l.version,
    createdAt: l.created_at,
    updatedAt: l.updated_at,
  };
}
function open(m, now) {
  return ['matched', 'confirming'].includes(m.status) && m.expires_at > now;
}
function match(m, actor, now) {
  const a = m.account_a === actor;
  if (!a && m.account_b !== actor) fail('NOT_FOUND', 404);
  const partner = a ? m.partner_b : m.partner_a;
  const revealed = (a ? m.revealed_at_a : m.revealed_at_b) != null;
  return {
    id: m.id,
    status: m.status,
    createdAt: m.created_at,
    expiresAt: m.expires_at,
    revealed,
    partnerRevealed: (a ? m.revealed_at_b : m.revealed_at_a) != null,
    partner: {
      uidMasked: partner.uidMasked,
      server: partner.server,
      note: partner.note,
      creditLevel: level(a ? m.credit_b : m.credit_a),
      ...(revealed && open(m, now) ? { uid: partner.uid } : {}),
    },
    pairs: m.pairs.map((pair) => ({
      give: a ? pair.aGives : pair.bGives,
      get: a ? pair.bGives : pair.aGives,
    })),
    scannedBy: m.scanned_by === actor ? 'me' : 'partner',
    myConfirm: a ? m.confirm_a : m.confirm_b,
    partnerConfirm: a ? m.confirm_b : m.confirm_a,
  };
}

function emptyPlayer(id, now) {
  return {
    account_id: id,
    uid: null,
    server: null,
    region: null,
    credit: 100,
    completed_count: 0,
    fail_streak: 0,
    cooldown_until: null,
    quota_reset_at: null,
    last_bad_at: null,
    recovered_at: now,
    created_at: now,
  };
}

// 仅在等待页需要人数。按数据库和区服缓存短时统计，不缓存 UID 或交易详情。
const poolCounts = new WeakMap();
async function waitingCount(db, region, now) {
  if (!poolCounts.has(db)) poolCounts.set(db, new Map());
  const counts = poolCounts.get(db);
  const current = counts.get(region);
  if (current?.until > now) return current.value;
  const value = await sql(
    db,
    'SELECT coalesce(sum(waiting),0) n FROM pool_segments WHERE region=?',
    region,
  ).first('n');
  counts.set(region, { value, until: now + 30000 });
  return value;
}

export function guestState({ id, type }) {
  const now = Date.now();
  return {
    me: me(emptyPlayer(id, now), type),
    listing: null,
    matches: [],
    history: [],
    nextHistoryCursor: null,
    quota: { left: 1, resetAt: now },
    stats: { waiting: 0 },
  };
}

export async function state(db, { id, type, pending }, { light, historyCursor, withCount = !light } = {}) {
  const now = Date.now();
  const order = ' ORDER BY m.created_at DESC,m.id DESC';
  const page = historyCursor
    ? [' AND (m.created_at,m.id)<(?,?)', Date.parse(historyCursor.at), historyCursor.id]
    : [''];
  const [[p], [l], current, history, archived] = await read(
    db,
    ['SELECT * FROM players WHERE account_id=?', id],
    [waiting, id],
    [matchQuery + ' AND m.' + active + order, id],
    ...(light
      ? []
      : [
          [
            matchQuery + " AND m.status NOT IN ('matched','confirming')" + page[0] + order + ' LIMIT 21',
            id,
            ...page.slice(1),
          ],
          [
            `SELECT m.*,a.credit credit_a,b.credit credit_b FROM archived_matches m
             JOIN players a ON a.account_id=m.account_a JOIN players b ON b.account_id=m.account_b
             WHERE m.owner=?1` +
              page[0] +
              order +
              ' LIMIT 21',
            id,
            ...page.slice(1),
          ],
        ]),
  );
  if (!p && !pending) fail('UNAUTHENTICATED', 401);
  if (archived?.length) {
    history.push(...archived);
    history.sort((a, b) => b.created_at - a.created_at || (a.id > b.id ? -1 : 1));
  }
  const show = (row) => match(decode(row), id, now);
  const last = history?.[19];
  return {
    me: me(p || emptyPlayer(id, now), type),
    listing: listing(decode(l)),
    matches: current.map(show),
    history: light ? null : history.slice(0, 20).map(show),
    stats: withCount ? { waiting: l ? await waitingCount(db, l.region, now) : 0 } : null,
    nextHistoryCursor:
      history?.length > 20
        ? Buffer.from(json({ at: new Date(last.created_at).toISOString(), id: last.id })).toString(
            'base64url',
          )
        : null,
    quota: { left: p?.quota_reset_at > now ? 0 : 1, resetAt: Math.max(now, p?.quota_reset_at || 0) },
  };
}

async function loadMatch(tx, id, actor) {
  const m = decode(await sql(tx.db, matchQuery + ' AND m.id=?2', actor, id).first());
  if (!m) fail('NOT_FOUND', 404);
  tx.guard(m.region);
  return m;
}
function reveal(m, actor, now) {
  if (!open(m, now)) fail('MATCH_CLOSED');
  return { uid: (m.account_a === actor ? m.partner_b : m.partner_a).uid };
}
async function replay(tx, actor, record, action, data) {
  // 也兼容从 PG 导入的老响应。历史快照里的对方 UID 永远不直接回放。
  const result = JSON.parse(record.response);
  const load = (id) => loadMatch(tx, id, actor);
  if (action === 'reveal') return reveal(await load(data.matchId), actor, tx.now);
  if (result.match) result.match = match(await load(result.match.id), actor, tx.now);
  if (result.matches)
    for (const [i, m] of result.matches.entries()) result.matches[i] = match(await load(m.id), actor, tx.now);
  return result;
}

async function changeListing(tx, p, type, l, hasActive, action, data) {
  const now = tx.now,
    actor = p.account_id;
  if (!p.uid) fail('UID_REQUIRED', 422);
  const scanning = action === 'publish' || action === 'rematch';
  if (scanning && p.cooldown_until > now) fail('COOLDOWN', 429, { retryAt: p.cooldown_until });
  if (scanning && p.quota_reset_at > now) fail('DAILY_LIMIT', 429, { retryAt: p.quota_reset_at });
  if (data.note?.text && type !== 'bili') fail('NOTE_TEXT_FORBIDDEN', 403);
  if (action === 'publish') {
    if (l) fail('LISTING_EXISTS');
    if (hasActive) fail('ACTIVE_EXCHANGE');
    l = {
      id: uid(),
      account_id: actor,
      uid_snapshot: p.uid,
      server: p.server,
      region: p.region,
      give: data.give,
      want: data.want,
      reserved_give: {},
      reserved_want: [],
      mode: data.mode,
      note: data.note,
      status: 'waiting',
      version: 1,
      created_at: now,
      updated_at: now,
      priority_boost_until: null,
    };
  } else if (!l) fail('NO_LISTING', 404);
  if (action === 'edit') {
    if (l.version !== data.version) fail('VERSION_CONFLICT');
    if (data.want.some((card) => l.reserved_want.includes(card))) fail('CARDS_LOCKED');
    Object.assign(l, {
      give: data.give,
      want: data.want,
      note: data.note,
      updated_at: now,
      version: l.version + 1,
    });
  }
  if (action === 'withdraw') {
    close(l, now);
    tx.add('UPDATE players SET quota_reset_at=NULL WHERE account_id=?', actor);
  }
  const created = scanning ? await scan(tx, l, p, action === 'publish') : [];
  tx.save('listings', l, ['id']);
  if (scanning) {
    tx.add(
      'UPDATE players SET quota_reset_at=? WHERE account_id=?',
      now + (type === 'bili' ? 60000 : 1200000),
      actor,
    );
    for (const { credit_b, ...row } of created) tx.save('matches', row, ['id']);
    return { listing: listing(l), matches: created.map((m) => match(m, actor, now)) };
  }
  return { listing: action === 'withdraw' ? null : listing(l) };
}

// 揭示只是一次条件更新，重试时仍检查身份、截止时间和状态，不持久化明文响应。
async function revealOnce(db, actor, id) {
  const now = Date.now();
  const m = await sql(
    db,
    `UPDATE matches SET
    revealed_at_a=CASE WHEN account_a=?1 THEN ?2 ELSE revealed_at_a END,
    revealed_at_b=CASE WHEN account_b=?1 THEN ?2 ELSE revealed_at_b END
    WHERE id=?3 AND status IN ('matched','confirming') AND expires_at>?2
    AND ((account_a=?1 AND revealed_at_a IS NULL) OR (account_b=?1 AND revealed_at_b IS NULL))
    RETURNING account_a,partner_a,partner_b,expires_at,status`,
    actor,
    now,
    id,
  ).first();
  if (m) return reveal(decode(m), actor, now);
  const row = await sql(
    db,
    'SELECT account_a,partner_a,partner_b,expires_at,status FROM matches WHERE id=?1 AND (account_a=?2 OR account_b=?2)',
    id,
    actor,
  ).first();
  if (!row) fail('NOT_FOUND', 404);
  return reveal(decode(row), actor, Date.now());
}

async function changeMatch(tx, actor, action, { matchId, ...data }) {
  const m = await loadMatch(tx, matchId, actor);
  if (action === 'confirm') {
    const outcome = await confirm(tx, m, actor, data);
    return { match: match(m, actor, tx.now), outcome };
  }
  if (data.kind === 'appeal') await appeal(tx, m);
  const existing = await sql(
    tx.db,
    'SELECT id,status FROM feedback WHERE reporter_account_id=? AND match_id=? AND kind=?',
    actor,
    m.id,
    data.kind,
  ).first();
  const id = existing?.id || uid();
  tx.add(
    `INSERT INTO feedback(id,reporter_account_id,target_account_id,match_id,kind,reason,note,created_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET reason=excluded.reason,note=excluded.note`,
    id,
    actor,
    m.account_a === actor ? m.account_b : m.account_a,
    m.id,
    data.kind,
    data.reason ?? null,
    data.note ?? null,
    tx.now,
  );
  return { id, status: existing?.status || 'pending' };
}

export async function dispatch(db, { id, type, pending }, action, data, key, fingerprint) {
  if (action === 'reveal') return revealOnce(db, id, data.matchId);
  return transact(db, async (tx) => {
    const checkActive = action === 'publish' || action === 'profile';
    const [[existing], [record], [current] = [], trades = []] = await read(
      db,
      ['SELECT * FROM players WHERE account_id=?', id],
      [
        'SELECT fingerprint,response FROM request_records WHERE account_id=? AND request_key=? AND expires_at>?',
        id,
        key,
        tx.now,
      ],
      ...(!data.matchId ? [[waiting, id]] : []),
      ...(checkActive
        ? [[`SELECT 1 FROM matches WHERE (account_a=? OR account_b=?) AND ${active} LIMIT 1`, id, id]]
        : []),
    );
    const p = existing || emptyPlayer(id, tx.now);
    if (!existing) {
      if (!pending) fail('UNAUTHENTICATED', 401);
      if (action === 'profile' && data.uid && !data.toyOpenIdHmac)
        return { me: me(Object.assign(p, data), type), draft: true };
      if (action !== 'publish' || !data.profile?.uid) fail('UID_REQUIRED', 422);
      Object.assign(p, data.profile);
      tx.add(
        'INSERT INTO accounts(id,account_type,credential_hash,created_at) VALUES(?,?,?,?)',
        id,
        type,
        pending,
        tx.now,
      );
      tx.save('players', p, ['account_id']);
    }
    tx.guard(p.region);
    if (record) {
      if (record.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT');
      return replay(tx, id, record, action, data);
    }
    if (action === 'publish' && data.profile && data.profile.uid !== p.uid) fail('PROFILE_CHANGED');
    let result;
    if (action === 'profile') {
      if (data.uid && p.uid !== data.uid) {
        if (current || trades.length) fail('ACTIVE_EXCHANGE');
        tx.guard(data.region);
        Object.assign(p, { uid: data.uid, server: data.server, region: data.region });
        tx.save('players', p, ['account_id']);
      }
      if (data.toyOpenIdHmac) {
        if (type !== 'bili') fail('BILI_REQUIRED', 403);
        tx.add('UPDATE accounts SET toy_open_id_hmac=? WHERE id=?', data.toyOpenIdHmac, id);
      }
      result = { me: me(p, type) };
    } else if (data.matchId) result = await changeMatch(tx, id, action, data);
    else
      result = await changeListing(
        tx,
        p,
        type,
        decode(current),
        trades.length,
        action,
        structuredClone(data),
      );
    // 不保存无变化的资料请求。其余写操作保留幂等保护，历史详情通过 ID 重取。
    if (action === 'profile' && !data.toyOpenIdHmac && !tx.dirty) return result;
    const cached = result.match
      ? { ...result, match: { id: result.match.id } }
      : result.matches
        ? { ...result, matches: result.matches.map((m) => ({ id: m.id })) }
        : result;
    tx.save(
      'request_records',
      { account_id: id, request_key: key, fingerprint, response: cached, expires_at: tx.now + DAY },
      ['account_id', 'request_key'],
    );
    return result;
  });
}

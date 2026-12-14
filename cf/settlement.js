import { DAY, decode, fail, json, read, sql, transact } from './db.js';
import { close } from './matching.js';

function release(l, give, get, completed, now) {
  if (!l.reserved_give[give] || !l.reserved_want.includes(get)) fail('RESERVATION_INCONSISTENT', 500);
  if (--l.reserved_give[give] === 0) delete l.reserved_give[give];
  l.reserved_want = l.reserved_want.filter((c) => c !== get);
  if (!completed && l.status === 'waiting') {
    l.give[give] = (l.give[give] || 0) + 1;
    if (!l.want.includes(get)) l.want.push(get);
  }
  l.version++;
  l.updated_at = now;
}

// 申诉只替换原交换的两笔流水，按原发生顺序重算，不能再次退牌或清除下一轮额度。
export function rebuild(player, events) {
  Object.assign(player, {
    credit: 100,
    completed_count: 0,
    fail_streak: 0,
    cooldown_until: null,
    last_bad_at: null,
    recovered_at: player.created_at,
  });
  applyEvents(player, events);
}

function applyEvents(player, events) {
  let {
    credit,
    completed_count: completed,
    fail_streak: streak,
    cooldown_until: cooldown,
    last_bad_at: lastBad,
    recovered_at: recovered,
  } = player;
  for (const e of events) {
    if (e.kind === 'reset') {
      credit = 50;
      streak = 0;
      cooldown = null;
      recovered = e.created_at;
    } else if (e.kind === 'recovery') {
      credit = Math.min(100, credit + 5);
      recovered = e.created_at;
    } else {
      credit = Math.max(0, Math.min(150, credit + e.points));
      completed += e.completed;
      if (e.completed) streak = 0;
      else if (e.responsible) streak++;
      if (e.points < 0) lastBad = e.created_at;
      if (credit < 30 || streak >= 3) cooldown = Math.max(cooldown || 0, e.created_at + 7 * DAY);
    }
  }
  Object.assign(player, {
    credit,
    completed_count: completed,
    fail_streak: streak,
    cooldown_until: cooldown,
    last_bad_at: lastBad,
    recovered_at: recovered,
  });
}

function addEvent(tx, player, history, event) {
  tx.guard(player.region);
  tx.save('credit_events', event, ['event_id', 'account_id']);
  if (history === null) {
    applyEvents(player, [event]);
    tx.save('players', player, ['account_id']);
    return;
  }
  const previous = history.findIndex(
    (e) => e.account_id === player.account_id && e.event_id === event.event_id,
  );
  if (previous < 0) history.push(event);
  else history[previous] = event;
  const next = history.filter((e) => e.account_id === player.account_id);
  next.sort((a, b) => a.created_at - b.created_at || (a.event_id < b.event_id ? -1 : 1));
  rebuild(player, next);
  tx.save('players', player, ['account_id']);
}

// 普通结算直接追加，只有冲正或同毫秒乱序才回放历史。
function recentEvent(accounts, now) {
  return [
    'SELECT 1 FROM credit_events INDEXED BY credit_owner WHERE account_id IN (SELECT value FROM json_each(?)) AND created_at>=? LIMIT 1',
    accounts,
    now,
  ];
}
const eventHistory = (accounts) => [
  'SELECT * FROM all_credit_events WHERE account_id IN (SELECT value FROM json_each(?))',
  accounts,
];
async function settlementSnapshot(tx, matches, correction = false) {
  const accounts = json(matches.flatMap((m) => [m.account_a, m.account_b]));
  const ids = json(matches.flatMap((m) => [m.listing_a, m.listing_b]));
  const [players, listings, events] = await read(
    tx.db,
    ['SELECT * FROM players WHERE account_id IN (SELECT value FROM json_each(?))', accounts],
    ['SELECT * FROM listings WHERE id IN (SELECT value FROM json_each(?))', ids],
    correction ? eventHistory(accounts) : recentEvent(accounts, tx.now),
  );
  let history = correction ? events : null;
  if (!correction && events.length) history = (await sql(tx.db, ...eventHistory(accounts)).all()).results;
  return [players, listings, history];
}

async function settle(tx, m, status, completed = [], points = [0, 0], faults = [false, false], snapshot) {
  const first = m.settled_at == null;
  const [players, listings, history] = snapshot || (await settlementSnapshot(tx, [m], !first));
  m.status = status;
  m.settled_at ??= tx.now;
  for (const [i, side] of ['a', 'b'].entries()) {
    const account = m['account_' + side];
    const p = players.find((r) => r.account_id === account);
    const l = decode(listings.find((r) => r.id === m['listing_' + side]));
    if (first) {
      if (status === 'completed') {
        close(l, tx.now);
        p.quota_reset_at = null;
      }
      for (const [index, pair] of m.pairs.entries()) {
        release(
          l,
          i ? pair.bGives : pair.aGives,
          i ? pair.aGives : pair.bGives,
          completed.includes(index),
          tx.now,
        );
      }
    }
    if (!faults[i] && status !== 'completed' && l.status === 'waiting') l.priority_boost_until = tx.now + DAY;
    tx.save('listings', l, ['id']);
    addEvent(tx, p, history, {
      account_id: account,
      event_id: 'match:' + m.id,
      kind: 'match',
      points: points[i],
      completed: Number(status === 'completed'),
      responsible: Number(faults[i]),
      created_at: m.settled_at,
    });
    m['credit_' + side] = p.credit;
  }
  if (status !== 'completed') {
    tx.add(
      `INSERT INTO pair_blocks VALUES (?,?,?) ON CONFLICT(account_a,account_b)
      DO UPDATE SET until_at=max(until_at,excluded.until_at)`,
      ...[m.account_a, m.account_b].sort(),
      tx.now + 30 * DAY,
    );
  }
}

function saveMatch(tx, m) {
  tx.add(
    `UPDATE matches SET confirm_a=?,confirm_b=?,status=?,settled_at=?,expires_at=? WHERE id=?`,
    m.confirm_a ? json(m.confirm_a) : null,
    m.confirm_b ? json(m.confirm_b) : null,
    m.status,
    m.settled_at,
    m.expires_at,
    m.id,
  );
}

export async function appeal(tx, m) {
  if (!['expired', 'failed', 'disputed'].includes(m.status) || m.settled_at < tx.now - DAY)
    fail('APPEAL_CLOSED');
  if (m.status !== 'disputed') {
    await settle(tx, m, 'disputed');
    saveMatch(tx, m);
  }
}

const blame = (reason, me, other) => (reason === 'self' ? me : reason === 'other' ? null : other);
export async function confirm(tx, m, actor, data) {
  const mine = actor === m.account_a ? 'confirm_a' : 'confirm_b';
  const other = m[mine === 'confirm_a' ? 'confirm_b' : 'confirm_a'];
  const partner = actor === m.account_a ? m.account_b : m.account_a;
  const success = data.result === 'completed';
  if (success) data.completedPairs ??= m.pairs.map((_, i) => i);
  if (m[mine]) {
    const old = m[mine];
    if (
      old.result !== data.result ||
      old.reason !== data.reason ||
      old.note !== data.note ||
      json(old.completedPairs) !== json(data.completedPairs)
    )
      fail('CONFIRM_ALREADY_SUBMITTED');
    return m.status;
  }
  if (['completed', 'expired', 'disputed'].includes(m.status) || m.expires_at <= tx.now) fail('MATCH_CLOSED');
  if (success && data.completedPairs.some((i) => i >= m.pairs.length)) fail('INVALID_COMPLETED_PAIRS', 422);
  m[mine] = { ...data, at: tx.now };
  let outcome;
  if (other) {
    if (
      other.result !== data.result ||
      (success
        ? json(other.completedPairs) !== json(data.completedPairs)
        : blame(other.reason, partner, actor) !== blame(data.reason, actor, partner))
    ) {
      await settle(tx, m, 'disputed');
    } else if (success) await settle(tx, m, 'completed', data.completedPairs, [6, 6]);
  } else if (success) {
    m.status = 'confirming';
    m.expires_at = tx.now + 600000;
    tx.add(
      `UPDATE listings SET status='closed',give='{}',want='[]',version=version+1,updated_at=?
      WHERE id IN (?,?) AND status='waiting'`,
      tx.now,
      m.listing_a,
      m.listing_b,
    );
  } else {
    const responsible = blame(data.reason, actor, partner);
    const penalty =
      responsible === actor ? -5 : ['no_card', 'changed_mind'].includes(data.reason) ? -10 : -15;
    const faults = [m.account_a, m.account_b].map((id) => id === responsible);
    await settle(
      tx,
      m,
      'failed',
      [],
      faults.map((f) => (f ? penalty : 0)),
      faults,
    );
    outcome = responsible === partner ? 'back_to_pool' : 'released';
  }
  saveMatch(tx, m);
  return outcome || m.status;
}

const duePlayer = `account_id IN (
  SELECT account_id FROM players INDEXED BY players_cooldown WHERE cooldown_until IS NOT NULL AND cooldown_until<=?1
  UNION SELECT account_id FROM players INDEXED BY players_recovery
  WHERE credit<100 AND max(recovered_at,coalesce(last_bad_at,created_at))<=?1-604800000 LIMIT 50)`;
const groupSize = 20;
async function expire(tx) {
  const matches = (
    await sql(
      tx.db,
      `SELECT * FROM matches WHERE status IN ('matched','confirming')
    AND expires_at<=? ORDER BY expires_at,id LIMIT ?`,
      tx.now,
      groupSize,
    ).all()
  ).results;
  if (!matches.length) return 0;
  // 同一需求可能同时有多个未结算匹配。整批复用可变的预留数量与信用流水，逐笔累加后一次提交。
  const snapshot = await settlementSnapshot(tx, matches);
  // 同批事件使用同一时间戳，顺序与全量回放的 event_id 一致。
  matches.sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const m of matches.map(decode)) {
    tx.guard(m.region);
    const confirmation = m.confirm_a || m.confirm_b;
    if (confirmation?.result === 'completed') {
      await settle(
        tx,
        m,
        'completed',
        confirmation.completedPairs,
        [m.confirm_a ? 6 : 2, m.confirm_b ? 6 : 2],
        undefined,
        snapshot,
      );
    } else await settle(tx, m, 'expired', [], [-5, -5], [true, true], snapshot);
    saveMatch(tx, m);
  }
  return matches.length;
}
async function recover(tx) {
  const players = (await sql(tx.db, `SELECT * FROM players WHERE ${duePlayer} LIMIT 50`, tx.now).all())
    .results;
  if (!players.length) return 0;
  const accounts = json(players.map((p) => p.account_id));
  const history = (await sql(tx.db, ...recentEvent(accounts, tx.now)).first())
    ? (await sql(tx.db, ...eventHistory(accounts)).all()).results
    : null;
  for (const p of players) {
    const reset = p.cooldown_until != null && p.cooldown_until <= tx.now;
    addEvent(tx, p, history, {
      account_id: p.account_id,
      event_id: reset ? 'reset:' + p.cooldown_until : 'recovery:' + Math.floor(tx.now / DAY),
      kind: reset ? 'reset' : 'recovery',
      points: reset ? 0 : 5,
      completed: 0,
      responsible: 0,
      created_at: tx.now,
    });
  }
  return players.length;
}

export async function maintenance(db, { scheduledTime } = {}) {
  const now = Date.now();
  // 到期交易和信用恢复每分钟检查。过期键的读取已有时间条件，可延后物理清理。
  if (scheduledTime == null || Math.floor(scheduledTime / 60000) % 15 === 0)
    await read(
      db,
      [
        'DELETE FROM request_records WHERE (account_id,request_key) IN (SELECT account_id,request_key FROM request_records WHERE expires_at<=? LIMIT 500)',
        now,
      ],
      [
        'DELETE FROM pair_blocks WHERE rowid IN (SELECT rowid FROM pair_blocks WHERE until_at<=? LIMIT 500)',
        now,
      ],
      [
        'DELETE FROM admin_attempts WHERE rowid IN (SELECT rowid FROM admin_attempts WHERE until_at<=? LIMIT 500)',
        now,
      ],
    );
  const due = await sql(
    db,
    `SELECT
    EXISTS(SELECT 1 FROM matches INDEXED BY due WHERE status IN ('matched','confirming') AND expires_at<=?1) trades,
    EXISTS(SELECT 1 FROM players INDEXED BY players_cooldown WHERE cooldown_until IS NOT NULL AND cooldown_until<=?1)
    OR EXISTS(SELECT 1 FROM players INDEXED BY players_recovery WHERE credit<100 AND max(recovered_at,coalesce(last_bad_at,created_at))<=?1-604800000) players`,
    now,
  ).first();
  let processed = 0;
  for (let group = 0; due.trades && group < 5; group++) {
    const count = await transact(db, expire);
    processed += count;
    if (count < groupSize) break;
  }
  if (due.players) processed += await transact(db, recover);
  return { processed };
}

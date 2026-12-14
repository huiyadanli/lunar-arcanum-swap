import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { adminQuery } from '../backend/admin.js';
import { SERVERS } from '../src/lib/uid.js';
import { fail, read, sql } from './db.js';
import { hash } from './auth.js';
import { eligible } from './matching.js';

async function authorize(env, identity, password, ip) {
  const db = env.DB;
  if (identity.type === 'bili') {
    if (!(await sql(db, 'SELECT 1 FROM admin_accounts WHERE account_id=?', identity.id).first()))
      fail('ADMIN_FORBIDDEN', 403);
    return;
  }
  if (!env.SWAP_ADMIN_TOKEN || env.SWAP_ADMIN_TOKEN.length < 32) fail('ADMIN_NOT_CONFIGURED', 503);
  if (!password) fail('ADMIN_PASSWORD_REQUIRED', 403);
  const bucket = hash(env, 'admin-ip:' + (ip || identity.id)),
    now = Date.now();
  const attempt = await sql(
    db,
    `INSERT INTO admin_attempts VALUES(?1,1,?2+300000)
    ON CONFLICT(bucket) DO UPDATE SET used=CASE WHEN until_at<=?2 THEN 1 ELSE used+1 END,
    until_at=CASE WHEN until_at<=?2 THEN ?2+300000 ELSE until_at END
    WHERE until_at<=?2 OR used<5 RETURNING used`,
    bucket,
    now,
  ).first();
  if (!attempt) fail('ADMIN_RATE_LIMITED', 429);
  const digest = (value) => Buffer.from(hash(env, 'admin-token:' + value));
  if (!timingSafeEqual(digest(password), digest(env.SWAP_ADMIN_TOKEN))) fail('ADMIN_FORBIDDEN', 403);
  await sql(db, 'UPDATE admin_attempts SET used=max(used-1,0) WHERE bucket=?', bucket).run();
}

async function overview(db, server, now) {
  const filter = " FROM all_matches WHERE (?1 IS NULL OR json_extract(partner_a,'$.server')=?1)";
  const [pool, active, statuses, [registered]] = await read(
    db,
    [
      `SELECT l.account_id,l.server,l.give,l.want FROM listings l JOIN players p ON p.account_id=l.account_id
      WHERE ${eligible} AND (?2 IS NULL OR l.server=?2)`,
      now,
      server,
    ],
    [
      'SELECT account_a,account_b,status,expires_at' + filter + " AND status IN ('matched','confirming')",
      server,
    ],
    ['SELECT status,count(*) n' + filter + ' GROUP BY status', server],
    ['SELECT count(*) n FROM players WHERE ?1 IS NULL OR server=?1', server],
  );
  const ids = active.flatMap((m) => [m.account_a, m.account_b]);
  const servers = (server ? [server] : Object.keys(SERVERS)).map((server) => ({
    server,
    waiting: 0,
    supply: {},
    demand: {},
  }));
  for (const row of pool) {
    const s = servers.find((x) => x.server === row.server);
    s.waiting++;
    for (const [card, n] of Object.entries(JSON.parse(row.give))) s.supply[card] = (s.supply[card] || 0) + n;
    for (const card of JSON.parse(row.want)) s.demand[card] = (s.demand[card] || 0) + 1;
  }
  return {
    updatedAt: now,
    poolUsers: new Set([...ids, ...pool.map((l) => l.account_id)]).size,
    waitingUsers: pool.length,
    activeUsers: new Set(ids).size,
    activeMatches: active.length,
    confirming: active.filter((m) => m.status === 'confirming').length,
    overdueMatches: active.filter((m) => m.expires_at <= now).length,
    registeredUsers: registered.n,
    statuses: Object.fromEntries(statuses.map((s) => [s.status, s.n])),
    servers,
  };
}

// 后台查询使用固定投影和参数，显式排除登录凭据、OpenID 哈希、旧认证标识等字段。
const views = {
  waiting: {
    from: 'all_listings l JOIN players p ON l.account_id=p.account_id JOIN accounts a ON a.id=l.account_id',
    columns: `l.id,l.account_id,l.uid_snapshot uid,l.server,l.status,l.give,l.want,l.reserved_give,l.reserved_want,
      l.mode,l.note,l.version,l.created_at,l.updated_at,a.account_type,p.credit,p.cooldown_until`,
    owner: ['l.account_id'],
    search: ['l.account_id', 'l.uid_snapshot'],
    id: 'l.id',
    server: 'l.server',
    status: 'l.status',
    type: ['a.account_type'],
  },
  users: {
    from: 'accounts a JOIN players p ON p.account_id=a.id',
    columns:
      'a.id,a.account_type,a.created_at,p.uid,p.server,p.region,p.credit,p.completed_count,p.fail_streak,p.cooldown_until,p.quota_reset_at',
    id: 'a.id',
    owner: ['a.id'],
    server: 'p.server',
    search: ['a.id', 'p.uid'],
    type: ['a.account_type'],
  },
  matches: {
    from: 'all_matches m JOIN accounts a ON a.id=m.account_a JOIN accounts b ON b.id=m.account_b',
    columns: `m.id,m.account_a,m.account_b,m.listing_a,m.listing_b,m.partner_a,m.partner_b,m.pairs,m.scanned_by,m.revealed_at_a,
     m.revealed_at_b,m.confirm_a,m.confirm_b,m.status,m.created_at,m.expires_at,m.settled_at,a.account_type account_type_a,b.account_type account_type_b`,
    id: 'm.id',
    owner: ['m.account_a', 'm.account_b'],
    status: 'm.status',
    server: "json_extract(m.partner_a,'$.server')",
    type: ['a.account_type', 'b.account_type'],
    search: [
      'm.id',
      'm.account_a',
      'm.account_b',
      "json_extract(m.partner_a,'$.uid')",
      "json_extract(m.partner_b,'$.uid')",
    ],
  },
  feedback: {
    from: `feedback f JOIN matches m ON m.id=f.match_id JOIN accounts a ON a.id=f.reporter_account_id JOIN accounts b ON b.id=f.target_account_id`,
    columns:
      'f.id,f.reporter_account_id,f.target_account_id,f.match_id,f.kind,f.reason,f.note,f.status,f.created_at',
    owner: ['f.reporter_account_id', 'f.target_account_id'],
    id: 'f.id',
    status: 'f.status',
    server: "json_extract(m.partner_a,'$.server')",
    type: ['a.account_type', 'b.account_type'],
    search: [
      'f.reporter_account_id',
      'f.target_account_id',
      "json_extract(m.partner_a,'$.uid')",
      "json_extract(m.partner_b,'$.uid')",
    ],
  },
};
function present(row, view, now) {
  const item = {};
  for (const [key, v] of Object.entries(row)) {
    const encoded =
      [
        'give',
        'want',
        'reserved_give',
        'reserved_want',
        'partner_a',
        'partner_b',
        'pairs',
        'confirm_a',
        'confirm_b',
      ].includes(key) ||
      (key === 'note' && view === 'waiting');
    item[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = encoded && v != null ? JSON.parse(v) : v;
  }
  if (view === 'waiting')
    item.eligible =
      item.status === 'waiting' &&
      item.want.length > 0 &&
      Object.keys(item.give).length > 0 &&
      item.credit >= 30 &&
      !(item.cooldownUntil > now);
  return item;
}
export async function admin(env, identity, body, ip) {
  const { query: q, password } = adminQuery(body);
  await authorize(env, identity, password, ip);
  const now = Date.now();
  if (q.view === 'overview') return overview(env.DB, q.server || null, now);
  const v = views[q.view],
    filters = [],
    args = [];
  const add = (columns, value, search = false) => {
    if (!value) return;
    filters.push('(' + columns.map((c) => (search ? 'instr(' + c + ',?)>0' : c + '=?')).join(' OR ') + ')');
    args.push(...columns.map(() => value));
  };
  add([v.id], q.id);
  add([v.server], q.server);
  add(v.owner, q.accountId);
  add(v.type, q.accountType);
  add(v.search, q.search, true);
  if (v.status) add([v.status], q.status || (q.view === 'waiting' ? 'waiting' : null));
  const from = ' FROM ' + v.from + (filters.length ? ' WHERE ' + filters.join(' AND ') : '');
  const [[count], rows] = await read(
    env.DB,
    ['SELECT count(*) n' + from, ...args],
    [
      'SELECT ' +
        v.columns +
        from +
        ' ORDER BY ' +
        v.id.split('.')[0] +
        '.created_at DESC,' +
        v.id +
        ' DESC LIMIT ? OFFSET ?',
      ...args,
      q.pageSize,
      (q.page - 1) * q.pageSize,
    ],
  );
  return {
    total: count.n,
    items: rows.map((r) => present(r, q.view, now)),
    page: q.page,
    pageSize: q.pageSize,
    updatedAt: now,
  };
}

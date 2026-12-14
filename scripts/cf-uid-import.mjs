import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { convert } from './cf-migrate.mjs';
import { tables } from './cf-export.mjs';
import { schemaStatements } from './cf-schema.mjs';

const schema = (name) => readFileSync(new URL('../cf/migrations/' + name + '.sql', import.meta.url), 'utf8');
const original = schema('0001_swap'),
  extra = schema('0002_uid_archive');
const json = JSON.stringify;
function ensure(ok, msg) {
  if (!ok) throw new Error(msg);
}
function literal(x) {
  if (x === null) return 'NULL';
  if (Number.isSafeInteger(x)) return String(x);
  ensure(typeof x === 'string', '未知字段类型');
  return "CAST(X'" + Buffer.from(x).toString('hex') + "' AS TEXT)";
}
function inserts(lines, table, rows) {
  if (!rows.length) return;
  const keys = Object.keys(rows[0]);
  const prefix = 'INSERT INTO ' + table + '(' + keys.join(',') + ') VALUES';
  let parts = [],
    size = prefix.length;
  for (const row of rows) {
    const tuple = '(' + keys.map((k) => literal(row[k])).join(',') + ')';
    ensure(tuple.length + prefix.length < 96000, '单行过大 ' + table);
    if (size + tuple.length > 96000 && parts.length) {
      lines.push(prefix + parts.join(',') + ';');
      parts = [];
      size = prefix.length;
    }
    parts.push(tuple);
    size += tuple.length + 1;
  }
  lines.push(prefix + parts.join(',') + ';');
}

export function compact(snapshot) {
  // 先在本地校验原始快照及业务约束，转换时间和 JSON 列。原始 SQL 永远不会发往远端。
  const source = new DatabaseSync(':memory:');
  source.exec(original);
  source.exec(convert(snapshot).sql);
  const all = (table) => source.prepare('SELECT * FROM ' + table).all();
  const players = all('players').filter((p) => p.uid?.trim());
  const ids = new Set(players.map((p) => p.account_id));
  const accounts = all('accounts').filter((a) => ids.has(a.id));
  const both = (r) => ids.has(r.account_a) && ids.has(r.account_b);
  const owned = (r) => ids.has(r.account_id);
  const request_records = all('request_records').filter(owned);
  const feedback = all('feedback').filter(
    (r) => ids.has(r.reporter_account_id) && ids.has(r.target_account_id),
  );
  const admin_accounts = all('admin_accounts').filter(owned);
  const liveIds = new Set(feedback.map((f) => f.match_id));
  for (const row of request_records) {
    const result = JSON.parse(row.response);
    for (const m of [result.match, ...(result.matches || [])]) if (m?.id) liveIds.add(m.id);
  }
  const now = Date.parse(snapshot.exportedAt);
  ensure(Number.isFinite(now), '快照时间无效');
  const archive = [],
    pages = new Map();
  function append(owner, key, row) {
    const n = Buffer.byteLength(json(row)) + 1;
    let page = pages.get(owner);
    if (!page || page.size + n > 44000) {
      page = {
        owner,
        part: page ? page.part + 1 : 0,
        size: 0,
        events: [],
        blocks: [],
        exchanges: [],
        closed: [],
      };
      pages.set(owner, page);
      archive.push(page);
    }
    page[key].push(row);
    page.size += n;
  }
  const matches = [],
    listings = [],
    keepListings = new Set();
  for (const m of all('matches').filter(both)) {
    if (!m.settled_at || m.settled_at >= now - 48 * 3600000 || m.expires_at > now || liveIds.has(m.id)) {
      matches.push(m);
      keepListings.add(m.listing_a);
      keepListings.add(m.listing_b);
    } else {
      append(m.account_a, 'exchanges', m);
      append(m.account_b, 'exchanges', m);
    }
  }
  for (const l of all('listings').filter(owned)) {
    if (l.status === 'waiting' || keepListings.has(l.id)) listings.push(l);
    else append(l.account_id, 'closed', l);
  }
  for (const r of all('credit_events').filter(owned)) append(r.account_id, 'events', r);
  for (const r of all('pair_blocks').filter(both)) {
    append(r.account_a, 'blocks', { partner: r.account_b, until_at: r.until_at });
    append(r.account_b, 'blocks', { partner: r.account_a, until_at: r.until_at });
  }
  const rows = {
    accounts,
    players,
    listings,
    matches,
    feedback,
    request_records,
    admin_accounts,
    archive: archive.map((p) => ({
      owner: p.owner,
      part: p.part,
      events: json(p.events),
      blocks: json(p.blocks),
      exchanges: json(p.exchanges),
      closed: json(p.closed),
    })),
  };
  const counts = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.length]));
  counts.skipped = snapshot.counts.accounts - accounts.length;
  counts.anon = accounts.filter((a) => a.account_type === 'anon').length;
  // 空 UID 账号正常情况下没有交易关系。有异常交叉引用时拒绝静默丢失。
  const lines = [
    'UPDATE pool_versions SET revision=-1 WHERE EXISTS(SELECT 1 FROM accounts) OR EXISTS(SELECT 1 FROM import_log);',
  ];
  for (const [name, items] of Object.entries(rows)) inserts(lines, name, items);
  inserts(lines, 'import_log', [{ digest: snapshot.sha256, counts: json(counts) }]);
  const sql = lines.join('\n') + '\n';
  const db = new DatabaseSync(':memory:');
  db.exec(original + extra);
  db.exec(sql);
  const checks = [];
  for (const [table, order] of Object.entries(tables)) {
    const view = ['matches', 'listings', 'credit_events'].includes(table) ? 'all_' + table : table;
    const query =
      table === 'pair_blocks'
        ? `SELECT min(owner,j.value->>'$.partner') account_a,max(owner,j.value->>'$.partner') account_b,j.value->>'$.until_at' until_at
         FROM archive,json_each(blocks) j WHERE owner < (j.value->>'$.partner')`
        : 'SELECT * FROM ' + view;
    const filtered = ['accounts', 'players', 'request_records', 'admin_accounts'].includes(table);
    const expected = source
      .prepare('SELECT * FROM ' + table + ' ORDER BY ' + order)
      .all()
      .filter((r) => !filtered || ids.has(table === 'accounts' ? r.id : r.account_id));
    const actual = db.prepare(query + ' ORDER BY ' + order).all();
    ensure(json(expected) === json(actual), '逐行校验失败 ' + table);
    const count =
      table === 'pair_blocks'
        ? 'SELECT coalesce(sum(json_array_length(blocks)),0)/2 FROM archive'
        : 'SELECT count(*) FROM ' + view;
    checks.push(`('${table}',${expected.length},(${count}))`);
  }
  checks.push(`('empty_uid',0,(SELECT count(*) FROM players WHERE trim(coalesce(uid,''))=''))`);
  checks.push(`('archive',${counts.archive},(SELECT count(*) FROM archive))`);
  const verify = `WITH counts(name,expected,actual) AS (VALUES ${checks.join(',')}) SELECT * FROM counts;
SELECT digest FROM import_log;
PRAGMA foreign_key_check;
`;
  ensure(!db.prepare('PRAGMA foreign_key_check').get(), '导入外键校验失败');
  db.close();
  source.close();
  return { sql, verify, counts };
}
async function rehearse(sql) {
  const { getPlatformProxy } = await import('wrangler');
  const proxy = await getPlatformProxy({ configPath: 'wrangler.jsonc', persist: false });
  try {
    const db = proxy.env.DB;
    const statements = ['0001_swap', '0002_uid_archive', '0003_pool_index', '0004_requests'].flatMap(
      schemaStatements,
    );
    await db.batch(statements.map((s) => db.prepare(s)));
    const lines = sql.trim().split('\n');
    let written = 0,
      read = 0;
    for (let i = 0; i < lines.length; i += 6) {
      for (const { meta } of await db.batch(lines.slice(i, i + 6).map((s) => db.prepare(s)))) {
        written += meta.rows_written;
        read += meta.rows_read;
      }
    }
    console.log({ written, read });
    const { maintenance } = await import('../cf/settlement.js');
    const { state } = await import('../cf/swap.js');
    const actor = await db
      .prepare('SELECT owner id FROM archive WHERE json_array_length(exchanges)>0 LIMIT 1')
      .first();
    if (actor) {
      const result = await state(db, actor, {});
      ensure(result.history.length > 0, '归档历史不可用');
    }
    console.log('本地定时维护', await maintenance(db));
  } finally {
    await proxy.dispose();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const dir = resolve(process.argv[2] || '');
  ensure(dirname(dir) === resolve('.secrets'), '请指定 .secrets/<批次> 目录');
  ensure([undefined, '--test', '--verify-remote'].includes(process.argv[3]), '未知参数');
  const data = JSON.parse(readFileSync(resolve(dir, 'snapshot.json'), 'utf8'));
  const { sql, verify, counts } = compact(data);
  console.log(counts, { bytes: Buffer.byteLength(sql) });
  if (process.argv[3] === '--verify-remote') {
    const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cli,
          'd1',
          'execute',
          'DB',
          '--config',
          'wrangler.production.local.jsonc',
          '--remote',
          '--command',
          verify,
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true },
      ),
    );
    const [checks, log, foreign] = result.map((v) => v.results);
    ensure(
      checks.length === Object.keys(tables).length + 2 && checks.every((r) => r.expected === r.actual),
      '目标行数不一致',
    );
    ensure(log.length === 1 && log[0].digest === data.sha256 && foreign.length === 0, '快照摘要或外键不符');
    console.log('远端校验通过');
  } else {
    for (const [file, body] of [
      ['uid.sql', sql],
      ['uid-verify.sql', verify],
    ])
      writeFileSync(resolve(dir, file), body, { mode: 0o600, flag: 'wx' });
    if (process.argv[3] === '--test') await rehearse(sql);
  }
}

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { tables } from './cf-export.mjs';
import { rebuild } from '../cf/settlement.js';
import { SERVERS } from '../src/lib/uid.js';
import resources from '../backend/runtime-resources.json' with { type: 'json' };

const schema = readFileSync(new URL('../cf/migrations/0001_swap.sql', import.meta.url), 'utf8');
const json = JSON.stringify;
const ensure = (ok, message) => {
  if (!ok) throw new Error(message);
};
function literal(key, v) {
  if (v === null) return 'NULL';
  if (/_(at|until)(_[ab])?$/.test(key)) {
    const value = Date.parse(v);
    ensure(
      typeof v === 'string' && Number.isSafeInteger(value) && /(?:Z|[+-]\d\d:\d\d)$/.test(v),
      '时间字段格式错误 ' + key,
    );
    return String(value);
  }
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') {
    ensure(Number.isSafeInteger(v), '非法数值');
    return String(v);
  }
  const str = typeof v === 'string' ? v : json(v);
  // 用十六进制传递 UTF-8，避免换行、引号、分号影响 Wrangler 按语句导入。
  return "CAST(X'" + Buffer.from(str).toString('hex') + "' AS TEXT)";
}
function validate(db) {
  const all = (text) => db.prepare(text).all();
  ensure(!all('PRAGMA foreign_key_check').length, '存在无效外键');
  ensure(
    !all('SELECT 1 FROM accounts LEFT JOIN players ON account_id=id WHERE account_id IS NULL').length,
    '存在缺失玩家资料的账号',
  );
  ensure(
    !all("SELECT 1 FROM accounts WHERE account_type='bili' AND length(coalesce(credential_hash,''))<>64").length,
    'B站账号凭据缺失',
  );
  ensure(
    !all("SELECT 1 FROM admin_accounts JOIN accounts ON id=account_id WHERE account_type<>'bili'").length,
    '管理员身份异常',
  );
  const listings = new Map(all('SELECT * FROM listings').map((l) => [l.id, l]));
  const locks = new Map();
  const players = new Map(all('SELECT * FROM players').map((p) => [p.account_id, p]));
  const events = new Map();
  for (const e of all('SELECT * FROM credit_events ORDER BY account_id,created_at,event_id')) {
    if (!events.has(e.account_id)) events.set(e.account_id, []);
    events.get(e.account_id).push(e);
  }
  for (const p of players.values()) {
    if (p.uid) ensure(SERVERS[p.server]?.region === p.region, '区服不一致');
    const recalc = { ...p };
    rebuild(recalc, events.get(p.account_id) || []);
    for (const key of [
      'credit',
      'completed_count',
      'fail_streak',
      'last_bad_at',
      'recovered_at',
      'cooldown_until',
    ]) {
      ensure(p[key] === recalc[key], '信用流水与玩家状态不一致 ' + key);
    }
  }
  for (const m of all('SELECT * FROM matches WHERE settled_at IS NULL')) {
    for (const side of ['a', 'b']) {
      const other = side === 'a' ? 'b' : 'a';
      const l = listings.get(m['listing_' + side]);
      const p = players.get(m['account_' + side]);
      const snapshot = JSON.parse(m['partner_' + side]);
      ensure(
        l.account_id === p.account_id &&
          l.server === p.server &&
          m.region === p.region &&
          l.region === m.region &&
          snapshot.uid === l.uid_snapshot &&
          snapshot.server === p.server,
        '活动匹配归属异常',
      );
      if (!locks.has(l.id)) locks.set(l.id, { give: {}, want: [] });
      const lock = locks.get(l.id);
      for (const pair of JSON.parse(m.pairs)) {
        const card = pair[side + 'Gives'];
        lock.give[card] = (lock.give[card] || 0) + 1;
        lock.want.push(pair[other + 'Gives']);
      }
    }
  }
  for (const l of listings.values()) {
    const lock = locks.get(l.id) || { give: {}, want: [] };
    ensure(
      json(lock.give) === json(JSON.parse(l.reserved_give)) &&
        json(lock.want.sort()) === json(JSON.parse(l.reserved_want).sort()),
      '预留卡牌与未结算匹配不一致',
    );
  }
}
export function convert(snapshot) {
  const { data, counts, sha256 } = snapshot;
  ensure(snapshot.version === 1 && snapshot.envId === resources.envId, '快照版本或源环境不符');
  ensure(sha256 === createHash('sha256').update(json(data)).digest('hex'), '快照校验失败');
  const names = Object.keys(tables);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schema);
    // 只对全新的、已建表的 D1 开放。导入中断时换新的空库，绝不覆盖正在服务的账号。
    const occupied = [...names, 'import_log'].map((t) => 'EXISTS(SELECT 1 FROM ' + t + ')').join(' OR ');
    const commands = [`UPDATE pool_versions SET revision=-1 WHERE ${occupied};`];
    const checks = [];
    for (const table of names) {
      const rows = data[table];
      ensure(Array.isArray(rows) && rows.length === counts[table], '缺表或行数错误 ' + table);
      const columns = db
        .prepare('PRAGMA table_info(' + table + ')')
        .all()
        .map((c) => c.name);
      for (const row of rows) {
        ensure(
          Object.keys(row).length === columns.length && columns.every((c) => Object.hasOwn(row, c)),
          '源库字段不匹配 ' + table,
        );
        const values = columns.map((c) => literal(c, row[c]));
        const statement = `INSERT INTO ${table}(${columns}) VALUES(${values});`;
        ensure(Buffer.byteLength(statement) < 100000, '单行超过 D1 语句上限 ' + table);
        commands.push(statement);
      }
      checks.push(`('${table}',${rows.length},(SELECT count(*) FROM ${table}))`);
    }
    commands.push(`INSERT INTO import_log VALUES('${sha256}',${literal('counts', counts)});`);
    const sql = commands.join('\n') + '\n';
    const verify =
      'WITH counts(name,expected,actual) AS (VALUES ' +
      checks.join(',') +
      ') SELECT * FROM counts;\nSELECT digest FROM import_log;\nPRAGMA foreign_key_check;\n';
    db.exec(sql);
    validate(db);
    return { sql, verify };
  } finally {
    db.close();
  }
}
export function verifyResult(result, snapshot) {
  ensure(result.length === 3 && result.every((r) => r.success), 'D1 校验查询未全部完成');
  const [counts, log, foreign] = result.map((r) => r.results);
  ensure(log.length === 1 && log[0].digest === snapshot.sha256, '导入批次与源快照不一致');
  ensure(foreign.length === 0, '目标库外键异常');
  for (const table of Object.keys(tables)) {
    ensure(counts.find((c) => c.name === table)?.actual === snapshot.counts[table], '目标库行数不一致 ' + table);
  }
}
function main() {
  const path = resolve(process.argv[2] || '');
  ensure(
    basename(path) === 'snapshot.json' && dirname(dirname(path)) === resolve('.secrets'),
    '请指定 .secrets/<批次>/snapshot.json',
  );
  const snapshot = JSON.parse(readFileSync(path, 'utf8'));
  const { sql, verify } = convert(snapshot);
  const mode = process.argv[3];
  if (mode) {
    ensure(['--verify-local', '--verify-remote'].includes(mode), '未知校验参数');
    const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
    const target =
      mode === '--verify-remote' ? ['--remote'] : ['--local', '--persist-to', resolve(dirname(path), 'rehearsal')];
    const result = execFileSync(
      process.execPath,
      [
        cli,
        'd1',
        'execute',
        'DB',
        '--config',
        'wrangler.production.local.jsonc',
        ...target,
        '--json',
        '--command',
        verify,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    verifyResult(JSON.parse(result), snapshot);
    console.log('已核对 D1 表行数、快照摘要和外键', snapshot.counts);
    return;
  }
  for (const [name, text] of [
    ['import.sql', sql],
    ['verify.sql', verify],
  ]) {
    writeFileSync(resolve(dirname(path), name), text, { flag: 'wx', mode: 0o600 });
  }
  console.log('已通过本地导入演练', snapshot.counts, snapshot.sha256);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error('转换终止', error.message);
    process.exitCode = 1;
  }
}

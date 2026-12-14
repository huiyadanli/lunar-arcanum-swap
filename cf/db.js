import { ApiError } from '../backend/errors.js';

export const DAY = 86400000;
export const json = JSON.stringify;
export const uid = () => crypto.randomUUID();
export const fail = (code, status = 409, extra) => {
  throw new ApiError(code, status, extra);
};
export const sql = (db, query, ...args) => db.prepare(query).bind(...args);
export async function read(db, ...queries) {
  return (await db.batch(queries.map((q) => sql(db, ...q)))).map((r) => r.results);
}

const jsonFields = new Set([
  'give',
  'want',
  'reserved_give',
  'reserved_want',
  'note',
  'partner_a',
  'partner_b',
  'pairs',
  'confirm_a',
  'confirm_b',
  'response',
]);
export function decode(row) {
  if (row)
    for (const key of Object.keys(row)) {
      if (jsonFields.has(key) && typeof row[key] === 'string') row[key] = JSON.parse(row[key]);
    }
  return row;
}

// 所有参与读改写的区服都从第一次读取的快照取版本。提交前不做任何业务写入。
// 即使某个 UPDATE 命中 0 行也不拿它当锁，版本不符必定违反 CHECK 并回滚。
export async function transact(db, work) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const versions = (await db.prepare('SELECT region,revision FROM pool_versions').all()).results;
    const guards = new Map();
    const writes = [];
    const tx = {
      db,
      now: Date.now(),
      get dirty() {
        return writes.length > 0;
      },
      guard(region) {
        const key = region ?? 'unbound';
        const snapshot = versions.find((v) => v.region === key);
        if (!snapshot) fail('UNKNOWN_REGION', 500);
        guards.set(key, snapshot.revision);
      },
      add(query, ...values) {
        writes.push(sql(db, query, ...values));
      },
      // 表名和列名只取自服务端构造的对象或数据库固定列，不接受请求中的标识符。
      save(table, row, keys) {
        const columns = Object.keys(row);
        const updates = columns.filter((k) => !keys.includes(k)).map((k) => k + '=excluded.' + k);
        this.add(
          `INSERT INTO ${table} (${columns}) VALUES (${columns.map(() => '?')})
          ON CONFLICT(${keys}) DO UPDATE SET ${updates}`,
          ...columns.map((k) => (typeof row[k] === 'object' && row[k] !== null ? json(row[k]) : row[k])),
        );
      },
    };
    try {
      const result = await work(tx);
      if (!writes.length) return result;
      if (!guards.size) throw new Error('MISSING_TRANSACTION_GUARD');
      const checks = [...guards].map(([region, rev]) =>
        sql(
          db,
          'UPDATE pool_versions SET revision=CASE WHEN revision=? THEN revision+1 ELSE -1 END WHERE region=?',
          rev,
          region,
        ),
      );
      await db.batch([...checks, ...writes]);
      return result;
    } catch (error) {
      const message = String(error.message) + ' ' + String(error.cause);
      // 同一访客在不同设备首发时，重读已经落库的账号和幂等键。
      if (/UNIQUE constraint failed: accounts\.(id|credential_hash)/.test(message)) continue;
      if (/UNIQUE constraint failed: accounts.toy_open_id_hmac/.test(message)) fail('BILI_ALREADY_LINKED');
      if (!/stale_snapshot/.test(message)) {
        // 定时任务和人工确认可能在两次读之间完成同一笔交换。只在确实读到了过期版本时重试。
        if (error.code !== 'RESERVATION_INCONSISTENT') throw error;
        const latest = (await db.prepare('SELECT region,revision FROM pool_versions').all()).results;
        if (!latest.some((v) => guards.has(v.region) && guards.get(v.region) !== v.revision)) throw error;
      }
    }
  }
  fail('STATE_CHANGED');
}

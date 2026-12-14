// 离线测量。仅使用临时 D1，不读生产配置，不向外部发送业务数据。
// node scripts/cf-cost-sample.mjs .secrets/<批次>/uid.sql
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { getPlatformProxy } from 'wrangler';
import { schemaStatements } from './cf-schema.mjs';
import { maintenance } from '../cf/settlement.js';
import { scan } from '../cf/matching.js';
import { state, dispatch, guestState } from '../cf/swap.js';
import { decode } from '../cf/db.js';
import { session, authenticate } from '../cf/auth.js';

const lines = readFileSync(resolve(process.argv[2]), 'utf8').trim().split('\n');
const platform = await getPlatformProxy({ configPath: 'wrangler.jsonc', persist: false });
const db = platform.env.DB;
const empty = () => ({ trips: 0, statements: 0, reads: 0, writes: 0 });
let total = empty();
function count(result) {
  total.statements++;
  total.reads += result.meta.rows_read;
  total.writes += result.meta.rows_written;
  return result;
}
function print(label) {
  console.log(label, JSON.stringify(total));
  total = empty();
}
// 实验二只用现有索引，候选只查一次。Worker 用相交的牌位计算原有排序，命中后再取详情。
function measured() {
  const wrap = (p) => ({
    raw: p,
    bind(...args) {
      return wrap(p.bind(...args));
    },
    async all() {
      total.trips++;
      return count(await p.all());
    },
    async first(column) {
      const row = (await this.all()).results[0];
      return column ? row?.[column] : row;
    },
  });
  return {
    prepare(text) {
      return wrap(db.prepare(text));
    },
    async batch(stmts) {
      total.trips++;
      return (await db.batch(stmts.map((s) => s.raw))).map(count);
    },
  };
}
try {
  for (const name of ['0001_swap', '0002_uid_archive'])
    await db.batch(schemaStatements(name).map((s) => db.prepare(s)));
  for (let i = 0; i < lines.length; i += 6) await db.batch(lines.slice(i, i + 6).map((s) => db.prepare(s)));
  await db.batch(schemaStatements('0003_pool_index').map((s) => db.prepare(s)));
  const migration = await db.batch(schemaStatements('0004_requests').map((s) => db.prepare(s)));
  console.log(
    '重试表迁移写入行',
    migration.reduce((n, r) => n + r.meta.rows_written, 0),
  );
  const meter = measured();
  await maintenance(meter);
  print('首次维护');
  await maintenance(meter, { scheduledTime: 60000 });
  print('空闲时每分钟检查');
  const env = { DB: meter, SWAP_HMAC_SECRET: randomBytes(32).toString('hex'), SWAP_LEGACY_STORAGE: 'true' };
  const visitor = await session(env, { provider: 'anon' });
  print('新访客签发会话');
  const who = authenticate(
    env,
    new Request('https://local.test', { headers: { Authorization: 'Bearer ' + visitor.accessToken } }),
  );
  guestState(who);
  print('新访客初次状态');
  const write = (action, data) => dispatch(meter, who, action, data, crypto.randomUUID(), 'test');
  const profile = { uid: '112345678', server: 'celestia', region: 'cn' };
  print('首次填写 UID（本地）');
  const samples = (
    await db
      .prepare(
        `SELECT l.* FROM pool_index i JOIN listings l ON i.id=l.id
    WHERE i.region='cn' ORDER BY i.id LIMIT 60`,
      )
      .all()
  ).results.map(decode);
  assert.ok(samples.length);
  const actor = { id: samples[0].account_id, type: 'bili' };
  await state(meter, actor, { light: true });
  print('等待时轻量状态');
  await state(meter, actor, {});
  print('等待时完整状态');
  const active = await db
    .prepare("SELECT account_a id FROM matches WHERE status IN ('matched','confirming') LIMIT 1")
    .first();
  if (active) {
    await state(meter, active, { light: true });
    print('有匹配时轻量状态');
  }
  // 仅作静态读实验。使用原 SQL 与 Worker 排名在同一快照上对照。
  // 未模拟新索引的持续维护、CPU 上限及并发写入，不能直接作为生产实现。
  async function compare(group, records, isNew) {
    const counts = [[], []],
      same = [],
      rounds = [];
    const now = Date.now();
    console.log(group);
    for (const a of records) {
      const outcomes = [];
      for (const i of [0, 1]) {
        const simulated = { db: meter, now, save() {} };
        const matches = await scan(simulated, structuredClone(a), { credit: 100 }, isNew, i === 0);
        outcomes.push(matches.map((m) => [m.listing_b, m.pairs]));
        counts[i].push(total.reads);
        if (!i) rounds.push(total.trips - 1);
        total = empty();
      }
      same.push(outcomes.every((x) => JSON.stringify(x) === JSON.stringify(outcomes[0])));
    }
    console.log(
      '样本/匹配一致/多轮扫描',
      same.length,
      same.filter(Boolean).length,
      rounds.filter((n) => n > 1).length,
    );
    for (const values of counts) {
      values.sort((a, b) => a - b);
      console.log(
        '读行均值/中位数/P95/最大值',
        Math.round(values.reduce((n, v) => n + v, 0) / values.length),
        values[Math.floor(values.length * 0.5)],
        values[Math.ceil(values.length * 0.95) - 1],
        values.at(-1),
      );
    }
    assert.ok(same.every(Boolean), '实验结果与原匹配算法不一致');
  }
  await compare('等待队列', samples, false);
  if (process.argv.includes('--recent')) {
    // 根据响应补回本次成功预留的牌。时间点、池内候选和信用并非发布当时，仅做同池 A/B 对照。
    const source = JSON.parse(readFileSync(resolve(dirname(process.argv[2]), 'snapshot.json'), 'utf8'));
    assert.equal(await db.prepare('SELECT digest FROM import_log').first('digest'), source.sha256);
    const recent = [];
    for (const { account_id, response } of source.data.request_records) {
      if (!response.matches || response.listing?.region !== 'cn') continue;
      const { id, give, want, region, server, note } = structuredClone(response.listing);
      for (const m of response.matches)
        for (const pair of m.pairs) {
          give[pair.give] = (give[pair.give] || 0) + 1;
          want.push(pair.get);
        }
      recent.push({
        id,
        account_id,
        give,
        want,
        region,
        server,
        note,
        uid_snapshot: '112345678',
        reserved_give: {},
        reserved_want: [],
        version: 1,
      });
    }
    if (recent.length) await compare('近期发布和重匹配', recent, true);
  }
  const post = { give: samples[0].give, want: samples[0].want, mode: 'quick', note: null };
  const result = await write('publish', { ...post, profile });
  print('首次注册并发布（匹配 ' + result.matches.length + ' 人）');
  await state(meter, who, { light: true, withCount: true });
  print('发布响应附带状态');
  await session(env, { provider: 'anon', credential: visitor.credential });
  print('回访会话');
  if (result.matches.length) {
    const matchId = result.matches[0].id;
    await write('reveal', { matchId });
    print('查看 UID');
    await write('reveal', { matchId });
    print('重复查看 UID');
    await write('confirm', { matchId, result: 'completed' });
    print('单方确认');
    await state(meter, who, {});
    print('确认后刷新');
  }
} finally {
  await platform.dispose();
}

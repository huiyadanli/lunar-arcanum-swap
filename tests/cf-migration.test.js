import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { snapshot, cliRows } from '../scripts/cf-export.mjs';
import { convert, verifyResult } from '../scripts/cf-migrate.mjs';
import { compact } from '../scripts/cf-uid-import.mjs';
import { hash } from '../cf/auth.js';
import resources from '../backend/runtime-resources.json' with { type: 'json' };
import { fixture } from './helpers/cf.js';

test('PG 全部迁移 → 分页只读导出 → 本地校验 → D1 空库 → 旧账号继续交换', async (t) => {
  const { env, db, execute, client, online } = await fixture(t);
  env.SWAP_LEGACY_STORAGE = 'true';
  await assert.rejects(client(null), { code: 'IMPORT_REQUIRED' });
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  const folder = new URL('../cloudbase/migrations/', import.meta.url);
  for (const name of readdirSync(folder)
    .filter((n) => n.endsWith('.sql'))
    .sort())
    await pg.exec(readFileSync(new URL(name, folder), 'utf8'));
  const cred = randomBytes(32).toString('base64url');
  const bili = 'b_' + 'a'.repeat(24);
  await pg.query('SELECT swap_bili_session(null,$1,$2)', [bili, hash(env, 'credential:' + cred)]);
  await pg.query('INSERT INTO swap_private.admin_accounts VALUES ($1)', [bili]);
  const call = async (name, action, data, key = crypto.randomUUID()) => {
    const result = await pg.query('SELECT swap_dispatch($1,$2,$3::jsonb,$4,$5,$6) AS result', [
      name,
      action,
      JSON.stringify(data),
      name === 'toy' ? bili : null,
      key,
      hash(env, JSON.stringify({ action, data })),
    ]);
    return result.rows[0].result;
  };
  for (const who of ['toy', 'guest', 'guest2'])
    await call(who, 'profile', { uid: '812345670', region: 'asia', server: 'asia' });
  const post = { give: { 1: 1 }, want: [2], note: { text: "等你';--" }, mode: 'quick' };
  await call('toy', 'publish', post, 'old-publish');
  const first = (await call('guest', 'publish', { give: { 2: 1 }, want: [1], note: null, mode: 'quick' }))
    .matches[0];
  await call('guest', 'confirm', { matchId: first.id, result: 'failed', reason: 'self' });
  await call('toy', 'feedback', {
    matchId: first.id,
    kind: 'report',
    reason: 'other',
    note: "单引号'；中文",
  });
  const pending = (await call('guest2', 'publish', { give: { 2: 1 }, want: [1], note: null, mode: 'quick' }))
    .matches[0];
  await call('guest2', 'confirm', { matchId: pending.id, result: 'completed' });
  const query = async (text) => {
    assert.match(text, /^SELECT /);
    const result = await pg.query(text);
    const rows = result.rows.map((row) => JSON.stringify(Object.values(row)));
    return cliRows('CloudBase CLI 3.9.2\n' + JSON.stringify({ data: { Columns: ['payload'], Rows: rows } }));
  };
  const source = await snapshot(query, resources.envId, 1);
  assert.equal(source.counts.accounts, 3);
  assert.equal(source.counts.credit_events, 2);
  assert.equal(source.counts.pair_blocks, 1);
  await t.test('仅迁移有 UID 的账号，过期历史仍可读且不影响后续信用结算', async (t) => {
    await call('blank', 'state', {});
    const preview = await snapshot(query, resources.envId, 1);
    preview.exportedAt = new Date(Date.now() + 5 * 86400000).toISOString();
    for (const key of ['feedback', 'request_records']) {
      preview.data[key] = [];
      preview.counts[key] = 0;
    }
    preview.sha256 = createHash('sha256').update(JSON.stringify(preview.data)).digest('hex');
    const data = compact(preview);
    assert.equal(data.counts.skipped, 1);
    assert.equal(data.counts.accounts, 3);
    assert.equal(data.counts.matches, 1);
    const other = await fixture(t);
    other.env.SWAP_HMAC_SECRET = env.SWAP_HMAC_SECRET;
    await other.execute(data.sql);
    const [summary] = await other.execute(data.verify);
    assert.ok(summary.results.every((row) => row.expected === row.actual));
    const restored = await other.client(null, 'bili', cred);
    assert.equal((await restored.state()).history[0].id, first.id);
    assert.equal((await restored.confirm(pending.id)).outcome, 'completed');
    assert.equal((await restored.state()).me.completedCount, 1);
    await assert.rejects(other.execute(data.sql), /stale_snapshot/);
  });
  const invalid = structuredClone(source);
  invalid.data.matches.pop();
  assert.throws(() => convert(invalid), /校验失败/);
  invalid.data.matches = source.data.matches;
  invalid.data.listings.find((l) => l.reserved_want.length).reserved_want = [];
  invalid.sha256 = createHash('sha256').update(JSON.stringify(invalid.data)).digest('hex');
  assert.throws(() => convert(invalid), /预留卡牌/);
  const { sql, verify } = convert(source);
  await execute(sql);
  const [counts, log, foreign] = await execute(verify);
  verifyResult([counts, log, foreign], source);
  assert.throws(() => verifyResult([counts, log, foreign], { ...source, sha256: 'different' }), /批次/);
  assert.equal(log.results[0].digest, source.sha256);
  assert.ok(counts.results.every((row) => row.expected === row.actual));
  assert.equal(foreign.results.length, 0);
  await assert.rejects(execute(sql), /stale_snapshot/);
  const toy = await client(null, 'bili', cred);
  assert.equal((await toy.state()).me.accountId, bili);
  assert.equal((await toy.admin({ view: 'matches', accountType: 'anon' })).total, 2);
  assert.equal((await toy.admin({ view: 'feedback' })).items[0].note, "单引号'；中文");
  assert.equal((await toy.admin({ view: 'waiting', status: 'closed' })).items.length, 2);
  assert.equal((await toy.admin({ view: 'users', search: '812345670' })).total, 3);
  assert.equal((await toy.publish(post.give, post.want, post.note, 'old-publish')).matches.length, 0);
  env.LEGACY_ENV_ID = resources.envId;
  env.LEGACY_PUBLISHABLE_KEY = 'mock-public';
  let checked = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(new URL(url).hostname, resources.envId + '.api.tcloudbasegateway.com');
    assert.equal(opts.headers.Authorization, 'Bearer old-anon');
    checked++;
    return Response.json({ client_id: resources.envId, sub: 'guest2', scope: 'anonymous' });
  });
  const fresh = online(new Map(), { createAuth: async () => assert.fail('新用户不访问旧平台') });
  await fresh.createSession('anon');
  assert.equal((await fresh.getState()).me.uid, null);
  const local = new Map([['deviceId', 'old-browser']]);
  const api = online(local, {
    createAuth: async () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: 'old-anon' } } }) },
    }),
  });
  await api.createSession('anon');
  assert.equal(checked, 1);
  assert.equal((await api.getState()).me.accountId, 'anon:guest2');
  assert.equal((await toy.confirm(pending.id)).outcome, 'completed');
  env.LEGACY_ENV_ID = '';
  const next = online(local);
  await next.createSession('anon');
  assert.equal((await next.getState()).me.completedCount, 1);
  assert.equal(await db.prepare('SELECT count(*) n FROM accounts').first('n'), 3);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/cf.js';
import { maintenance } from '../cf/settlement.js';
import { DAY, sql } from '../cf/db.js';
import { randomBytes } from 'node:crypto';

const code = (code) => (error) => error.code === code;
test('D1 并发争用最后一张牌，同键发布重试，双方并发确认只结算一次', async (t) => {
  const { client, db } = await fixture(t);
  const [a, b, c] = await Promise.all(['812345670', '812345671', '812345672'].map((id) => client(id)));
  const publish = () => a.publish({ 1: 1 }, [17], null, 'same-publish');
  const [one, two] = await Promise.all([publish(), publish()]);
  assert.equal(one.listing.id, two.listing.id);
  await assert.rejects(a.publish({ 1: 2 }, [17], null, 'same-publish'), code('IDEMPOTENCY_CONFLICT'));
  const responses = await Promise.all([b.publish({ 17: 1 }, [1]), c.publish({ 17: 1 }, [1])]);
  assert.equal(responses.flatMap((r) => r.matches).length, 1);
  const [winner, loser] = responses[0].matches.length ? [b, c] : [c, b];
  const { id, partner } = (await a.state()).matches[0];
  assert.equal(partner.uid, undefined);
  await assert.rejects(loser.reveal(id), code('NOT_FOUND'));
  await a.reveal(id, 'reveal-key');
  assert.ok((await a.state()).matches[0].partner.uid);
  await Promise.all([winner.confirm(id), a.confirm(id)]);
  await assert.rejects(a.reveal(id, 'reveal-key'), code('MATCH_CLOSED'));
  const final = await a.state();
  assert.equal(final.history[0].partner.uid, undefined);
  assert.equal(final.me.completedCount, 1);
  assert.equal(final.quota.left, 1);
  assert.equal((await db.prepare('SELECT count(*) n FROM credit_events').first()).n, 2);
  assert.equal((await loser.state()).listing.give[17], 1);
});
test('区服、重复 UID、30 字留言、版本编辑及冷却，撤回恢复额度', async (t) => {
  const { client } = await fixture(t);
  const a = await client('112345671'),
    b = await client('512345671'),
    c = await client('112345671', 'bili');
  await assert.rejects(a.publish({ 2: 1 }, [6], { text: '你好' }), code('NOTE_TEXT_FORBIDDEN'));
  await a.publish({ 2: 1 }, [6]);
  await assert.rejects(a('/listings/current/rematch', 'POST'), code('DAILY_LIMIT'));
  assert.equal((await b.publish({ 6: 1 }, [2])).matches.length, 0);
  await assert.rejects(
    b('/listings/current', 'PATCH', { version: 9, give: { 5: 1 }, want: [2] }),
    code('VERSION_CONFLICT'),
  );
  await b('/listings/current', 'PATCH', { version: 1, give: { 5: 1 }, want: [2] });
  await b('/listings/current', 'DELETE');
  assert.equal((await b.state()).quota.left, 1);
  await assert.rejects(c.publish({ 6: 1 }, [2], { text: '好'.repeat(31) }), code('NOTE_REJECTED'));
  const { matches } = await c.publish({ 6: 1 }, [2], { text: '好'.repeat(30) });
  assert.equal(matches.length, 1);
  assert.equal((await a.state()).matches[0].partner.note.text.length, 30);
  await assert.rejects(c('/me', 'PUT', { uid: '812345671' }), code('ACTIVE_EXCHANGE'));
  const light = await c('/state?light=1');
  assert.equal(light.history, null);
  assert.equal(light.stats, null);
});
test('同服新需求优先、单次最多三对，申诉冲正不重复退牌', async (t) => {
  const { client, db } = await fixture(t);
  const old = await client('812345670'),
    recent = await client('812345671'),
    a = await client('812345672');
  const older = await old.publish({ 1: 1, 2: 1, 3: 1 }, [17, 18, 19]);
  await sql(db, 'UPDATE listings SET created_at=? WHERE id=?', Date.now() - DAY * 3, older.listing.id).run();
  const fresh = await recent.publish({ 1: 1 }, [17]);
  const result = await a.publish({ 17: 1, 18: 1, 19: 1 }, [1, 2, 3]);
  assert.equal(result.matches[0].pairs.length, 1);
  assert.equal(result.matches.flatMap((m) => m.pairs).length, 3);
  const id = result.matches[0].id;
  assert.equal((await recent.state()).matches[0].id, id);
  await a.confirm(id, { result: 'failed', reason: 'no_card' });
  const credit = () =>
    sql(
      db,
      'SELECT credit FROM players WHERE account_id=(SELECT account_id FROM listings WHERE id=?)',
      fresh.listing.id,
    ).first('credit');
  assert.equal(await credit(), 90);
  await recent('/matches/' + id + '/feedback', 'POST', { kind: 'appeal' });
  assert.equal(await credit(), 100);
  const state = await recent.state();
  assert.deepEqual(state.listing.give, { 1: 1 });
  assert.equal(state.history[0].status, 'disputed');
});
test('单边确认关闭需求，定时结算与超时惩罚可重入，信用恢复只执行一次', async (t) => {
  const { client, db } = await fixture(t);
  const a = await client('812345670'),
    b = await client('812345671');
  await a.publish({ 1: 1, 2: 1 }, [17, 18]);
  const id = (await b.publish({ 17: 1, 18: 1 }, [1, 2])).matches[0].id;
  const confirmation = { result: 'completed', completedPairs: [0] };
  const { match } = await a.confirm(id, confirmation);
  assert.equal(match.expiresAt, match.myConfirm.at + 600000);
  assert.equal((await a.confirm(id, confirmation)).match.expiresAt, match.expiresAt);
  assert.equal((await b.state()).listing, null);
  await sql(db, 'UPDATE matches SET expires_at=0 WHERE id=?', id).run();
  await assert.rejects(b.confirm(id), code('MATCH_CLOSED'));
  await Promise.all([maintenance(db), maintenance(db)]);
  assert.equal((await a.state()).quota.left, 1);
  assert.deepEqual(
    (await db.prepare('SELECT credit FROM players ORDER BY credit').all()).results.map((p) => p.credit),
    [102, 106],
  );
  await a.publish({ 1: 1 }, [17]);
  const second = (await b.publish({ 17: 1 }, [1])).matches[0].id;
  await sql(db, 'UPDATE matches SET expires_at=0 WHERE id=?', second).run();
  await maintenance(db);
  assert.equal((await a.state()).history[0].status, 'expired');
  await db.prepare('UPDATE players SET last_bad_at=0,recovered_at=0').run();
  await maintenance(db);
  assert.equal((await maintenance(db)).processed, 0);
  assert.equal(await db.prepare('SELECT min(credit) n FROM players').first('n'), 100);
});
test('同批到期的多笔被动匹配共用一份需求，预留、信用和处罚均累加', async (t) => {
  const { client, db } = await fixture(t);
  const a = await client('812345670');
  const actor = (await a.state()).me.accountId;
  await a.publish({ 17: 4 }, [1, 2, 3, 4]);
  for (const card of [1, 2, 3, 4]) {
    const b = await client('81234567' + card);
    assert.equal((await b.publish({ [card]: 1 }, [17])).matches.length, 1);
  }
  await db.prepare('UPDATE matches SET expires_at=0').run();
  assert.equal((await maintenance(db)).processed, 4);
  const result = await a.state();
  assert.equal(result.history.length, 4);
  assert.deepEqual(result.listing.give, { 17: 4 });
  assert.deepEqual(result.listing.reservedGive, {});
  assert.deepEqual(result.listing.reservedWant, []);
  assert.ok(result.me.cooldownUntil > Date.now());
  assert.deepEqual(
    await sql(db, 'SELECT credit,fail_streak FROM players WHERE account_id=?', actor).first(),
    {
      credit: 80,
      fail_streak: 4,
    },
  );
  assert.equal((await maintenance(db)).processed, 0);
});
test('前端匿名凭据、Toy 凭据恢复、令牌过期续期、管理员授权和跨域', async (t) => {
  const { db, env, online, client, request, fetcher } = await fixture(t);
  const store = new Map();
  const a = online(store);
  await a.createSession('anon');
  const actor = (await a.getState()).me.accountId;
  assert.equal(await db.prepare('SELECT count(*) n FROM accounts').first('n'), 0);
  let expired = false;
  const b = online(store, {
    fetcher: async (url, opts) => {
      if (url.endsWith('/state') && !expired) {
        expired = true;
        return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
      }
      return fetcher(url, opts);
    },
  });
  await b.createSession('anon');
  assert.equal((await b.getState()).me.accountId, actor);
  assert.equal((await b.getState()).me.accountId, actor);
  assert.ok(expired);
  assert.equal(await db.prepare('SELECT count(*) n FROM players').first('n'), 0);
  await b.updateProfile({ uid: '812345679' });
  assert.equal(await db.prepare('SELECT count(*) n FROM players').first('n'), 0);
  await b.publish({ give: { 1: 1 }, want: [2] });
  const toy = online(new Map());
  const { credential } = await toy.createSession('bili');
  await toy.updateProfile({ uid: '812345670' });
  assert.equal(await db.prepare('SELECT count(*) n FROM players').first('n'), 1);
  await toy.publish({ give: { 3: 1 }, want: [4] });
  const recovered = await client(null, 'bili', credential);
  assert.equal((await recovered.state()).me.uid, '812345670');
  await assert.rejects(client(null, 'anon', credential), code('CREDENTIAL_INVALID'));
  await assert.rejects(recovered.admin({}), code('ADMIN_FORBIDDEN'));
  await sql(db, 'INSERT INTO admin_accounts VALUES(?)', (await recovered.state()).me.accountId).run();
  assert.equal((await recovered.admin({})).registeredUsers, 2);
  env.SWAP_ADMIN_TOKEN = randomBytes(32).toString('hex');
  for (const view of ['users', 'waiting', 'matches', 'feedback']) {
    const page = await b.queryAdmin({ password: env.SWAP_ADMIN_TOKEN, view });
    assert.doesNotMatch(JSON.stringify(page), /credential|auth_user_id|custom_user_id/);
  }
  await assert.rejects(request('/state'), code('UNAUTHENTICATED'));
  await assert.rejects(
    request('/config', 'GET', undefined, null, undefined, { Origin: 'https://bad.test' }),
    code('ORIGIN_FORBIDDEN'),
  );
  const options = await fetcher('https://local.test/api/v1/state', {
    method: 'OPTIONS',
    headers: { Origin: 'https://swap.test' },
  });
  assert.equal(options.headers.get('access-control-allow-origin'), 'https://swap.test');
  assert.equal(options.status, 204);
});

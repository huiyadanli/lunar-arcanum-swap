import { before, after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { profile } from '../backend/validation.js';

let db;
const uid = '812345678';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function call(actor, action, data = {}, key = randomUUID(), customId = null) {
  const result = await db.query('SELECT public.swap_dispatch($1,$2,$3::jsonb,$4,$5,$6,$7::text[]) AS data',
    [actor, action, JSON.stringify(data), customId, key, hash({ action, data }), []]);
  return result.rows[0].data;
}
const state = actor => call(actor, 'state');
const bind = (actor, gameUid = uid) => call(actor, 'profile', profile({ uid: gameUid }));
const publish = (actor, give, want, key) => call(actor, 'publish', { give, want, mode: 'quick', note: null }, key);
async function matchTwo({ give = { 17: 1 }, want = [1], partnerGive = { 1: 1 }, partnerWant = [17] } = {}) {
  await bind('alice'); await bind('bob');
  await publish('alice', give, want);
  const result = await publish('bob', partnerGive, partnerWant);
  return result.matches[0].id;
}
const confirm = (actor, id, confirmation) => call(actor, 'confirm', { matchId: id, ...confirmation });
async function scalar(sql, args = []) { return (await db.query(sql, args)).rows[0]; }

describe('PostgreSQL 真实事务与业务约束', { concurrency: false }, () => {
  before(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
    const folder = new URL('../cloudbase/migrations/', import.meta.url);
    for (const name of (await readdir(folder)).filter(name => name.endsWith('.sql')).sort()) {
      await db.exec(await readFile(new URL(name, folder), 'utf8'));
    }
  });
  beforeEach(async () => { await db.exec('TRUNCATE public.accounts CASCADE; TRUNCATE swap_private.rate_limits;'); });
  after(async () => { await db?.close(); });

  it('新鲜度先于交换数量、旧需求信用和回池补偿，先给新来的需求匹配', async () => {
    await bind('old'); await bind('fresh'); await bind('actor');
    await publish('old', { 1: 1, 2: 1, 3: 1 }, [17, 18, 19]);
    await publish('fresh', { 1: 1 }, [17]);
    await db.exec("UPDATE public.listings SET created_at=now()-interval '72 hours',priority_boost_until=now()+interval '24 hours' WHERE account_id='anon:old'; UPDATE public.players SET credit=150 WHERE account_id='anon:old'; UPDATE public.players SET credit=30 WHERE account_id='anon:fresh';");
    const result=await publish('actor', { 17: 1, 18: 1, 19: 1 }, [1, 2, 3]);
    assert.equal(result.matches[0].pairs.length, 1);
    assert.equal((await scalar('SELECT account_b FROM public.matches WHERE id=$1', [result.matches[0].id])).account_b, 'anon:fresh');
    assert.equal(result.matches.reduce((n,m)=>n+m.pairs.length,0),3);
  });

  it('1、6、24、48 小时边界逐档优先，旧需求不会因信用和补偿跨档插队', async () => {
    for (const hours of [1, 6, 24, 48]) {
      await db.exec('TRUNCATE public.accounts CASCADE; TRUNCATE swap_private.rate_limits;');
      await bind('old'); await bind('fresh'); await bind('actor');
      await publish('old', { 1: 1 }, [17]);
      await publish('fresh', { 1: 1 }, [17]);
      // 同一事务保证 now() 一致，覆盖恰好落在边界的旧需求。
      await db.exec('BEGIN');
      try {
        await db.query("UPDATE public.listings SET created_at=now()-$1*interval '1 hour',priority_boost_until=now()+interval '24 hours' WHERE account_id='anon:old'", [hours]);
        await db.query("UPDATE public.listings SET created_at=now()-$1*interval '1 hour'+interval '1 second' WHERE account_id='anon:fresh'", [hours]);
        const result=await publish('actor', { 17: 1 }, [1]);
        assert.equal((await scalar('SELECT account_b FROM public.matches WHERE id=$1', [result.matches[0].id])).account_b, 'anon:fresh');
        await db.exec('COMMIT');
      } catch(error) { await db.exec('ROLLBACK'); throw error; }
    }
  });

  it('同档保留多对互换优先；其余评分相同时优先较新发布的需求', async () => {
    await bind('old'); await bind('fresh'); await bind('actor');
    await publish('old', { 1: 1, 2: 1 }, [17, 18]);
    await publish('fresh', { 1: 1 }, [17]);
    await db.exec("UPDATE public.listings SET created_at=now()-interval '30 minutes' WHERE account_id='anon:old'");
    let result=await publish('actor', { 17: 1, 18: 1 }, [1, 2]);
    assert.equal((await scalar('SELECT account_b FROM public.matches WHERE id=$1', [result.matches[0].id])).account_b, 'anon:old');
    await db.exec('TRUNCATE public.accounts CASCADE; TRUNCATE swap_private.rate_limits;');
    await bind('old'); await bind('fresh'); await bind('actor');
    await publish('old', { 1: 1 }, [17]); await publish('fresh', { 1: 1 }, [17]);
    await db.exec("UPDATE public.listings SET created_at=now()-interval '30 minutes' WHERE account_id='anon:old'");
    result=await publish('actor', { 17: 1 }, [1]);
    assert.equal((await scalar('SELECT account_b FROM public.matches WHERE id=$1', [result.matches[0].id])).account_b, 'anon:fresh');
  });

  it('没有新需求时，较旧的互补需求依然正常参与匹配', async () => {
    await bind('old'); await bind('actor');
    await publish('old', { 1: 1 }, [17]);
    await db.exec("UPDATE public.listings SET created_at=now()-interval '7 days' WHERE account_id='anon:old'");
    const result=await publish('actor', { 17: 1 }, [1]);
    assert.equal(result.matches.length,1);
    assert.equal((await scalar('SELECT account_b FROM public.matches WHERE id=$1', [result.matches[0].id])).account_b, 'anon:old');
  });

  it('天空岛和世界树供需互补也不能匹配，等待人数与供需按各自分区统计', async () => {
    await bind('celestia', '198765432');
    await bind('irminsul', '598765432');
    assert.deepEqual((await publish('celestia', { 17: 1 }, [1])).matches, []);
    assert.deepEqual((await publish('irminsul', { 1: 1 }, [17])).matches, []);
    const official = await state('celestia');
    const bili = await state('irminsul');
    assert.equal(official.me.region, 'cn');
    assert.equal(bili.me.region, 'cn_bili');
    assert.equal(official.stats.waiting, 1);
    assert.equal(bili.stats.waiting, 1);
    assert.deepEqual(official.stats.supply, { 17: 1 });
    assert.deepEqual(official.stats.demand, { 1: 1 });
    assert.deepEqual(bili.stats.supply, { 1: 1 });
    assert.deepEqual(bili.stats.demand, { 17: 1 });
    assert.equal((await scalar('SELECT count(*)::int AS count FROM public.matches')).count, 0);
  });

  it('六服独立匹配，天空岛 1/2/3 号段及亚服 8/18 号段保持互通', async () => {
    const groups = [
      ['celestia', 'cn', ['198765432', '298765432', '398765432']],
      ['irminsul', 'cn_bili', ['598765432', '598765433']],
      ['america', 'us', ['698765432', '698765433']],
      ['europe', 'eu', ['798765432', '798765433']],
      ['asia', 'asia', ['898765432', '1898765432']],
      ['tw', 'tw', ['998765432', '998765433']],
    ];
    for (const [server, region, uids] of groups) {
      await bind(server, uids[0]);
      await publish(server, { 17: uids.length - 1 }, uids.slice(1).map((_, i) => i + 1));
      assert.equal((await state(server)).me.region, region);
    }
    for (const [server, region, uids] of groups) {
      assert.equal((await state(server)).stats.waiting, 1);
      for (let i = 1; i < uids.length; i++) {
        const actor = `${server}-${i}`;
        await bind(actor, uids[i]);
        const result = await publish(actor, { [i]: 1 }, [17]);
        assert.equal(result.matches.length, 1);
        assert.equal(result.matches[0].partner.server, server);
        assert.equal((await scalar('SELECT region FROM public.matches WHERE id=$1', [result.matches[0].id])).region, region);
      }
    }
  });

  it('世界树独立分区的到期匹配仍由维护任务结算并释放占用', async () => {
    await bind('alice', '598765432');
    await bind('bob', '598765433');
    await publish('alice', { 17: 1 }, [1]);
    const id = (await publish('bob', { 1: 1 }, [17])).matches[0].id;
    await db.query("UPDATE public.matches SET expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 1);
    const alice = await state('alice');
    assert.deepEqual(alice.matches, []);
    assert.equal(alice.history[0].status, 'expired');
    assert.deepEqual(alice.listing.give, { 17: 1 });
    assert.deepEqual(alice.listing.reservedGive, {});
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:alice'")).credit, 95);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 0);
  });

  it('允许两个账号填写同一 UID，分别发布且直接正常匹配，不泄露 UID 或账号类型', async () => {
    const id = await matchTwo();
    const alice = await state('alice');
    const bob = await state('bob');
    assert.equal(alice.me.uid, bob.me.uid);
    assert.notEqual(alice.me.accountId, bob.me.accountId);
    assert.equal(alice.matches[0].id, id);
    assert.deepEqual(alice.matches[0].pairs, [{ give: 17, get: 1 }]);
    assert.equal(alice.matches[0].partner.uid, undefined);
    assert.equal(alice.matches[0].partner.accountType, undefined);
    assert.equal(alice.quota.left, 0);
    assert.equal(bob.quota.left, 0);
    assert.equal(Object.hasOwn(alice.me, 'duplicateUid'), false);
  });

  it('主动扫描累计最多 3 对，正确占用双方供给和想要名额', async () => {
    await matchTwo({ give: { 17: 1, 18: 1, 19: 1, 20: 1 }, want: [1, 2, 3, 4],
      partnerGive: { 1: 1, 2: 1, 3: 1, 4: 1 }, partnerWant: [17, 18, 19, 20] });
    const alice = await state('alice');
    assert.equal(alice.matches[0].pairs.length, 3);
    assert.equal(alice.listing.want.length, 1);
    assert.equal(alice.listing.reservedWant.length, 3);
    assert.equal(Object.values(alice.listing.reservedGive).reduce((a, b) => a + b, 0), 3);
  });

  it('被动方可被多个账号匹配超过 3 对，已占用的想要名额不会重复分配', async () => {
    await bind('alice'); await publish('alice', { 17: 4 }, [1, 2, 3, 4]);
    for (let i = 1; i <= 4; i++) {
      await bind(`partner${i}`);
      assert.equal((await publish(`partner${i}`, { [i]: 1 }, [17])).matches.length, 1);
    }
    await bind('late');
    assert.equal((await publish('late', { 1: 1 }, [17])).matches.length, 0);
    assert.equal((await state('alice')).matches.length, 4);
    assert.deepEqual((await state('alice')).listing.give, {});
  });

  it('请求幂等按账号隔离，重复重试不重复发布、扣额度，改内容复用键被拒绝', async () => {
    await bind('alice'); await bind('bob');
    const key = randomUUID();
    const first = await publish('alice', { 17: 1 }, [1], key);
    assert.deepEqual(await publish('alice', { 17: 1 }, [1], key), first);
    await assert.rejects(publish('alice', { 18: 1 }, [1], key), /IDEMPOTENCY_CONFLICT/);
    await publish('bob', { 18: 1 }, [2], key);
    assert.equal((await scalar('SELECT count(*)::int AS count FROM public.listings')).count, 2);
    await assert.rejects(call('alice', 'rematch'), /DAILY_LIMIT/);
  });

  it('账号配额独立；修改相同服务器 UID 不能清空已用次数', async () => {
    await bind('alice');
    await publish('alice', { 17: 1 }, [1]);
    // 单独关闭需求以测试修改 UID；主动撤回现在会按规则恢复额度。
    await db.exec("UPDATE public.listings SET status='closed' WHERE account_id='anon:alice'");
    await bind('alice', '812345679');
    assert.equal((await state('alice')).quota.left, 0);
    await bind('bob'); assert.equal((await state('bob')).quota.left, 1);
    await db.exec("UPDATE public.players SET quota_reset_at=now()-interval '1 second' WHERE account_id='anon:alice'");
    assert.equal((await state('alice')).quota.left, 1);
  });

  it('匿名账号发布与重新匹配共用 20 分钟冷却，到期无需维护即可再次使用', async () => {
    await bind('alice');
    const started = Date.now();
    await publish('alice', { 17: 1 }, [1]);
    const first = await state('alice');
    assert.ok(first.quota.resetAt >= started + 20 * 60e3);
    assert.ok(first.quota.resetAt <= Date.now() + 20 * 60e3);
    await assert.rejects(call('alice', 'rematch'), /DAILY_LIMIT/);
    await call('alice', 'edit', { give: { 17: 2 }, want: [1], note: null, version: first.listing.version });
    assert.equal((await state('alice')).quota.resetAt, first.quota.resetAt);
    await db.exec("UPDATE public.players SET quota_reset_at=now()-interval '1 second' WHERE account_id='anon:alice'");
    assert.equal((await state('alice')).quota.left, 1);
    const rematchedAt = Date.now();
    await call('alice', 'rematch');
    const second = await state('alice');
    assert.equal(second.quota.left, 0);
    assert.ok(second.quota.resetAt >= rematchedAt + 20 * 60e3);
    assert.ok(second.quota.resetAt <= Date.now() + 20 * 60e3);
  });

  it('B站授权账号发布与重新匹配冷却为 1 分钟，且无需授权即可匹配的匿名账号不受影响', async () => {
    await db.exec("INSERT INTO public.accounts(id,auth_user_id,custom_user_id,account_type) VALUES ('bili:carol','auth-carol','carol-custom','bili')");
    await call('auth-carol', 'profile', { uid, server: 'asia', region: 'asia' }, randomUUID(), 'carol-custom');
    const started = Date.now();
    await call('auth-carol', 'publish', { give: { 17: 1 }, want: [1], mode: 'quick', note: null }, randomUUID(), 'carol-custom');
    const first = await call('auth-carol', 'state', {}, randomUUID(), 'carol-custom');
    assert.equal(first.me.accountType, 'bili');
    assert.ok(first.quota.resetAt >= started + 60e3);
    assert.ok(first.quota.resetAt <= Date.now() + 60e3);
    await bind('alice');
    await publish('alice', { 17: 1 }, [1]);
    assert.ok((await state('alice')).quota.resetAt >= started + 20 * 60e3);
  });

  it('撤回立即恢复额度，允许重发；旧撤回重放不会清除新一轮冷却', async () => {
    await bind('alice'); await bind('bob');
    await publish('alice', { 17: 1 }, [1]);
    await publish('bob', { 18: 1 }, [2]);
    const key = randomUUID();
    await call('alice', 'withdraw', {}, key);
    assert.equal((await state('alice')).quota.left, 1);
    assert.equal((await state('bob')).quota.left, 0);
    await publish('alice', { 17: 1 }, [1]);
    const republished = await state('alice');
    await call('alice', 'withdraw', {}, key);
    const replayed = await state('alice');
    assert.equal(replayed.quota.left, 0);
    assert.equal(replayed.quota.resetAt, republished.quota.resetAt);
    assert.ok(replayed.listing);
  });

  it('同 UID 的第三方没有查看、确认或举报别人匹配的权限', async () => {
    const id = await matchTwo(); await bind('outsider');
    await assert.rejects(call('outsider', 'reveal', { matchId: id }), /NOT_FOUND/);
    await assert.rejects(confirm('outsider', id, { result: 'completed', completedPairs: [0] }), /NOT_FOUND/);
    await assert.rejects(call('outsider', 'feedback', { matchId: id, kind: 'report', reason: 'fake_uid' }), /NOT_FOUND/);
    assert.equal((await state('outsider')).matches.length, 0);
  });

  it('UID 只向自己已 reveal 的有效匹配展示，结束后即使重放原请求也不泄露', async () => {
    const id = await matchTwo(); const key = randomUUID();
    assert.equal((await call('alice', 'reveal', { matchId: id }, key)).uid, uid);
    assert.equal((await state('alice')).matches[0].partner.uid, uid);
    assert.equal((await state('bob')).matches[0].partner.uid, undefined);
    await confirm('alice', id, { result: 'completed', completedPairs: [0] });
    await confirm('bob', id, { result: 'completed', completedPairs: [0] });
    assert.equal((await state('alice')).history[0].partner.uid, undefined);
    assert.equal((await call('alice', 'state', { historyCursor: null })).history.length, 1);
    await assert.rejects(call('alice', 'reveal', { matchId: id }, key), /MATCH_CLOSED/);
    assert.equal((await state('alice')).me.completedCount, 1);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:alice'")).credit, 106);
    assert.equal((await state('alice')).listing, null);
    assert.deepEqual((await scalar("SELECT reserved_give FROM public.listings WHERE account_id='anon:alice'")).reserved_give, {});
  });

  it('部分完成必须双方同意；本轮需求结束，未完成部分不自动重新匹配', async () => {
    const id = await matchTwo({ give: { 17: 1, 18: 1 }, want: [1, 2], partnerGive: { 1: 1, 2: 1 }, partnerWant: [17, 18] });
    await confirm('alice', id, { result: 'completed', completedPairs: [0] });
    assert.equal((await state('alice')).listing, null);
    assert.equal((await scalar("SELECT cardinality(reserved_want) AS count FROM public.listings WHERE account_id='anon:alice'")).count, 2);
    await confirm('bob', id, { result: 'completed', completedPairs: [0] });
    const alice = await state('alice');
    assert.equal(alice.listing, null);
    const listing = await scalar("SELECT status,give,want,reserved_give FROM public.listings WHERE account_id='anon:alice'");
    assert.equal(listing.status, 'closed');
    assert.deepEqual(listing.give, {});
    assert.deepEqual(listing.want, []);
    assert.deepEqual(listing.reserved_give, {});
  });

  it('一张给出、多张想要：单方确认即结束双方需求，未 reveal 的对方仍可查看并确认', async () => {
    const id = await matchTwo({ want: [1, 2] });
    await call('alice', 'reveal', { matchId: id });
    await confirm('alice', id, { result: 'completed', completedPairs: [0] });
    const alice = await state('alice');
    const bob = await state('bob');
    assert.equal(alice.listing, null);
    assert.equal(bob.listing, null);
    assert.equal(bob.matches[0].status, 'confirming');
    assert.equal(bob.matches[0].myConfirm, null);
    assert.equal(bob.matches[0].partnerConfirm.result, 'completed');
    assert.equal(bob.matches[0].partner.uid, undefined);
    assert.equal(alice.me.completedCount, 0);
    assert.deepEqual((await scalar("SELECT reserved_give FROM public.listings WHERE account_id='anon:alice'")).reserved_give, { 17: 1 });
    assert.equal((await call('bob', 'reveal', { matchId: id })).uid, uid);
    assert.equal((await confirm('bob', id, { result: 'completed' })).outcome, 'completed');
    assert.equal((await state('alice')).me.completedCount, 1);
  });

  it('剩余牌不自动匹配；单方确认不恢复次数，双方成功后可立即重新发布', async () => {
    const id = await matchTwo({ give: { 17: 2 }, want: [1, 2] });
    await confirm('alice', id, { result: 'completed' });
    await bind('carol');
    assert.equal((await publish('carol', { 2: 1 }, [17])).matches.length, 0);
    assert.equal((await state('alice')).quota.left, 0);
    assert.equal((await state('bob')).quota.left, 0);
    await assert.rejects(publish('alice', { 17: 1 }, [2]), /DAILY_LIMIT/);
    await confirm('bob', id, { result: 'completed' });
    assert.equal((await state('alice')).quota.left, 1);
    assert.equal((await state('bob')).quota.left, 1);
    const next = await publish('alice', { 17: 1 }, [2]);
    assert.equal(next.matches.length, 1);
    assert.notEqual(next.matches[0].id, id);
    await confirm('alice', next.matches[0].id, { result: 'completed' });
    await confirm('carol', next.matches[0].id, { result: 'completed' });
    assert.equal((await state('alice')).quota.left, 1);
    assert.equal((await state('carol')).quota.left, 1);
    await publish('alice', { 17: 1 }, [3]);
    await assert.rejects(call('alice', 'rematch'), /DAILY_LIMIT/);
  });

  it('成功奖励只发放一次：重复确认及重复结算不清除下一轮已消耗的冷却', async () => {
    const id = await matchTwo();
    await confirm('alice', id, { result: 'completed' });
    await confirm('bob', id, { result: 'completed' });
    await publish('alice', { 18: 1 }, [2]);
    await confirm('alice', id, { result: 'completed' });
    await scalar("SELECT swap_private.settle($1,'completed',ARRAY[0],6,6,false,false,1,1)", [id]);
    assert.equal((await state('alice')).quota.left, 0);
    assert.equal((await state('bob')).quota.left, 1);
    assert.equal((await state('alice')).me.completedCount, 1);
  });

  it('双方选择不同的完成牌进入争议，不恢复任一方次数', async () => {
    const id = await matchTwo({ give: { 17: 1, 18: 1 }, want: [1, 2], partnerGive: { 1: 1, 2: 1 }, partnerWant: [17, 18] });
    await confirm('alice', id, { result: 'completed', completedPairs: [0] });
    await confirm('bob', id, { result: 'completed', completedPairs: [1] });
    assert.equal((await state('alice')).history[0].status, 'disputed');
    assert.equal((await state('alice')).quota.left, 0);
    assert.equal((await state('bob')).quota.left, 0);
  });

  it('关闭需求保留其他已有匹配；后续完成或失败都不会重新激活本轮需求', async () => {
    const first = await matchTwo({ give: { 17: 2 }, want: [1, 2] });
    await bind('carol');
    const second = (await publish('carol', { 2: 1 }, [17])).matches[0].id;
    await confirm('alice', first, { result: 'completed' });
    assert.equal((await state('alice')).matches.length, 2);
    await confirm('bob', first, { result: 'completed' });
    await assert.rejects(publish('alice', { 18: 1 }, [3]), /ACTIVE_EXCHANGE/);
    await confirm('carol', second, { result: 'failed', reason: 'self' });
    assert.equal((await state('alice')).listing, null);
    assert.deepEqual((await scalar("SELECT reserved_give FROM public.listings WHERE account_id='anon:alice'")).reserved_give, {});
  });

  it('编辑使用版本号；被占用的想要名额不能覆盖，失败事务不留下部分改动', async () => {
    const id = await matchTwo();
    const current = (await state('alice')).listing;
    await assert.rejects(call('alice', 'edit', { give: { 18: 1 }, want: [2], note: null, version: current.version - 1 }), /VERSION_CONFLICT/);
    await assert.rejects(call('alice', 'edit', { give: { 18: 1 }, want: [1], note: null, version: current.version }), /CARDS_LOCKED/);
    const edited = await call('alice', 'edit', { give: { 18: 1 }, want: [2], note: null, version: current.version });
    assert.equal(edited.listing.reservedWant.length, 1);
    await confirm('bob', id, { result: 'failed', reason: 'self' });
    assert.deepEqual((await state('alice')).listing.give, { 17: 1, 18: 1 });
  });

  it('撤回后已有匹配继续有效，失败释放不会重新激活已撤回需求', async () => {
    const id = await matchTwo(); await call('alice', 'withdraw');
    assert.equal((await state('alice')).listing, null);
    await confirm('bob', id, { result: 'failed', reason: 'self' });
    assert.equal((await state('alice')).listing, null);
    const listing = await scalar("SELECT reserved_give, give, status FROM public.listings WHERE account_id='anon:alice'");
    assert.deepEqual(listing.reserved_give, {});
    assert.deepEqual(listing.give, {});
    assert.equal(listing.status, 'closed');
  });

  it('失败只影响责任账号；相同 UID 的其他账号不被扣分或屏蔽', async () => {
    const id = await matchTwo(); await bind('outsider');
    await confirm('alice', id, { result: 'failed', reason: 'no_card' });
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:bob'")).credit, 90);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:outsider'")).credit, 100);
    assert.equal((await scalar('SELECT count(*)::int AS count FROM public.pair_blocks')).count, 1);
    await publish('outsider', { 1: 1 }, [17]);
    assert.equal((await state('alice')).matches.length, 1);
  });

  it('失败申诉冲正原扣分；同一次结算反复执行不重复释放或加分', async () => {
    const id = await matchTwo();
    await confirm('alice', id, { result: 'failed', reason: 'no_card' });
    const data = { matchId: id, kind: 'appeal', note: '已经完成' };
    await call('bob', 'feedback', data); await call('bob', 'feedback', data);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:bob'")).credit, 100);
    assert.deepEqual((await state('alice')).listing.give, { 17: 1 });
    assert.equal((await state('alice')).history[0].status, 'disputed');
    assert.equal((await scalar('SELECT count(*)::int AS count FROM public.feedback')).count, 1);
  });

  it('首次确认启动双方共享的 10 分钟期限，重复确认不延长，期限内不自动结算', async () => {
    const id = await matchTwo();
    const original = (await state('alice')).matches[0];
    assert.equal(original.expiresAt - original.createdAt, 48 * 3600e3);
    await confirm('alice', id, { result: 'completed' });
    const first = (await state('alice')).matches[0];
    assert.ok(Math.abs(first.expiresAt - first.myConfirm.at - 10 * 60e3) <= 1);
    assert.equal((await state('bob')).matches[0].expiresAt, first.expiresAt);
    await confirm('alice', id, { result: 'completed' });
    assert.equal((await state('alice')).matches[0].expiresAt, first.expiresAt);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 0);
    assert.equal((await state('bob')).matches[0].status, 'confirming');
    assert.equal((await state('alice')).quota.left, 0);
    assert.equal((await state('bob')).quota.left, 0);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:alice'")).credit, 100);
  });

  it('首次确认临近原有效期时仍给予完整的 10 分钟，双方主动完成各加 6 分', async () => {
    const id = await matchTwo();
    await db.query("UPDATE public.matches SET expires_at=now()+interval '1 second' WHERE id=$1", [id]);
    const first = (await confirm('bob', id, { result: 'completed' })).match;
    assert.ok(Math.abs(first.expiresAt - first.myConfirm.at - 10 * 60e3) <= 1);
    await confirm('alice', id, { result: 'completed' });
    await confirm('bob', id, { result: 'completed' });
    for (const actor of ['alice', 'bob']) {
      assert.equal((await scalar('SELECT credit FROM public.players WHERE account_id=$1', [`anon:${actor}`])).credit, 106);
      assert.equal((await state(actor)).me.completedCount, 1);
    }
  });

  it('统一初始化不含业务种子，新账号从空资料、满额度和初始信用开始', async () => {
    // 本用例直接验证当前初始化结果，避免回放旧迁移影响后续业务用例。
    assert.deepEqual((await scalar('SELECT public.swap_maintenance() AS data')).data,
      { processed: 0, nextDueAt: null });
    assert.equal((await scalar('SELECT count(*)::int AS count FROM public.accounts')).count, 0);
    const initial = await state('fresh');
    assert.equal(initial.me.uid, null);
    assert.equal(initial.me.completedCount, 0);
    assert.equal(initial.me.cooldownUntil, null);
    assert.equal(initial.listing, null);
    assert.deepEqual(initial.matches, []);
    assert.deepEqual(initial.history, []);
    assert.equal(initial.quota.left, 1);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:fresh'")).credit, 100);
  });

  it('自动完成恢复双方次数，重复维护不重复奖励；主动加 6 分、自动加 2 分且 UID 隐藏', async () => {
    const id = await matchTwo();
    await confirm('alice', id, { result: 'completed', completedPairs: [0] });
    await db.query("UPDATE public.matches SET expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    await assert.rejects(call('bob', 'reveal', { matchId: id }), /MATCH_CLOSED/);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 1);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 0);
    assert.equal((await state('alice')).history[0].status, 'completed');
    assert.equal((await state('bob')).me.completedCount, 1);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:alice'")).credit, 106);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:bob'")).credit, 102);
    await assert.rejects(confirm('bob', id, { result: 'completed' }), /MATCH_CLOSED/);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:bob'")).credit, 102);
    assert.equal((await state('alice')).quota.left, 1);
    assert.equal((await state('bob')).quota.left, 1);
    await publish('alice', { 18: 1 }, [2]);
    await publish('bob', { 19: 1 }, [3]);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 0);
    await confirm('alice', id, { result: 'completed', completedPairs: [0] });
    await scalar("SELECT swap_private.settle($1,'completed',ARRAY[0],6,2,false,false,1,1)", [id]);
    for (const actor of ['alice', 'bob']) {
      assert.equal((await state(actor)).quota.left, 0);
      assert.equal((await state(actor)).me.completedCount, 1);
    }
  });

  it('交换双方颠倒仍按主动和自动确认分别加 6 / 2 分，超时后不能抢先补交取得主动奖励', async () => {
    const id = await matchTwo({ give: { 17: 1, 18: 1 }, want: [1, 2], partnerGive: { 1: 1, 2: 1 }, partnerWant: [17, 18] });
    await confirm('bob', id, { result: 'completed', completedPairs: [0] });
    await db.query('UPDATE public.matches SET expires_at=now() WHERE id=$1', [id]);
    await assert.rejects(confirm('alice', id, { result: 'completed', completedPairs: [0] }), /MATCH_CLOSED/);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 1);
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.processed, 0);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:bob'")).credit, 106);
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:alice'")).credit, 102);
    for (const actor of ['alice', 'bob']) {
      assert.equal((await state(actor)).me.completedCount, 1);
      assert.equal((await state(actor)).quota.left, 1);
      assert.deepEqual((await scalar('SELECT reserved_give FROM public.listings WHERE account_id=$1', [`anon:${actor}`])).reserved_give, {});
    }
  });

  it('双方未操作则超时释放占用并扣分，JSON 响应不包含内部账号、凭据或流水', async () => {
    const id = await matchTwo();
    await db.query("UPDATE public.matches SET expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    await scalar('SELECT public.swap_maintenance() AS data');
    const alice = await state('alice');
    assert.equal(alice.history[0].status, 'expired');
    assert.equal(alice.quota.left, 0);
    assert.equal((await state('bob')).quota.left, 0);
    assert.deepEqual(alice.listing.give, { 17: 1 });
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:alice'")).credit, 95);
    assert.doesNotMatch(JSON.stringify(alice), /credential_hash|auth_user_id|anon:bob|credit_events/);
  });

  it('业务表和内部 RPC 对 PUBLIC 默认禁止，不依赖前端隐藏操作', async () => {
    const rows = await db.query("SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('accounts','players','listings','matches','pair_blocks','feedback','request_records')");
    assert.equal(rows.rows.length, 7);
    assert.ok(rows.rows.every(row => row.relrowsecurity));
    assert.equal((await scalar("SELECT has_function_privilege('authenticated','public.swap_dispatch(text,text,jsonb,text,text,text,text[])','EXECUTE') AS allowed")).allowed, false);
    assert.equal((await scalar("SELECT has_function_privilege('service_role','public.swap_dispatch(text,text,jsonb,text,text,text,text[])','EXECUTE') AS allowed")).allowed, true);
    assert.equal((await scalar("SELECT has_table_privilege('authenticated','public.matches','SELECT') AS allowed")).allowed, false);
    // 同时检查未向 PUBLIC 授予 EXECUTE。
    const acl = await scalar("SELECT proacl::text AS acl FROM pg_proc WHERE proname='swap_dispatch'");
    assert.doesNotMatch(acl.acl, /(?:\{|,)=X/);
  });

  it('省略完成索引时默认全部完成；一致的失败陈述保持原结算', async () => {
    const id = await matchTwo();
    await confirm('alice', id, { result: 'failed', reason: 'no_card' });
    await confirm('bob', id, { result: 'failed', reason: 'self' });
    assert.equal((await state('alice')).history[0].status, 'failed');
    assert.equal((await scalar("SELECT credit FROM public.players WHERE account_id='anon:bob'")).credit, 90);
    await bind('c'); await bind('d');
    await publish('c', { 18: 1 }, [2]);
    const match = (await publish('d', { 2: 1 }, [18])).matches[0].id;
    await confirm('c', match, { result: 'completed' });
    await confirm('d', match, { result: 'completed' });
    assert.equal((await state('c')).me.completedCount, 1);
  });

  it('历史分页保留微秒精度，不重复或漏掉相邻记录，冷却账号从供需统计排除', async () => {
    await bind('alice');
    const cards = Array.from({ length: 22 }, (_, i) => i + 1).filter(i => i !== 17);
    await publish('alice', { 17: 21 }, cards);
    for (const card of cards) { await bind(`p${card}`); await publish(`p${card}`, { [card]: 1 }, [17]); }
    await db.exec("UPDATE public.matches SET expires_at=now()-interval '1 second',created_at='2026-11-13T01:00:00.000400Z'::timestamptz + ((get_byte(uuid_send(id),0)::text)||' microseconds')::interval;");
    await scalar('SELECT public.swap_maintenance() AS data');
    const first = await state('alice');
    assert.equal(first.history.length, 20);
    assert.equal(typeof first.nextHistoryCursor.at, 'string');
    const next = await call('alice', 'state', { historyCursor: first.nextHistoryCursor });
    assert.equal(next.history.length, 1);
    assert.equal(next.nextHistoryCursor, null);
    assert.equal(new Set([...first.history, ...next.history].map(m => m.id)).size, 21);
    assert.ok(first.me.cooldownUntil > Date.now());
    assert.equal(first.stats.waiting, 21);
  });

  it('轻量轮询省略历史和全池统计，仍返回本人当前交换、额度和完成数', async () => {
    const id = await matchTwo();
    const light = await call('alice', 'state', { light: true });
    assert.equal(light.matches[0].id, id);
    assert.equal(light.history, null);
    assert.equal(light.stats, null);
    assert.equal(light.quota.left, 0);
    assert.equal((await state('alice')).stats.waiting, 0);
  });

  it('过期维护租约拒绝业务写入，下一次到期时间包含交换和信用恢复', async () => {
    await bind('alice');
    await assert.rejects(call('alice', 'publish', { give: { 17: 1 }, want: [1], mode: 'quick',
      _maintenanceLeaseUntil: Date.now() - 1 }), /MAINTENANCE_LEASE_EXPIRED/);
    assert.equal((await state('alice')).listing, null);
    assert.equal((await state('alice')).quota.left, 1);
    const id = await matchTwo();
    await confirm('alice', id, { result: 'completed' });
    const deadline = (await state('alice')).matches[0].expiresAt;
    assert.equal((await scalar('SELECT public.swap_maintenance() AS data')).data.nextDueAt, deadline);
    await db.query('UPDATE public.matches SET expires_at=now() WHERE id=$1', [id]);
    const complete = (await scalar('SELECT public.swap_maintenance() AS data')).data;
    assert.equal(complete.processed, 1);
    assert.ok(complete.nextDueAt > Date.now());
  });
});

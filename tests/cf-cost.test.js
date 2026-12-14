import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/cf.js';
import { maintenance, rebuild } from '../cf/settlement.js';
import { sql } from '../cf/db.js';

test('切换身份后，旧账号过期的请求不会使用新账号重试', async (t) => {
  const { online, fetcher } = await fixture(t);
  const received = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let polls = 0;
  const web = online(new Map(), {
    fetcher: async (url, opts) => {
      if (url.endsWith('/state?light=1')) {
        polls++;
        received.resolve();
        await resume.promise;
        return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
      }
      return fetcher(url, opts);
    },
  });
  await web.createSession('anon');
  await web.getState();
  const pending = web.getState(null, { light: true });
  await received.promise;
  await web.createSession('bili');
  resume.resolve();
  await assert.rejects(pending, { code: 'SESSION_CHANGED' });
  assert.equal((await web.getState()).me.accountType, 'bili');
  assert.equal(polls, 1);
});

test('新访客仅一次启动请求，UID 草稿按账号隔离，首次发布失败不留账号', async (t) => {
  const { online, db, fetcher } = await fixture(t);
  const calls = [];
  const store = new Map();
  const connect = () =>
    online(store, {
      fetcher: async (url, options) => {
        calls.push(new URL(url).pathname);
        return fetcher(url, options);
      },
    });
  const web = connect();
  await web.createSession('anon', undefined, { light: true });
  assert.equal((await web.getState()).me.uid, null);
  await assert.rejects(web.updateProfile({ uid: 'abc' }), { code: 'UID_INVALID' });
  await web.updateProfile({ uid: '812345671' });
  assert.equal((await web.getState()).me.uid, '812345671');
  assert.equal(calls.length, 1);
  assert.equal(await db.prepare('SELECT count(*) n FROM accounts').first('n'), 0);
  const second = connect();
  await second.createSession('anon');
  assert.equal((await second.getState()).me.uid, '812345671');
  assert.equal(calls.length, 2);
  const post = { give: { 1: 1 }, want: [2] };
  await assert.rejects(second.publish({ ...post, note: { text: '留言' } }), { code: 'NOTE_TEXT_FORBIDDEN' });
  assert.equal(await db.prepare('SELECT count(*) n FROM players').first('n'), 0);
  await second.createSession('bili');
  assert.equal((await second.getState()).me.uid, null);
  await second.createSession('anon');
  assert.equal((await second.getState()).me.uid, '812345671');
  const previous = calls.length;
  await second.publish(post);
  assert.ok((await second.getState()).listing);
  await second.editListing({ give: { 1: 2 }, want: [3] });
  assert.equal((await second.getState()).listing.give[1], 2);
  await second.withdraw();
  assert.equal((await second.getState()).listing, null);
  assert.equal(calls.length - previous, 3);
  assert.equal(await db.prepare('SELECT count(*) n FROM players').first('n'), 1);
  await second.updateProfile({ uid: '812345672' });
  assert.equal((await second.getState()).me.uid, '812345672');
  await assert.rejects(web.publish(post), { code: 'PROFILE_CHANGED' });
  const restored = connect();
  await restored.createSession('anon', undefined, { light: true });
  assert.equal((await restored.getState()).me.uid, '812345672');
  assert.equal(restored.needsHistory(), true);
  await restored.getState();
  assert.equal(restored.needsHistory(), false);
});

test('写后不重复拉状态，揭示只写一次且结束后不返回 UID，信用增量等于回放', async (t) => {
  const { db, fetcher, online, client } = await fixture(t);
  let calls = 0;
  const a = online(new Map(), {
    fetcher: (...args) => {
      calls++;
      return fetcher(...args);
    },
  });
  const b = await client('812345672');
  await b.publish({ 2: 1 }, [1]);
  await a.createSession('anon');
  await a.getState();
  await a.updateProfile({ uid: '812345671' });
  await a.getState();
  const match = (await a.publish({ give: { 1: 1 }, want: [2] })).matches[0];
  assert.equal((await a.getState()).matches[0].partner.uid, undefined);
  assert.equal(calls, 2);
  const records = () => db.prepare('SELECT count(*) n FROM request_records').first('n');
  const before = await records();
  await a.reveal(match.id);
  assert.equal((await a.getState()).matches[0].partner.uid, '812345672');
  await a.reveal(match.id);
  await a.getState();
  assert.equal(await records(), before);
  assert.equal(calls, 4);
  await b.confirm(match.id);
  await a.confirm(match.id, { result: 'completed' });
  const done = await a.getState();
  assert.equal(calls, 5);
  assert.equal(done.history[0].partner.uid, undefined);
  assert.equal(done.completedCount, 1);
  await assert.rejects(a.reveal(match.id), { code: 'MATCH_CLOSED' });
  for (const player of (await db.prepare('SELECT * FROM players').all()).results) {
    const events = (
      await sql(
        db,
        'SELECT * FROM all_credit_events WHERE account_id=? ORDER BY created_at,event_id',
        player.account_id,
      ).all()
    ).results;
    const actual = { ...player };
    rebuild(player, events);
    assert.deepEqual(actual, { ...player });
  }
  await db.prepare('UPDATE request_records SET expires_at=0').run();
  await maintenance(db, { scheduledTime: 60000 });
  assert.ok((await records()) > 0);
  await maintenance(db, { scheduledTime: 900000 });
  assert.equal(await records(), 0);
});

test('写入前发起的轮询晚返回，不会覆盖最新需求', async (t) => {
  const { online, fetcher } = await fixture(t);
  const arrived = Promise.withResolvers(),
    unlock = Promise.withResolvers();
  const a = online(new Map(), {
    fetcher: async (url, options) => {
      const answer = await fetcher(url, options);
      if (url.endsWith('/state?light=1')) {
        arrived.resolve();
        await unlock.promise;
      }
      return answer;
    },
  });
  await a.createSession('anon');
  await a.getState();
  await a.updateProfile({ uid: '812345671' });
  await a.getState();
  const old = a.getState(null, { light: true });
  await arrived.promise;
  await a.publish({ give: { 1: 1 }, want: [2] });
  unlock.resolve();
  assert.ok((await old).listing);
  assert.ok((await a.getState()).listing);
});

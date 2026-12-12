import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from '../backend/server.js';

async function withServer(run) {
  const calls = [];
  const server = createServer({
    config: { gatewayCors: true, corsOrigins: [], envId: 'test-env' },
    service: {
      authenticate: async token => ({ authId: token, accountType: token.startsWith('bili') ? 'bili' : 'anon' }),
      execute: async (...args) => { calls.push(args); return { ok: true }; },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run(`http://127.0.0.1:${server.address().port}/api/v1`, calls); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('接口拒绝广告、超长、混合及未知预设留言', async () => {
  await withServer(async (base, calls) => {
    for (const account of ['anon', 'bili']) {
      for (const method of ['POST', 'PATCH']) {
        for (const note of [
          { text: '' }, { text: '   ' }, { text: '访问 https://ad.example' }, { text: '加我微信: abcdef123' }, { text: '字'.repeat(31) },
          { text: 42 }, { text: '好', extra: 1 },
          { preset: 'anytime', text: '广告' }, { preset: '08:13–09:27' }, { preset: '__proto__' }, { preset: 'note_trade' },
        ]) {
          const response = await fetch(base + (method === 'POST' ? '/listings' : '/listings/current'), {
            method, headers: { Authorization: `Bearer ${account}-token`, 'Content-Type': 'application/json', 'Idempotency-Key': 'note-test-request' },
            body: JSON.stringify({ give: { 17: 1 }, want: [1], mode: 'quick', version: 1, note }),
          });
          assert.equal(response.status, 422, JSON.stringify(note));
          assert.equal((await response.json()).error.code, 'NOTE_REJECTED');
        }
      }
    }
    assert.equal(calls.length, 0);
  });
});

test('自定义留言通过接口校验后交给数据库按账号类型判定', async () => {
  await withServer(async (base, calls) => {
    const response = await fetch(base + '/listings', {
      method: 'POST', headers: { Authorization: 'Bearer bili-token', 'Content-Type': 'application/json', 'Idempotency-Key': 'note-test-request' },
      body: JSON.stringify({ give: { 17: 1 }, want: [1], mode: 'quick', note: { text: '  今晚九点后在线，先到先换  ' } }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0][2].note, { text: '今晚九点后在线，先到先换' });
  });
});

test('数据库仅允许 B站账号写入自定义留言', async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../cloudbase/migrations/20261115010000_init_swap.sql', import.meta.url), 'utf8');
  assert.match(sql, /p_data->'note' \? 'text' AND a\.account_type<>'bili' THEN PERFORM swap_private\.fail\('NOTE_TEXT_FORBIDDEN',403\)/);
});

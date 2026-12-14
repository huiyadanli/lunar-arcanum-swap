import { getPlatformProxy } from 'wrangler';
import { schemaStatements } from '../../scripts/cf-schema.mjs';
import { randomBytes } from 'node:crypto';
import { createOnlineApi } from '../../src/api/online.js';
import worker from '../../cf/index.js';

const schema = ['0001_swap', '0002_uid_archive', '0003_pool_index', '0004_requests'].flatMap(
  schemaStatements,
);
export async function fixture(t) {
  const platform = await getPlatformProxy({ configPath: 'wrangler.jsonc', persist: false });
  t.after(() => platform.dispose());
  const db = platform.env.DB;
  const env = {
    DB: db,
    SWAP_HMAC_SECRET: randomBytes(32).toString('hex'),
    SWAP_CORS_ORIGINS: 'https://swap.test',
  };
  const execute = (text) =>
    db.batch(
      text
        .replace(/--[^\n]*/g, '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
  await db.batch(schema.map((s) => db.prepare(s)));
  const base = 'https://local.test/api/v1';
  const fetcher = (url, options) => worker.fetch(new Request(url, options), env);
  const request = async (path, method = 'GET', data, token, key = crypto.randomUUID(), extra = {}) => {
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...extra };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetcher(base + path, { method, body: JSON.stringify(data), headers });
    const result = await res.json();
    if (!res.ok) throw Object.assign(new Error(result.error.code), { status: res.status, ...result.error });
    return result;
  };
  const client = async (uid, provider = 'anon', credential) => {
    const session = await request('/session', 'POST', { provider, credential });
    const api = (path, method, data, key) => request(path, method, data, session.accessToken, key);
    return Object.assign(api, {
      session,
      state: () => api('/state'),
      publish: (give, want, note, key) =>
        api('/listings', 'POST', { give, want, note, mode: 'quick', ...(uid ? { uid } : {}) }, key),
      confirm: (id, body = { result: 'completed' }, key) =>
        api('/matches/' + id + '/confirm', 'POST', body, key),
      reveal: (id, key) => api('/matches/' + id + '/reveal', 'POST', {}, key),
      admin: (body) => api('/admin/query', 'POST', body),
    });
  };
  const online = (map, options = {}) =>
    createOnlineApi({
      apiBase: base,
      cfBuild: true,
      storage: { get: (k) => map.get(k), set: (k, v) => map.set(k, v) },
      fetcher,
      ...options,
    });
  return { db, env, execute, fetcher, request, client, online };
}

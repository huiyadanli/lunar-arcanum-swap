import { ApiError } from '../backend/errors.js';
import * as validate from '../backend/validation.js';
import { fail, json, uid } from './db.js';
import { authenticate, config, hash, session, verifyToken } from './auth.js';
import { dispatch, state, guestState } from './swap.js';
import { maintenance } from './settlement.js';
import { admin } from './admin.js';

const routes = [
  ['GET', /^\/config$/, 'config'],
  ['POST', /^\/session$/, 'session'],
  ['GET', /^\/state$/, 'state'],
  ['POST', /^\/admin\/query$/, 'admin'],
  ['PUT', /^\/me$/, 'profile', validate.profile],
  ['POST', /^\/listings$/, 'publish', (body) => validate.listing(body)],
  ['PATCH', /^\/listings\/current$/, 'edit', (body) => validate.listing(body, true)],
  ['DELETE', /^\/listings\/current$/, 'withdraw'],
  ['POST', /^\/listings\/current\/rematch$/, 'rematch'],
  ['POST', /^\/matches\/([^/]+)\/reveal$/, 'reveal'],
  ['POST', /^\/matches\/([^/]+)\/confirm$/, 'confirm', validate.confirmation],
  ['POST', /^\/matches\/([^/]+)\/feedback$/, 'feedback', validate.feedback],
];

async function body(request) {
  if (Number(request.headers.get('content-length')) > 16384) fail('BODY_TOO_LARGE', 413);
  if (!request.body) return {};
  let size = 0;
  const chunks = [];
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16384) {
      await reader.cancel();
      fail('BODY_TOO_LARGE', 413);
    }
    chunks.push(value);
  }
  if (!size) return {};
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || ''))
    fail('UNSUPPORTED_MEDIA_TYPE', 415);
  let parsed;
  try {
    parsed = JSON.parse(await new Blob(chunks).text());
  } catch {
    fail('INVALID_JSON', 400);
  }
  return validate.object(parsed);
}

async function handle(request, env, url) {
  if (request.url.length > 2048) fail('URI_TOO_LONG', 414);
  if (url.pathname === '/health' && request.method === 'GET') {
    const row = await env.DB.prepare('SELECT count(*) n FROM pool_versions').first();
    if (row.n !== 7) fail('DATABASE_NOT_READY', 503);
    return { ok: true, maintenance: env.SWAP_MAINTENANCE_MODE === 'true' };
  }
  if (!url.pathname.startsWith('/api/v1/')) fail('NOT_FOUND', 404);
  const path = url.pathname.slice(7);
  const candidates = routes.filter(([, pattern]) => pattern.test(path));
  if (!candidates.length) fail('NOT_FOUND', 404);
  const route = candidates.find(([method]) => method === request.method);
  if (!route) fail('METHOD_NOT_ALLOWED', 405);
  const [, pattern, action, parse] = route;
  if (env.SWAP_MAINTENANCE_MODE === 'true') fail('MAINTENANCE', 503);
  const deviceId = request.headers.get('X-Device-Id');
  if (deviceId !== null && !/^[\w-]{8,128}$/.test(deviceId)) fail('INVALID_DEVICE_ID', 400);
  if (action === 'config') return config(env);
  if (action === 'session') {
    const issued = await session(env, await body(request), deviceId);
    if (!url.searchParams.has('start')) return issued;
    const identity = verifyToken(env, 'Bearer ' + issued.accessToken);
    // 只有本次签发时确定没有账号才能跳过读取。旧令牌也可能已完成首次发布。
    const initial = identity.pending
      ? guestState(identity)
      : await state(env.DB, identity, { light: url.searchParams.get('start') === 'light' });
    return { ...issued, config: config(env), state: initial };
  }
  const identity = authenticate(env, request);
  if (action === 'state')
    return state(env.DB, identity, {
      light: url.searchParams.get('light') === '1',
      historyCursor: validate.historyCursor(url.searchParams.get('historyCursor')),
    });
  if (action === 'admin')
    return admin(env, identity, await body(request), request.headers.get('CF-Connecting-IP'));
  const key = request.headers.get('Idempotency-Key') || '';
  if (!/^[\w-]{8,128}$/.test(key)) fail('IDEMPOTENCY_KEY_REQUIRED', 400);
  const input = await body(request);
  const data = parse ? parse(input) : {};
  if (action === 'publish' && Object.hasOwn(input, 'uid'))
    data.profile = validate.profile({ uid: input.uid });
  const mid = pattern.exec(path)[1];
  if (mid) data.matchId = validate.matchId(mid);
  if (data.toyOpenId) {
    data.toyOpenIdHmac = hash(env, 'toy:' + data.toyOpenId);
    delete data.toyOpenId;
  }
  const result = await dispatch(env.DB, identity, action, data, key, hash(env, json({ action, data })));
  if (
    url.searchParams.has('sync') &&
    ['publish', 'edit', 'withdraw', 'rematch', 'confirm', 'feedback'].includes(action)
  ) {
    // 批量写已提交，补回轻量快照。只在结算可能改变历史时读取历史。
    const light = url.searchParams.get('sync') !== 'full' && !['confirm', 'feedback'].includes(action);
    result.state = await state(env.DB, identity, { light, withCount: true });
  }
  return result;
}

export default {
  async fetch(request, env) {
    const requestId = uid(),
      url = new URL(request.url);
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Request-Id': requestId,
      Vary: 'Origin',
    };
    const origin = request.headers.get('Origin');
    const allowed = (env.SWAP_CORS_ORIGINS || '').split(',').map((s) => s.trim());
    try {
      if (origin) {
        if (origin === 'null' || (origin !== url.origin && !allowed.includes(origin)))
          fail('ORIGIN_FORBIDDEN', 403);
        Object.assign(headers, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization,Content-Type,Idempotency-Key,X-Device-Id',
          'Access-Control-Max-Age': '600',
        });
      }
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      return Response.json(await handle(request, env, url), { headers });
    } catch (error) {
      const known = error instanceof ApiError;
      const status = known ? error.status : 500;
      const code = known ? error.code : 'INTERNAL_ERROR';
      if (status >= 500) console.error(json({ requestId, status, code }));
      return Response.json(
        {
          error: { code, message: code, ...(known && error.retryAt ? { retryAt: error.retryAt } : {}) },
          requestId,
        },
        { status, headers },
      );
    }
  },
  async scheduled(controller, env) {
    if (env.SWAP_MAINTENANCE_MODE !== 'true')
      await maintenance(env.DB, { scheduledTime: controller.scheduledTime });
  },
};

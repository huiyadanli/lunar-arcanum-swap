import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { fail, json, sql } from './db.js';

export function hash(env, value) {
  if (typeof env.SWAP_HMAC_SECRET !== 'string' || env.SWAP_HMAC_SECRET.length < 32)
    fail('SIGNING_NOT_CONFIGURED', 503);
  return createHmac('sha256', env.SWAP_HMAC_SECRET).update(value).digest('hex');
}
export function config(env) {
  const legacy = env.LEGACY_ENV_ID && env.LEGACY_PUBLISHABLE_KEY;
  return {
    auth: 'cf',
    authorMid: env.SWAP_AUTHOR_MID || '',
    ...(legacy ? { legacy: { envId: env.LEGACY_ENV_ID, publishableKey: env.LEGACY_PUBLISHABLE_KEY } } : {}),
  };
}
function issue(env, id, type, credential, pending) {
  const exp = Date.now() + 3600000;
  const payload = Buffer.from(json({ id, type, exp, pending })).toString('base64url');
  return {
    accessToken: payload + '.' + hash(env, 'cf-session:' + payload),
    expiresAt: exp,
    ...(credential ? { credential } : {}),
  };
}

// 未填写 UID 时只签发临时会话。凭据本身带有渠道校验码，刷新页面不会创建空账号。
function visitor(env, type, existing) {
  const nonce = existing ? Buffer.from(existing, 'base64url').subarray(0, 16) : randomBytes(16);
  const tag = Buffer.from(hash(env, 'visitor:' + type + ':' + nonce.toString('hex')), 'hex').subarray(0, 16);
  const generated = Buffer.concat([nonce, tag]).toString('base64url');
  if (existing && generated !== existing && !(type === 'bili' && env.SWAP_LEGACY_STORAGE === 'true'))
    fail('CREDENTIAL_INVALID', 401);
  const credential = existing || generated;
  const id =
    (type === 'anon' ? 'anon:' : 'b_') + hash(env, 'visitor-id:' + type + ':' + credential).slice(0, 24);
  return issue(env, id, type, existing ? undefined : credential, hash(env, 'credential:' + credential));
}
export function authenticate(env, request) {
  return verifyToken(env, request.headers.get('Authorization') || '');
}
export function verifyToken(env, header) {
  const token = /^Bearer ([\w-]{1,1024})\.([0-9a-f]{64})$/.exec(header);
  if (!token || !timingSafeEqual(Buffer.from(token[2]), Buffer.from(hash(env, 'cf-session:' + token[1]))))
    fail('UNAUTHENTICATED', 401);
  const identity = JSON.parse(Buffer.from(token[1], 'base64url').toString());
  if (!(identity.exp > Date.now())) fail('UNAUTHENTICATED', 401);
  return identity;
}

// 仅过渡时期启用。只信任原平台验证的匿名 sub，绝不根据 UID、设备 ID 或客户端指定的账号认领。
async function claimAnonymous(env, token, deviceId) {
  const envId = env.LEGACY_ENV_ID;
  if (
    !config(env).legacy ||
    !/^[a-z0-9-]+$/i.test(envId) ||
    typeof token !== 'string' ||
    !/^[\w./~+=-]{1,8192}$/.test(token)
  )
    fail('INVALID_REQUEST', 422);
  const headers = { Authorization: 'Bearer ' + token };
  if (deviceId) headers['x-device-id'] = deviceId;
  const res = await fetch(`https://${envId}.api.tcloudbasegateway.com/auth/v1/token/introspect`, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) fail('LEGACY_SESSION_INVALID', res.status >= 500 ? 503 : 401);
  const identity = await res.json();
  if (
    identity.client_id !== envId ||
    typeof identity.sub !== 'string' ||
    !identity.sub ||
    !String(identity.scope).split(' ').includes('anonymous')
  )
    fail('LEGACY_SESSION_INVALID', 401);
  const credential = Buffer.from(hash(env, 'cf-claim:' + identity.sub), 'hex').toString('base64url');
  const digest = hash(env, 'credential:' + credential);
  const account = await sql(
    env.DB,
    `UPDATE accounts SET credential_hash=?1
    WHERE auth_user_id=?2 AND account_type='anon' AND (credential_hash IS NULL OR credential_hash=?1)
    RETURNING id`,
    digest,
    identity.sub,
  ).first();
  if (!account) return visitor(env, 'anon');
  return issue(env, account.id, 'anon', credential);
}

const verifiedImports = new WeakSet();
export async function session(env, body, deviceId) {
  const { provider, credential, legacyToken } = body;
  if (!['anon', 'bili'].includes(provider)) fail('INVALID_REQUEST', 422);
  if (env.SWAP_LEGACY_STORAGE === 'true' && !verifiedImports.has(env.DB)) {
    if (!(await env.DB.prepare('SELECT digest FROM import_log LIMIT 1').first()))
      fail('IMPORT_REQUIRED', 503);
    verifiedImports.add(env.DB);
  }
  if (legacyToken !== undefined) {
    if (provider !== 'anon' || credential !== undefined) fail('INVALID_REQUEST', 422);
    return claimAnonymous(env, legacyToken, deviceId);
  }
  if (credential !== undefined) {
    if (typeof credential !== 'string' || !/^[\w-]{43}$/.test(credential)) fail('INVALID_REQUEST', 422);
    const account = await sql(
      env.DB,
      'SELECT id,account_type FROM accounts WHERE credential_hash=?',
      hash(env, 'credential:' + credential),
    ).first();
    if (!account) return visitor(env, provider, credential);
    if (account.account_type !== provider) fail('CREDENTIAL_INVALID', 401);
    return issue(env, account.id, provider);
  }
  return visitor(env, provider);
}

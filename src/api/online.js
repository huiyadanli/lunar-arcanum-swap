import { maskUid, resolveUid, SERVERS } from '../lib/uid.js';

export class OnlineApiError extends Error {
  constructor(code, { message = code, status, retryAt } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAt = retryAt;
  }
}

async function createSdkAuth({ envId, publishableKey }) {
  // 按需加载登录模块，不在浏览器中引入服务端 SDK 或服务端密钥。
  const [{ default: cloudbase }, { registerAuth }] = await Promise.all([
    import('@cloudbase/js-sdk/app'), import('@cloudbase/js-sdk/auth'),
  ]);
  registerAuth(cloudbase);
  return { auth: cloudbase.init({ env: envId, region: 'ap-shanghai', accessKey: publishableKey,
    persistence: 'local', auth: { detectSessionInUrl: false } }).auth };
}

function checked(result) {
  if (result?.error) throw new OnlineApiError(result.error.code || 'AUTH_ERROR', { message: result.error.message });
  return result?.data;
}

export function normalizeState(state) {
  return { ...state, matches: [...state.matches, ...state.history],
    quotaLeft: state.quota.left, resetAt: state.quota.resetAt, completedCount: state.me.completedCount };
}

export function createOnlineApi({ apiBase, storage, useCloudBase = false, fetcher = fetch, createAuth = createSdkAuth, uuid = () => crypto.randomUUID() }) {
  if (!/^https:\/\//.test(apiBase) && !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\//.test(apiBase)) {
    throw new Error('线上 API 地址必须使用 HTTPS');
  }
  const base = apiBase.replace(/\/$/, '');
  const previousDeviceId = storage.get('deviceId');
  const deviceId = previousDeviceId || uuid();
  storage.set('deviceId', deviceId);
  let config;
  let auth;
  let initializing;
  let signingIn;
  let cfSession;
  let refreshing;
  const anonymousKey = 'cf-anon:' + base;
  let listing = null;
  let stats = { waiting: 0 };
  let lastState;
  let ready = false;
  let historyPending = false;
  let revision = 0;
  let login = 0;
  let draftUid;
  const draftKey = id => 'cf-draft:' + base + ':' + id;
  const cf = () => config?.auth === 'cf';

  // 只允许当前账号的请求更新缓存。写入前发出的轮询不能覆盖提交结果。
  function remember(received, reuse = true) {
    if (received.history !== null && received.history !== lastState?.history) historyPending = false;
    if (received.me.uid && draftUid) {
      storage.set(draftKey(received.me.accountId), null);
      draftUid = undefined;
    }
    stats = received.stats ?? lastState?.stats ?? { waiting: 0 };
    listing = received.listing;
    lastState = { ...received, history: received.history ?? lastState?.history ?? [], stats,
      nextHistoryCursor: received.history === null ? lastState?.nextHistoryCursor : received.nextHistoryCursor };
    ready = reuse;
    revision++;
  }

  function view() {
    const state = normalizeState(lastState);
    if (draftUid && !state.me.uid) {
      const { server } = resolveUid(draftUid);
      if (server) state.me = { ...state.me, uid: draftUid, uidMasked: maskUid(draftUid), server, region: SERVERS[server].region };
    }
    return state;
  }

  async function change(path, options) {
    const id = lastState?.me.accountId;
    const result = await request(path + (cf() ? (historyPending ? '?sync=full' : '?sync=1') : ''), options);
    if (result.state && result.state.me.accountId === id && lastState?.me.accountId === id) {
      remember(result.state);
      delete result.state;
    }
    return result;
  }
  // 前台请求计数：UI 据此显示等待提示；轮询等后台请求不计入，避免界面无故闪烁。
  let pending = 0;
  const pendingListeners = new Set();

  async function track(task, background = false) {
    if (background) return task();
    pending++;
    for (const listener of pendingListeners) listener(pending);
    try { return await task(); }
    finally {
      pending--;
      for (const listener of pendingListeners) listener(pending);
    }
  }

  const request = (path, options = {}) => track(() => send(path, options), options.background);

  // CF 的短期访问令牌只保存在内存。匿名凭据按 API 分开保存，Toy 凭据仍由原云存储维护。
  async function signInCf(provider, credential, start = false, light = false) {
    const generation = login;
    if (provider === 'anon' && !credential) credential = storage.get(anonymousKey);
    const body = { provider, ...(credential ? { credential } : {}) };
    if (provider === 'anon' && !credential && previousDeviceId && !useCloudBase) {
      Object.assign(config, await request('/config', { authenticated: false }));
    }
    if (provider === 'anon' && !credential && previousDeviceId && config.legacy) {
      const legacy = await createAuth(config.legacy);
      const previous = checked(await legacy.auth.getSession())?.session;
      if (previous?.access_token) body.legacyToken = previous.access_token;
    }
    const result = await request(start ? (light ? '/session?start=light' : '/session?start=1') : '/session', { method: 'POST', authenticated: false, body });
    if (generation !== login) throw new OnlineApiError('SESSION_CHANGED');
    if (!result.accessToken || !(result.credential || credential)) throw new OnlineApiError('UNAUTHENTICATED');
    if (provider === 'anon' && result.credential) storage.set(anonymousKey, result.credential);
    cfSession = { provider, credential: result.credential || credential, access_token: result.accessToken };
    if (start && result.state) {
      Object.assign(config, result.config);
      const me = result.state.me;
      historyPending = result.state.history === null;
      draftUid = !me.uid ? storage.get(draftKey(me.accountId)) : undefined;
      remember(result.state);
    }
    return { accountType: provider, ...(provider === 'bili' && result.credential ? { credential: result.credential } : {}) };
  }

  async function send(path, { method = 'GET', body, authenticated = true } = {}) {
    const generation = login;
    const checkLogin = () => {
      if (authenticated && generation !== login) throw new OnlineApiError('SESSION_CHANGED');
    };
    const headers = { 'X-Device-Id': deviceId };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['Idempotency-Key'] = uuid();
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    let refreshed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      checkLogin();
      if (authenticated) {
        const session = config?.auth === 'cf' ? cfSession : checked(await auth.getSession())?.session;
        if (!session?.access_token) throw new OnlineApiError('UNAUTHENTICATED', { message: '登录已失效，请刷新页面重试' });
        headers.Authorization = `Bearer ${session.access_token}`;
      }
      let response;
      try {
        response = await fetcher(`${base}${path}`, { method, headers, body: serialized, signal: AbortSignal.timeout(25000) });
      } catch {
        // 同一请求自动重试一次，保持幂等键与请求体不变；建立 B站身份的入口不自动重试。
        if (attempt === 0 && !path.startsWith('/session')) continue;
        throw new OnlineApiError('NETWORK_ERROR', { message: '无法连接线上服务，请检查网络后重试' });
      }
      checkLogin();
      if (response.status === 401 && authenticated && !refreshed) {
        if (config.auth === 'cf') {
          if (!refreshing) refreshing = signInCf(cfSession.provider, cfSession.credential).finally(() => {
            if (generation === login) refreshing = null;
          });
          await refreshing;
        } else checked(await auth.refreshSession());
        refreshed = true;
        continue;
      }
      let result;
      try { result = await response.json(); }
      catch { throw new OnlineApiError('INVALID_RESPONSE', { message: '线上服务返回了无效响应' }); }
      checkLogin();
      if (!response.ok) {
        const code = result.error?.code || 'BACKEND_ERROR';
        const migrationMessages = {
          MAINTENANCE: '换牌站正在迁移，请稍后重试',
          IMPORT_REQUIRED: '旧账号数据尚未导入，请稍后重试',
          LEGACY_SESSION_INVALID: '原站会话验证失败，请在原浏览器登录后重试',
          LEGACY_ACCOUNT_MISSING: '暂未找到原交换账号，请保留本机数据并联系站点管理员',
          CREDENTIAL_INVALID: '交换账号凭据验证失败，请保留原凭据并联系站点管理员',
          PROFILE_CHANGED: '其他设备已修改 UID，请刷新页面确认后再发布',
        };
        throw new OnlineApiError(code, {
          status: response.status, retryAt: result.error?.retryAt, message: migrationMessages[code] || result.error?.message,
        });
      }
      return result;
    }
    throw new OnlineApiError('UNAUTHENTICATED');
  }

  async function init() {
    if (!initializing) initializing = track(async () => {
      config = useCloudBase ? await request('/config', { authenticated: false }) : { auth: 'cf' };
      if (config.auth === 'cf') return config;
      if (!config.cloudbase?.envId || !config.cloudbase?.publishableKey) throw new OnlineApiError('AUTH_NOT_CONFIGURED');
      ({ auth } = await createAuth(config.cloudbase));
      // SDK 自行维护和续期真实会话；应用快照不保存访问令牌。
      auth.onAuthStateChange(event => {
        if (event === 'SIGNED_OUT') { listing = null; stats = { waiting: 0 }; lastState = undefined; }
      });
      return config;
    }).catch(error => { initializing = undefined; throw error; });
    return initializing;
  }

  const api = {
    init,
    subscribePending(listener) {
      pendingListeners.add(listener);
      return () => pendingListeners.delete(listener);
    },
    needsHistory: () => historyPending,
    async createSession(accountType = 'anon', credential, {light = false} = {}) {
      await init();
      if (signingIn) return signingIn;
      signingIn = track(async () => {
        if (config.auth === 'cf') {
          // 切换账号前清空旧会话与轻量轮询缓存，不能把前一位用户的历史拼到新账号。
          cfSession = undefined;
          login++;
          refreshing = null;
          listing = null;
          stats = { waiting: 0 };
          lastState = undefined;
          ready = false;
          draftUid = undefined;
          revision++;
          historyPending = false;
          return signInCf(accountType, credential, true, light);
        }
        let newCredential;
        if (accountType === 'bili') {
          const session = await request('/session', { method: 'POST', authenticated: false,
            body: { provider: 'bili', ...(credential ? { credential } : {}) } });
          checked(await auth.signInWithCustomTicket(() => Promise.resolve(session.ticket)));
          newCredential = session.credential;
        } else {
          const current = checked(await auth.getSession())?.session;
          // 独立站本来就采用匿名账号；只在初次访问时建立身份，不用它掩盖业务鉴权失败。
          if (!current) checked(await auth.signInAnonymously());
        }
        const realSession = checked(await auth.getSession())?.session;
        if (!realSession?.access_token) throw new OnlineApiError('UNAUTHENTICATED');
        return { accountType, ...(newCredential ? { credential: newCredential } : {}) };
      });
      try { return await signingIn; } finally { signingIn = undefined; }
    },
    async updateProfile(data) {
      const me = lastState?.me;
      if (cf() && me && !me.uid && typeof data.uid === 'string' && !data.toyOpenId) {
        const uid = data.uid.trim();
        if (resolveUid(uid).state !== 'ok') throw new OnlineApiError('UID_INVALID');
        draftUid = uid;
        storage.set(draftKey(me.accountId), uid);
        remember(lastState);
        return { me: view().me, draft: true };
      }
      const result = await request('/me', { method: 'PUT', body: data });
      if (cf() && result.me?.accountId === lastState?.me.accountId) remember({ ...lastState, me: result.me });
      return result;
    },
    // 独立管理面板自行显示加载状态，不改个人交换缓存或全站请求提示。
    queryAdmin: body => request('/admin/query', { method: 'POST', body, background: true }),
    async getState(_server, { light = false, background = false } = {}) {
      if (ready && lastState) { ready = false; return view(); }
      const version = revision;
      let received = await request(light && lastState ? '/state?light=1' : '/state', { background });
      if (version !== revision && cf()) return view();
      if (received.history === null && lastState?.matches.some(old => !received.matches.some(m => m.id === old.id))) {
        // 自动结算或另一设备确认后，补拉最终记录，匹配详情才能立即显示已完成。
        received = await request('/state', { background });
      }
      if (version === revision || !cf()) remember(received, false);
      return view();
    },
    async publish({ give, want, note, mode }) {
      const result = await change('/listings', { method: 'POST', body: { give, want, note, mode: mode === 'full' ? 'box' : 'quick',
        ...(cf() && draftUid ? {uid: draftUid} : {}) } });
      if (!cf()) listing = result.listing;
      return result;
    },
    async editListing({ give, want, note }) {
      if (!listing) throw new OnlineApiError('NO_LISTING');
      const result = await change('/listings/current', { method: 'PATCH', body: { give, want, note, version: listing.version } });
      if (!cf()) listing = result.listing;
      return result;
    },
    async withdraw() {
      const result = await change('/listings/current', { method: 'DELETE' });
      if (!cf()) listing = null;
      return result;
    },
    rematch: () => change('/listings/current/rematch', { method: 'POST' }),
    async reveal(id) {
      const result = await request(`/matches/${encodeURIComponent(id)}/reveal`, { method: 'POST' });
      if (cf() && lastState?.matches.some(m => m.id === id && m.expiresAt > Date.now())) {
        remember({ ...lastState, matches: lastState.matches.map(m => m.id !== id ? m :
          { ...m, revealed: true, partner: { ...m.partner, uid: result.uid } }) });
      }
      return result;
    },
    confirm: (id, body) => change(`/matches/${encodeURIComponent(id)}/confirm`, { method: 'POST', body }),
    feedback: (id, body) => change(`/matches/${encodeURIComponent(id)}/feedback`, { method: 'POST', body }),
    getAuthorMid: async () => (await init()).authorMid,
    stats: () => stats,
  };
  return api;
}

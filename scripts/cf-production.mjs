import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import resources from '../backend/runtime-resources.json' with { type: 'json' };

const file = 'wrangler.production.local.jsonc';
const secrets = '.secrets/cf-worker.json';
const read = (path) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const write = (path, data) =>
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
function checkTarget(domain, id, origins) {
  check(typeof domain === 'string' && /^(?:[a-z0-9-]+\.)+[a-z]+$/i.test(domain), '请填写域名，不含协议和路径');
  check(
    /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id) && /[1-9a-f]/i.test(id),
    '请填写真实 D1 database_id',
  );
  for (const origin of origins) {
    check(
      origin.startsWith('https://') && new URL(origin).origin === origin && !origin.includes('*'),
      '来源应为精确的 HTTPS Origin，不带尾部斜杠',
    );
  }
}
function prepare() {
  const { values: v } = parseArgs({
    args: process.argv.slice(3),
    options: {
      domain: { type: 'string' },
      id: { type: 'string' },
      origins: { type: 'string' },
      legacy: { type: 'boolean' },
      empty: { type: 'boolean' },
      'api-only': { type: 'boolean' },
      name: { type: 'string' },
      database: { type: 'string' },
    },
  });
  check(!!v.legacy !== !!v.empty, '请明确指定 --legacy 迁移旧库或 --empty 使用新库');
  check(!existsSync(file) && !existsSync(secrets), '已有生产配置，已停止以保护账号凭据。请直接编辑原配置。');
  const origins = [
    'https://' + v.domain,
    ...(v.origins || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ];
  checkTarget(v.domain, v.id, origins);
  const config = read('wrangler.jsonc');
  if (v.name) config.name = v.name;
  if (v.database) config.d1_databases[0].database_name = v.database;
  config.d1_databases[0].database_id = v.id;
  config.routes = [{ pattern: v.domain, custom_domain: true }];
  config.vars.SWAP_CORS_ORIGINS = [...new Set(origins)].join(',');
  if (!v['api-only']) config.assets = { directory: './output/site-cf', run_worker_first: ['/api/*', '/health'] };
  let key;
  if (v.legacy) {
    const old = read('.secrets/backend.runtime.json');
    check(
      old.TCB_ENV === resources.envId && old.SWAP_HMAC_SECRET?.length >= 32 && old.CLOUDBASE_PUBLISHABLE_KEY,
      '原环境或迁移参数不完整',
    );
    key = old.SWAP_HMAC_SECRET;
    config.vars.LEGACY_ENV_ID = old.TCB_ENV;
    config.vars.LEGACY_PUBLISHABLE_KEY = old.CLOUDBASE_PUBLISHABLE_KEY;
    config.vars.SWAP_LEGACY_STORAGE = 'true';
    config.vars.SWAP_AUTHOR_MID = old.SWAP_AUTHOR_MID || config.vars.SWAP_AUTHOR_MID;
    config.vars.SWAP_MAINTENANCE_MODE = 'true';
  } else key = randomBytes(32).toString('hex');
  mkdirSync('.secrets', { recursive: true });
  write(secrets, { SWAP_HMAC_SECRET: key });
  write(file, config);
  console.log('已生成生产配置和独立的 Worker 密钥文件。请妥善备份。当前未发布。');
}
async function publish(action) {
  check(['build', 'preview', 'deploy'].includes(action), '未知操作');
  const config = read(file);
  const domain = config.routes[0]?.pattern;
  checkTarget(domain, config.d1_databases[0].database_id, config.vars.SWAP_CORS_ORIGINS.split(','));
  check(!config.assets || config.assets.directory === './output/site-cf', '静态资源目录必须是 output/site-cf');
  process.env.VITE_API_BASE_URL = 'https://' + domain + '/api/v1';
  process.env.VITE_API_MODE = 'online';
  if (config.vars.LEGACY_ENV_ID || config.vars.SWAP_LEGACY_STORAGE === 'true') {
    process.env.VITE_LEGACY_API_BASE_URL = readFileSync('.env.online', 'utf8')
      .match(/^VITE_API_BASE_URL=(.+)$/m)[1]
      .trim();
  }
  await build({ mode: 'cf', build: { outDir: 'output/site-cf' } });
  if (action === 'build') return;
  const secret = read(secrets);
  check(
    typeof secret.SWAP_HMAC_SECRET === 'string' &&
      secret.SWAP_HMAC_SECRET.length >= 32 &&
      Object.keys(secret).every((k) => ['SWAP_HMAC_SECRET', 'SWAP_ADMIN_TOKEN'].includes(k)),
    '仅允许上传 CF 专用密钥，禁止使用腾讯云配置文件',
  );
  if (config.vars.LEGACY_ENV_ID) {
    check(
      secret.SWAP_HMAC_SECRET === read('.secrets/backend.runtime.json').SWAP_HMAC_SECRET,
      'HMAC 与旧环境不一致',
    );
  }
  console.log(
    '目标',
    domain,
    config.name,
    config.d1_databases[0].database_name,
    '维护模式',
    config.vars.SWAP_MAINTENANCE_MODE,
  );
  const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
  execFileSync(
    process.execPath,
    [cli, 'deploy', '--config', file, '--secrets-file', secrets, ...(action === 'preview' ? ['--dry-run'] : [])],
    { stdio: 'inherit', windowsHide: true },
  );
}
if (process.argv[2] === 'prepare') prepare();
else await publish(process.argv[2]);

import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const file = 'wrangler.local.jsonc';
const create = (path, data) => {
  if (!existsSync(path)) {
    writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
    console.log('已创建', path);
  } else console.log('保留已有文件', path);
};
create(file, readFileSync('wrangler.jsonc'));
create('.dev.vars', 'SWAP_HMAC_SECRET=' + randomBytes(32).toString('hex') + '\n');

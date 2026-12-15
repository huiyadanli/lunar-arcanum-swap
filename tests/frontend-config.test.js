import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'vite';

// 让 Vite 实际替换构建变量，不写 dist，也不触发发布包的 zip 插件。
async function frontendConfig(mode) {
  const [{ output }] = await build({
    configFile: false,
    mode,
    logLevel: 'error',
    define: {
      'import.meta.env.VITE_API_MODE': '"online"',
      'import.meta.env.VITE_API_BASE_URL': '"https://stale.example/api/v1"',
    },
    build: {
      write: false,
      lib: { entry: 'src/config.js', formats: ['es'] },
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64');
  return import(url);
}

test('默认构建与 online 使用生产 Worker，忽略托管平台残留的旧网关变量', async () => {
  for (const mode of ['production', 'online']) {
    const config = await frontendConfig(mode);
    assert.equal(config.ONLINE_BACKEND, true);
    assert.equal(config.CLOUDBASE_BACKEND, false);
    assert.equal(config.API_BASE_URL, 'https://lunar.bettergi.com/api/v1');
  }
});

test('默认开发不连接后端，本机 Worker 和腾讯云需要显式选择', async () => {
  const dev = await frontendConfig('development');
  assert.equal(dev.ONLINE_BACKEND, false);
  assert.equal(dev.API_BASE_URL, '');
  const worker = await frontendConfig('worker');
  assert.equal(worker.ONLINE_BACKEND, true);
  assert.equal(worker.CLOUDBASE_BACKEND, false);
  assert.equal(worker.API_BASE_URL, 'http://127.0.0.1:8787/api/v1');
  const cloudbase = await frontendConfig('cloudbase');
  assert.equal(cloudbase.ONLINE_BACKEND, true);
  assert.equal(cloudbase.CLOUDBASE_BACKEND, true);
  assert.match(cloudbase.API_BASE_URL, /^https:\/\/.+\.tcloudbase\.com\/api\/v1$/);
});

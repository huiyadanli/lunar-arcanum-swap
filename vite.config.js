import { resolve } from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import { zipDirectory } from './scripts/zip-dir.mjs';

// 构建完成后把 dist 同步打成 zip（output/dist.zip；online 模式为 output/dist-online.zip）。
// Worker 自带静态资源的发布包仍使用 dist-cf.zip，与 Vercel 和腾讯云的产物分开。
function zipDist() {
  let config;
  return {
    name: 'zip-dist',
    apply: 'build',
    configResolved(resolved) {
      config = resolved;
    },
    closeBundle() {
      const outDir = resolve(config.root, config.build.outDir);
      const workerSite = outDir === resolve(config.root, 'output/site-cf');
      const suffix = workerSite ? '-cf' : config.mode === 'production' ? '' : `-${config.mode}`;
      const target = resolve(config.root, 'output', `dist${suffix}.zip`);
      const count = zipDirectory(outDir, target);
      config.logger.info(`zip: ${count} files -> ${target}`);
    },
  };
}

// 只为 dev:online 代理 API，生产 Worker 无需放开 localhost 来源。
function onlineProxy(mode) {
  const { VITE_WORKER_API_BASE_URL } = loadEnv(mode, process.cwd(), 'VITE_');
  const target = new URL(VITE_WORKER_API_BASE_URL);
  return {
    '^/api/v1/': {
      target: target.origin,
      changeOrigin: true,
      headers: { origin: target.origin },
      rewrite: path => path.replace(/^\/api\/v1/, target.pathname.replace(/\/$/, '')),
    },
  };
}

export default defineConfig(({ mode, command, isPreview }) => ({
  server: mode === 'online' && command === 'serve' && !isPreview
    ? { proxy: onlineProxy(mode) }
    : {},
  // 使用相对资源路径，同一份 dist 可以部署到域名根目录或任意子目录。
  base: './',
  build: {
    // 卡图保持为独立文件，避免小图内联后增大首屏 JavaScript。
    assetsInlineLimit: 0,
  },
  plugins: [zipDist()],
}));

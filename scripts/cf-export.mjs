// 只生成 SELECT。用管理员 CLI 读取 public 和 swap_private，避免给客户端开放新 RPC。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import resources from '../backend/runtime-resources.json' with { type: 'json' };

export const tables = {
  accounts: 'id',
  players: 'account_id',
  listings: 'id',
  matches: 'id',
  pair_blocks: 'account_a,account_b',
  feedback: 'id',
  request_records: 'account_id,request_key',
  credit_events: 'account_id,event_id',
  admin_accounts: 'account_id',
};
const source = (table) =>
  (['credit_events', 'admin_accounts'].includes(table) ? 'swap_private.' : 'public.') + table;
const digest = (text) => createHash('md5').update(text).digest('hex');

// 前后两次都在单条 SQL 的一致性快照内生成清单，同时核对中间实际接收的分页内容。
// MD5 在这里仅用于检测漏页或快照漂移，文件归档另外使用 SHA-256。
const manifest =
  'SELECT json_build_object(' +
  Object.entries(tables)
    .map(
      ([t, order]) =>
        `'${t}',(SELECT json_build_array(count(*),md5(coalesce(string_agg(md5(to_jsonb(r)::text),'' ORDER BY ${order}),''))) FROM ${source(t)} r)`,
    )
    .join(',') +
  ')::text AS snapshot';

export async function snapshot(query, envId, pageSize = 100, parallelism = 1) {
  const before = JSON.parse((await query(manifest))[0]);
  const data = {};
  const tasks = [];
  for (const [t, order] of Object.entries(tables)) {
    const [count, expected] = before[t];
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('表行数异常 ' + t);
    const size = Math.min(pageSize, { matches: 1200, listings: 2500, request_records: 700 }[t] || 5000);
    data[t] = new Array(count);
    for (let offset = 0; offset < count; offset += size) {
      tasks.push(async () => {
        const rows = await query(
          `SELECT to_jsonb(r)::text AS payload FROM ${source(t)} r ORDER BY ${order} LIMIT ${size} OFFSET ${offset}`,
        );
        if (rows.length !== Math.min(count - offset, size))
          throw new Error('分页缺失或行数变化 ' + t + ' ' + offset + ' ' + rows.length);
        for (let i = 0; i < rows.length; i++) data[t][offset + i] = rows[i];
      });
    }
  }
  await Promise.all(
    Array.from({ length: parallelism }, async () => {
      while (tasks.length) await tasks.shift()();
    }),
  );
  for (const t of Object.keys(tables)) {
    if (digest(data[t].map(digest).join('')) !== before[t][1]) throw new Error('导出不完整或源表变化 ' + t);
    data[t] = data[t].map((row) => JSON.parse(row));
  }
  const after = JSON.parse((await query(manifest))[0]);
  for (const t of Object.keys(tables)) {
    if (JSON.stringify(after[t]) !== JSON.stringify(before[t]))
      throw new Error('导出期间存在写入，请冻结后重试 ' + t);
  }
  return {
    version: 1,
    envId,
    exportedAt: new Date().toISOString(),
    counts: Object.fromEntries(Object.keys(tables).map((t) => [t, data[t].length])),
    sha256: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    data,
  };
}

export function cliRows(raw) {
  const lines = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
  const start = lines.search(/^\s*\{/m);
  if (start < 0) throw new Error('CLI 未返回 JSON，请检查登录和权限');
  const parsed = JSON.parse(lines.slice(start, lines.lastIndexOf('}') + 1));
  const result = parsed.data ?? parsed.result ?? parsed;
  if (!Array.isArray(result.Rows)) throw new Error('无法识别 CLI 响应');
  return result.Rows.map((row) => {
    const value = (typeof row === 'string' ? JSON.parse(row) : row)[0];
    if (typeof value !== 'string') throw new Error('缺少导出字段');
    return value;
  });
}
async function main() {
  const envId = process.argv[2];
  if (envId !== resources.envId) throw new Error('请显式指定 backend/runtime-resources.json 中的源环境 ID');
  const cli = process.env.PATH.split(delimiter)
    .map((p) => resolve(p, '../@cloudbase/cli/bin/tcb'))
    .find((p) => existsSync(p));
  if (!cli) throw new Error('请使用文档中的 npm exec --package=@cloudbase/cli@3.9.2 命令运行');
  const execute = promisify(execFile);
  const result = await snapshot(
    async (query) => {
      const args = [cli, 'db', 'execute', '-e', envId, '--sql', query, '--json'];
      try {
        return cliRows(
          (
            await execute(process.execPath, args, {
              encoding: 'utf8',
              windowsHide: true,
              timeout: 120000,
              maxBuffer: 16 * 1024 * 1024,
              stdio: ['ignore', 'pipe', 'pipe'],
            })
          ).stdout,
        );
      } catch {
        throw new Error('CloudBase 只读导出失败，请检查 tcb 登录、管理员权限和 3.9.2 版本。已隐藏返回内容。');
      }
    },
    envId,
    5000,
    4,
  );
  const folder = '.secrets/cf-' + Date.now();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(folder + '/snapshot.json', JSON.stringify(result), { flag: 'wx', mode: 0o600 });
  console.log(folder, result.counts, result.sha256);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

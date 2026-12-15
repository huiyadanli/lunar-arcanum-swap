# 2026-12-13 生产切换记录

[独立站](https://lunar.bettergi.com/) 和 [API 健康检查](https://lunar.bettergi.com/health) 已上线。Worker 为 `lunar-arcanum-swap`，绑定 APAC 的 `lunar-swap` D1，Cron 每分钟运行。当前生产配置在 `wrangler.production.local.jsonc`，签名密钥和新管理口令在 `.secrets/cf-worker.json`。这些文件均不提交 Git，需单独安全备份。

## 实际迁移范围

| 核验项 | 切换时结果 |
|---|---:|
| 旧账号 | 40,110 |
| 未导入的空 UID 账号 | 24,231 |
| 保留的 Toy 账号 | 14,861 |
| 保留的已填 UID 匿名账号 | 1,018 |
| D1 账号与资料 | 各 15,879 |
| 等待需求 / 当时符合匹配条件 | 2,824 / 1,669 |
| 全部需求 / 全部交换 / 未结算交换 | 14,484 / 16,404 / 223 |
| 信用流水 / 配对屏蔽 / 反馈 | 37,640 / 13,252 / 1 |
| 导入时的限时重试记录 | 1,772 |
| 空 UID / 外键错误 | 0 / 0 |

按账号保留，不合并重复 UID。较早且已不能申诉的交换以双方各自的历史保存，后台按 A 方去重。原始业务快照保存在本机 `.secrets/cf-1797105406758/snapshot.json`。正式导入文件为同目录 `uid.sql`，切勿重放至已运行的数据库。正式导入使用前两版结构，导入后再应用第三版匹配索引。Wrangler 报告导入本身写入 84,075 行，建表、后续索引和运行用量另计。当前脚本在新环境默认先应用全部结构，演练写入量会略有差异。

源端前后内容摘要一致，已在内存 SQLite 还原并逐行比对。远端核对九类记录数量、8,717 个归档页、导入摘要及外键。验证过首页、HTTPS、访客会话续期、跨域预检、管理员汇总和定时清理。后续交易和过期清理会改变计数。

## 客户端与日常发布

- 切换后已进一步[优化账号创建](2026-12-13-cloudflare-optimization.md)，新访客首次发布前不建数据库账号。旧匿名用户必须持有原前端来源的有效旧会话才可迁移身份。不同域名无法直接读取旧存储。保留 CloudBase Auth 供验证，不再依赖它给新访客注册。
- 在原 B 站 Toy 更新 `output/dist-cf.zip` 后才能接入新后端和读取原 Toy 凭据。独立站无法代替 Toy 读取云存储。切换时允许的附加来源包括 `https://www.bilibili.com`、`https://bilibilitoy.com`、`https://las.bettergi.com`。不同子域需核对真实来源后添加。未更改原 Toy 发布版本或其他域名的前端。
- 2026-12-14 补充了 Luna 的 iframe 来源 `https://www.bilibilitoy.com`。线上会话预检从 403 恢复为 204，临时会话和状态查询均返回 200。重建环境时按[部署指南](../cloudflare-deployment.md)配置来源。
- 后台从独立站使用 `SWAP_ADMIN_TOKEN`，不要将口令写入前端、日志或聊天。已保留原 HMAC 用于旧凭据，旧管理员口令未复用。
- 更新代码后执行 `npm test`、`npm run cf:preview` 和 `npm run cf:deploy`。涉及结构更新时先按[部署指南](../cloudflare-deployment.md)审查并应用待执行的数据库迁移。发布后检查 `/health` 返回 `ok=true` 和 `maintenance=false`。

## 旧服务与回退

旧云函数与数据库保留。暂停了 `service_role` 对下列三项业务 RPC 的执行权限，并解除了 `swap-maintenance` 的 `every-minute` 定时触发。旧前端继续访问旧接口会失败。原代码备份在分支 `codex/backup-cloudbase-54395c4` 和 `output/backups/cloudbase-54395c4.zip`。

只有在确定回退时才执行以下操作。先将新 Worker 的 `SWAP_MAINTENANCE_MODE` 设为字符串 `"true"` 并部署，确认维护模式生效，备份 D1，核对切换后的新增数据。新交易不会自动回写 PostgreSQL。先对齐需要恢复的业务数据，再在原 CloudBase PostgreSQL 恢复授权。

```sql
GRANT EXECUTE ON FUNCTION
  public.swap_dispatch(text,text,jsonb,text,text,text,text[]),
  public.swap_bili_session(text,text,text,text[]),
  public.swap_maintenance()
TO service_role;
```

按仓库 `cloudbaserc.json` 的原配置为 `swap-maintenance` 恢复 timer 类型的 `every-minute` 触发器，表达式为 `0 * * * * * *`。恢复旧版前端与 Toy 版本，验证旧账号和定时任务。避免两个后端同时接受业务写入。

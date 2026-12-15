# 月谕圣牌交换站 · Cloudflare 部署与迁移

**当前生产站 [lunar.bettergi.com](https://lunar.bettergi.com/) 已完成切换。** 查看[正式迁移记录](operations/2026-12-13-cloudflare-cutover.md)。后续发布在仓库根目录运行 `npm run cf:deploy` 即可，不要重新执行首次导入流程。下文的建库步骤仅适用于新环境。

以下 PowerShell 命令在仓库根目录执行。使用 Node.js 24，随项目安装的 Wrangler 4.173.1 至少需要 Node.js 22.19。默认把独立站和 `/api/v1` 放在同一域名，B 站 Toy 单独上传前端 ZIP。运行服务只用 Workers、D1、Cron Triggers。旧匿名账号过渡期间会联系原 CloudBase Auth。

**保留老玩家时选择 `--legacy`。先演练，正式导出前停止旧站写入。不要对正式库执行模拟数据测试。** 腾讯云回退使用独立的 `.env.cloudbase`、`npm run dev:cloudbase` 和 `npm run build:cloudbase`。

Vercel 运行 `npm run build` 并发布 `dist/`。该命令和 `npm run build:online` 默认使用 `.env` 中的 `VITE_WORKER_API_BASE_URL`，无需本机 Wrangler 配置。旧的 `VITE_API_BASE_URL` 和 `VITE_API_MODE` 不再生效。迁移站保留 `VITE_LEGACY_API_BASE_URL` 作为原浏览器存储标识，新站点将其设为空。独立域名要加入 Worker 的 `SWAP_CORS_ORIGINS`。

## 1. 本机体验，可跳过

```powershell
npm ci
npm run cf:init
npm run cf:db
npm run test:cf
npm run cf:check
npm run cf:dev
```

保持第一个窗口运行，在第二个窗口执行 `npm run dev:worker`，打开 `http://127.0.0.1:5173/`。Worker 位于 `http://127.0.0.1:8787`。用普通窗口和无痕窗口模拟两个独立账号。若 Vite 使用其他端口，补充 `wrangler.local.jsonc` 的 `SWAP_CORS_ORIGINS` 后重启 Worker。

```powershell
Invoke-RestMethod 'http://127.0.0.1:8787/health'
Invoke-RestMethod 'http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*'
```

`cf:init` 只在文件不存在时生成 `wrangler.local.jsonc` 和 `.dev.vars`。本地随机密钥只用于开发。`cf:check` 只打包，不上传。`__scheduled` 仅限本地 Wrangler 测试。`npm run dev` 继续使用模拟后端。

## 2. 在 Cloudflare 准备 D1 和域名

在 Cloudflare 的域名列表中确认目标域名已激活，Worker 和域名应属于同一个账号。准备一个没有现有服务或 CNAME 的子域名，例如 `swap.example.com`。不要提前将旧站的主机名覆盖。Wrangler 的 [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) 会在部署时配置 DNS 和证书。

```powershell
npx wrangler login
npx wrangler whoami
npx wrangler d1 create lunar-swap --location apac --update-config=false
```

如果有多个账号，先在当前窗口设置 `$env:CLOUDFLARE_ACCOUNT_ID = '目标账号ID'`。把创建结果中的 `database_id` 填到下方。`apac` 是位置偏好，不保证具体城市。若已有专用空库，用 `npx wrangler d1 list` 找 ID，省略创建命令。确认新 Worker 名称 `lunar-arcanum-swap` 未被其他项目使用。

```powershell
$domain = 'swap.example.com'
$dbId = '替换为 D1 database_id'
$cfg = 'wrangler.production.local.jsonc'
npm run cf:prepare -- --domain $domain --id $dbId --legacy --origins "https://www.bilibili.com,https://www.bilibilitoy.com,https://bilibilitoy.com"
npm run cf:preview
```

- `--legacy` 从本机 `.secrets/backend.runtime.json` 读取旧环境 ID、登录公钥、UP 主 mid 和原 `SWAP_HMAC_SECRET`。该文件中的服务端 API Key 和签票私钥不会进入 Worker。**要核对本机 HMAC 与线上实际值一致**，否则旧 Toy 凭据、OpenID 哈希和重试指纹会失配。此模式默认维护中。
- **只建新站且明确不保留旧数据**时，用 `--empty` 替换 `--legacy`，自动创建独立随机密钥，跳过第 3 节和第 4 节的数据导入，仍要执行远端建表。不要把空库版上传到正在使用旧凭据的 Toy。
- `--origins` 接受逗号分隔的 HTTPS 前端来源，写实际的 Origin（协议和主机，必要时含端口），不带路径、末尾斜杠或通配符。只部署同域独立站可省略。
- [月谕圣牌 Toy](https://www.bilibili.com/toy/luna/index.html) 的外层页面在 `www.bilibili.com`，发起 API 请求的 iframe 在 `www.bilibilitoy.com`。`https://bilibilitoy.com` 不涵盖带 `www` 的子域。已有部署请在 `wrangler.production.local.jsonc` 的 `vars.SWAP_CORS_ORIGINS` 中保留原有来源并补齐 iframe 来源，然后运行 `npm run cf:deploy`。
- 如需只部署接口，加 `--api-only`，用 `--origins https://旧前端域名,https://其他前端域名` 允许旧站访问。`--name`、`--database` 可以指定其他 Worker 名、D1 库名。建议迁移时在原独立站域名发布新前端，以保留浏览器存储。
- 配置生成到 `wrangler.production.local.jsonc`，使用标准 JSON 编辑。密钥单独保存在 `.secrets/cf-worker.json`，请离线加密备份。生成器拒绝覆盖这两个文件。**永远不要把生产密钥放在 VITE_ 变量或提交到 Git。**
- `cf:preview` 在本机打包前端和 Worker 并执行 `--dry-run`，不绑定域名。`npm run cf:build` 读取本机 Wrangler 配置的域名，用标准生产模式生成 `output/site-cf/` 和 `output/dist-cf.zip`。默认由 [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/) 托管同域独立站。每次修改域名都要重新构建并更新 Toy 包。

## 3. 旧库导出和本地演练

源环境来自 `backend/runtime-resources.json`，导出工具只接受这个 ID。需要能读取业务表和 `swap_private` 的 CloudBase 管理员。不要把密钥或快照粘贴到聊天或公共工单。导出含 UID、历史交换、反馈、凭据哈希等敏感数据。先确认目标区域、访问权限、隐私告知与数据迁移安排。

建议先在业务空闲时试跑本节，确认规模、耗时和工具权限。**正式切换时，先在 CloudBase 控制台停用旧 `/api/v1` 网关的业务访问，暂停 `swap-maintenance` 的 `every-minute` 触发器，等待在途请求结束。保留原认证服务、旧云函数和数据库。** 旧页面轮询、旧 Toy 安装包和管理请求也不能继续往旧库写入。重新导出一个正式批次，不使用之前演练的快照。

```powershell
$source = (Get-Content -Raw -Encoding utf8 backend/runtime-resources.json | ConvertFrom-Json).envId
npm exec --yes --package=@cloudbase/cli@3.9.2 -- tcb login
npm exec --yes --package=@cloudbase/cli@3.9.2 -- node scripts/cf-export.mjs $source
```

已登录可跳过 `tcb login`。脚本只生成 SELECT。它在分页导出前后比对每张表的行数和内容摘要，并检查实际收到的分页。任一校验失败都应先查清原因再重跑。成功后输出 `.secrets/cf-数字`、表行数和 SHA-256。用实际批次目录替换下方变量，务必保持同一窗口。

```powershell
$batch = '.secrets/cf-替换为实际数字'
npm run cf:migrate -- $batch --test
if ($LASTEXITCODE) { throw '转换失败，停止迁移' }
```

检查每条命令成功再继续。`cf:migrate` 校验源快照、外键、预留、信用和管理员类型，按非空 UID 保留账号，不按 UID 合并。双方均已结算且超过 48 小时、已过期、没有反馈或重放引用的交换可以归档。归档保留双方的历史，屏蔽关系及信用仍参与匹配和结算。脚本在内存 SQLite 中逐行比对后生成 `uid.sql` 和 `uid-verify.sql`，禁止覆盖。`--test` 还会在临时 D1 演练写入、历史读取和定时维护。请根据实际写入及账号当日剩余额度安排切换。

| 导入的原表 | 保留内容 |
|---|---|
| `accounts`、`players` | 原账号 ID、旧认证映射、凭据哈希、UID、区服、信用、处罚和额度 |
| `listings`、`matches` | 已关闭和等待需求、版本、预留、双方快照、确认记录、揭示时间、截止时间 |
| `pair_blocks`、`feedback` | 屏蔽关系、举报与申诉 |
| `request_records` | 幂等键、指纹和原过期时间，重放时重新检查 UID 可见性 |
| `swap_private.credit_events`、`swap_private.admin_accounts` | 信用流水和 B 站管理员名单 |

时间转换为 UTC 毫秒，同毫秒的记录用 ID 排序。原始快照保留原时间精度。旧版已停用的 `rate_limits`、COS 唤醒索引、平台登录令牌、PG 函数和角色不导入。D1 以现有截止时间重新调度。Box 图片和本地收藏不在业务库中。

## 4. 正式导入和发布

先确认 `npx wrangler whoami` 和 `$cfg` 的库名、ID、域名都正确。目标必须为该项目专用的新库，尚未对外提供服务。执行 [D1 建表和导入](https://developers.cloudflare.com/d1/cli-commands/)。

```powershell
npx wrangler d1 migrations apply DB --remote -c $cfg
if ($LASTEXITCODE) { throw '远端建表失败' }
```

只有旧库迁移需要下面两条命令。`--remote` 会写入真实 D1，导入前确保正式批次已在本地核验。

```powershell
npx wrangler d1 execute DB --remote -c $cfg --file "$batch/uid.sql"
if ($LASTEXITCODE) { throw '导入失败，保持维护状态' }
npm run cf:migrate -- $batch --verify-remote
if ($LASTEXITCODE) { throw '数据未核对通过，保持维护状态' }
```

验证工具只读目标库，在开放服务前核对九类业务记录（含归档）、空 UID 数、归档页数、导入记录中的源摘要和外键错误。它没有逐字节读回远端数据。开放后定时任务会清理过期记录，数量会自然变化。SQL 开头有非空保护，请勿移除。不要覆盖已有业务。

核验成功后，把 `wrangler.production.local.jsonc` 中的 `SWAP_MAINTENANCE_MODE` 从字符串 `"true"` 改成 `"false"`。迁移模式未找到 `import_log` 时会拒绝开新会话。空库模式无需改此值。

```powershell
npm run cf:preview
if ($LASTEXITCODE) { throw '预演未通过' }
npm run cf:deploy
if ($LASTEXITCODE) { throw '发布失败' }
Invoke-RestMethod "https://$domain/health"
Invoke-RestMethod "https://$domain/api/v1/config"
```

期望 `ok=true`、`maintenance=false`、`auth=cf`。若使用 Toy，把 `output/dist-cf.zip` 发布到原 Toy，核对实际运行来源和请求域名。确认旧 API 仍停止写入。

1. 用原浏览器和原 Toy 各登录一次，核对账号 ID、历史、等待需求、占用、额度和管理员名单。用专用测试账号验证同服交换、查看 UID、完成确认和跨服隔离。
2. 检查 Workers 的触发器和日志。[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) 每分钟运行，变更可能需要约 15 分钟传播。确认过期交换得到处理，后台的逾期数能够下降。
3. 后续发布直接运行 `npm run cf:deploy`。有新建表迁移时先审查 SQL，再执行 `npx wrangler d1 migrations apply DB --remote -c $cfg`。**不要重新导入旧快照。**

## 5. 账号、权限和回退

访客只取得签名会话和可续期的本机凭据。尚未注册时，填写的 UID 是当前浏览器、当前账号下的本地草稿。清空本机存储或换设备后需要重填。首次发布将 UID 和需求一起发给服务端，服务端重新校验 UID 和区服，账号、资料、需求及预留在同一事务中提交。已经注册的账号继续使用原资料，修改 UID 时由服务端校验。旧平台验证只用于同一来源且存在旧设备记录的匿名账号首次找回。

当前版本使用 `POST /api/v1/session?start=light` 合并启动。覆盖了交易页历史的启动请求使用 `start=1`，写请求可使用 `?sync=1` 获取轻量状态或 `?sync=full` 返回完整历史页。原始 `/session` 仍可用于凭据续期。自建客户端首次发布应在 `POST /api/v1/listings` 的 JSON 中提供 `uid`。未注册时单独调用 `PUT /me` 只校验资料并返回 `draft: true`。旧版页面若保存后看不到 UID，请刷新获取新版。

首次从前三版结构升级至 `0004_requests.sql` 时，先发布兼容两种重试表的新版 Worker，再应用迁移，防止旧清理任务继续读取 rowid。后续回退到早期 Worker 前必须保留按复合主键清理重试表的逻辑。详见[本次优化记录](operations/2026-12-13-cloudflare-optimization.md)。

- B 站用户凭原 Toy 云存储中的 `cred` 恢复原交换账号。与旧实现一样，新建 Toy 账号沿用客户端声明的渠道，不具备 B 站官方身份验签。OpenID 只做去重，游戏 UID 可以重复，二者都不能用于找回账号。若需要把 B 站专属额度作为强身份权益，需另接平台可验证的登录凭证。
- 匿名用户须在**仍持有有效旧会话的原浏览器、原前端来源**打开新版本。浏览器不同源无法共享旧存储。迁移桥会向原站 Auth 验证匿名身份，再按 `auth_user_id` 关联。更换前端域名、清除设备数据或旧会话丢失后，单凭 UID 无法找回。旧站网关可以停，过渡期间请保留 Auth 和安全域名。不持有旧会话的浏览器会按新用户注册。
- 过渡结束后，在 `$cfg` 中把 `LEGACY_ENV_ID` 和 `LEGACY_PUBLISHABLE_KEY` 都改为空字符串并重新发布，保留 `SWAP_LEGACY_STORAGE="true"`。此后不再请求旧 Auth。匿名长期凭据保存在本机，短期令牌只在内存，过期后使用凭据续期。
- B 站管理员名单沿用 `admin_accounts`。匿名管理密码入口默认关闭，旧 scrypt 哈希不通用。如需开启，在 `.secrets/cf-worker.json` 添加 `SWAP_ADMIN_TOKEN`，用密码管理器生成至少 32 位随机值，再部署。后台密码框填该值。服务端限制每个 IP 五分钟内最多五次失败。建议为公开的会话创建和写接口配置适合访问量的限流。
- 数据库使用 [D1 batch 事务](https://developers.cloudflare.com/d1/worker-api/d1-database/) 和分区版本约束，冲突最多尝试五次。高并发时可能返回 `STATE_CHANGED`，应刷新后重试。每次维护最多处理 100 笔到期交换和 50 个信用恢复，积压会顺延。请监控实际流量、CPU 时间、错误率、D1 读写量和国内可用性。
- 旧代码备份为本地分支 `codex/backup-cloudbase-54395c4` 和 `output/backups/cloudbase-54395c4.zip`。ZIP 只含 Git 源码，不含生产数据、密钥或运行产物。密钥、正式快照及发布配置请另行安全备份。
- **D1 尚无新增写入时**，先关闭 CF 接口和定时维护，再恢复旧站前端、Toy 包、网关及原定时器。**D1 已有新写入时**，先将 `SWAP_MAINTENANCE_MODE` 改为 `"true"` 并发布，保留 D1 备份并核对差异。工具只支持 PG 向 D1 单向迁移，不会把切换后的交易自动回写。不要同时开放两个库。

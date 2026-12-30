# agefans-danmaku Worker

弹幕接口的共享缓存代理：AppId/AppSecret 只存在 Worker 的 secret 中，所有客户端请求先查 D1 缓存（gzip 压缩存为 BLOB），未命中才穿透 dandanplay。

- 生产域名：`https://agefans-ddp-danmaku.plana.love`（自定义域名）；`*.workers.dev` 已在配置中关闭，只保留这一个入口
- 日额度：按功能组分别计数（comment / search / bangumi 各 2400 次/天，东八区切天），与 dandanplay 后台统计口径对应
- IP 限流：30 次/分钟
- 异常流量封禁（双窗口，参考 OpenAI 滚动额度思路）：单 IP 上游调用（缓存未命中）**5 小时滚动达 60 次**仅限流 429；**每日达 120 次**进封禁流程——首次封 1 天（自动到期），封禁过期后再次触发则永久封禁。封禁记录在 `blocked` 表（`offense_count`、`expires_at`），每日计数在 `ip_usage` 表，5 小时窗口时间戳在 `ip_call` 表
- 限额倍率：双窗口实际限额 = 基础值 × secret `QUOTA_MULTIPLIER`（可选，未设置或非法时按 1 处理）。高峰期可在网页上直接改值（Workers & Pages → `agefans-danmaku` → Settings → Variables and Secrets），即时生效、无需重新部署，不占 KV/D1 额度
- 请求日志：API 调用（`/api/` 路径）在响应确定后写入 D1 `reqlog` 表：IP、路径、时间、响应码、查询参数、UA/Referer/Origin（均截断 200 字符），被拒请求（403/405/429/404）同样记录；`/`、favicon 等噪音不记录；`blocked` 表存封禁 IP，命中直接 403
- 定时清理：Cron 每日 04:00 UTC 运行 `scheduled()`，缓存过期即删，`quota`/`ip_usage`/`reqlog`/`ip_call` 保留一周，`blocked` 封禁记录长期保留
- Observability：Workers Logs 已开启并持久化，可用 `cf observability tail --worker agefans-danmaku` 实时查看

## 部署步骤

```bash
cd danmaku-worker
pnpm install

# 1. 登录 Cloudflare
npx cf auth login

# 2. 创建 D1 数据库（名称需与 cloudflare.config.ts 的 DB 绑定一致），记下输出的 database_id
npx cf d1 create --name agefans-danmaku

# 3. 应用表结构迁移（migrations 命令只认 database_id，用上面输出的 ID）
npx cf d1 migrations apply <database_id>

# 4. 部署（首次），Worker 存在后才能配 secret
pnpm run deploy

# 5. 配置 dandanplay 凭证，配置后再部署一次生效
npx cf workers secrets update DDP_APP_ID --worker agefans-danmaku --type secret_text --text <AppId>
npx cf workers secrets update DDP_APP_SECRET --worker agefans-danmaku --type secret_text --text <AppSecret>
pnpm run deploy
```

注意：本目录是根 workspace 的成员（见根 `pnpm-workspace.yaml`），锁文件在仓库根目录。

配置都在 `cloudflare.config.ts`：D1 数据库名、`DAILY_QUOTA`、IP 限流参数、secret `QUOTA_MULTIPLIER`（限额倍率）。其中 `bindings.text` 的值是写死在代码里的，改值要改代码后重新部署；只有 secret 可以在网页上改（`cf workers secrets update` 或 Settings 页）。客户端地址在 `src/player/plugins/danmaku/apis.ts` 的 `WORKER_BASE`，`meta.template` 里的 `@connect` 需同步。

## 缓存策略

| 路由                   | D1 cache key     | TTL |
| ---------------------- | ---------------- | --- |
| `/api/v2/comment/:id`  | `c:{id}?{query}` | 24h |
| `/api/v2/search/anime` | `s:{keyword}`    | 24h |
| `/api/v2/bangumi/:id`  | `b:{id}`         | 12h |

缓存值以 gzip 压缩存为 BLOB，读取时解压；只缓存 `success !== false` 的响应，429（额度用尽/限流）不缓存。每日穿透计数存在 `quota` 表（`grp` + `day` 主键），D1 原子 upsert 自增，无竞态、无单 Key 限流。过期行由读取时 `expires_at` 过滤，不主动删除。

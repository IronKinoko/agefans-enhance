# agefans-danmaku Worker

弹幕接口的共享缓存代理：AppId/AppSecret 只存在 Worker 的 secret 中，所有客户端请求先查 KV 缓存，未命中才穿透 dandanplay。

- 生产域名：`https://agefans-ddp-danmaku.plana.love`（自定义域名），另有 `*.workers.dev` 备用
- 日额度：按功能组分别计数（comment / search / bangumi 各 2400 次/天，东八区切天），与 dandanplay 后台统计口径对应
- IP 限流：60 次/分钟

## 部署步骤

```bash
cd danmaku-worker
pnpm install

# 1. 登录 Cloudflare
npx cf auth login

# 2. 创建 KV namespace，把输出的 id 填进 cloudflare.config.ts 的 CACHE 绑定
# 注意 title 账号内唯一，若已存在同名 namespace 用 cf kv namespaces list 查 id 即可
npx cf kv namespaces create --title CACHE

# 3. 部署（首次），Worker 存在后才能配 secret
pnpm run deploy

# 4. 配置 dandanplay 凭证，配置后再部署一次生效
npx cf workers secrets update DDP_APP_ID --worker agefans-danmaku --type secret_text --text <AppId>
npx cf workers secrets update DDP_APP_SECRET --worker agefans-danmaku --type secret_text --text <AppSecret>
pnpm run deploy
```

注意：本目录是根 workspace 的成员（见根 `pnpm-workspace.yaml`），锁文件在仓库根目录。

配置都在 `cloudflare.config.ts`：KV id、`DAILY_QUOTA`、IP 限流参数。客户端地址在 `src/player/plugins/danmaku/apis.ts` 的 `WORKER_BASE`，`meta.template` 里的 `@connect` 需同步。

## 缓存策略

| 路由                   | KV key           | TTL |
| ---------------------- | ---------------- | --- |
| `/api/v2/comment/:id`  | `c:{id}?{query}` | 24h |
| `/api/v2/search/anime` | `s:{keyword}`    | 24h |
| `/api/v2/bangumi/:id`  | `b:{id}`         | 12h |

只缓存 `success !== false` 的响应；429（额度用尽/限流）不缓存。每日穿透计数存在 `quota:{组}:{yyyy-MM-dd}`，48 小时后自动过期。

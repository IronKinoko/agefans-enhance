export interface Env {
  DB: D1Database
  AGEFANS_LIMITER: RateLimit
  DDP_APP_ID: string
  DDP_APP_SECRET: string
  UPSTREAM: string
  DAILY_QUOTA: string
  QUOTA_MULTIPLIER?: string
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
    },
  })

const fail = (message: string, status: number) =>
  json({ errorCode: status, success: false, errorMessage: message }, status)

// 把剩余秒数格式化为"X 分钟 / X 小时 Y 分钟"
function formatWait(seconds: number): string {
  if (seconds <= 0) return '现在'
  const min = Math.ceil(seconds / 60)
  if (min < 60) return `${min} 分钟`
  const hr = Math.floor(min / 60)
  const rm = min % 60
  return rm > 0 ? `${hr} 小时 ${rm} 分钟` : `${hr} 小时`
}

// 封禁提示：区分永久封禁与限时封禁（给出解除时间）
function banMessage(expiresAt: number | null): string {
  if (expiresAt === null) return '该 IP 已被永久封禁'
  const wait = expiresAt - Math.floor(Date.now() / 1000)
  return `该 IP 已被封禁，${formatWait(wait)} 后解除`
}

const gzip = async (text: string): Promise<ArrayBuffer> => {
  const cs = new CompressionStream('gzip')
  const writer = cs.writable.getWriter()
  writer.write(new TextEncoder().encode(text))
  writer.close()
  return new Response(cs.readable).arrayBuffer()
}

// D1 在不同运行时可能把 BLOB 返回为 ArrayBuffer / TypedArray / 普通数字数组，统一归一化为 Uint8Array
const toBytes = (v: unknown): Uint8Array => {
  if (v instanceof Uint8Array) return v
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  if (ArrayBuffer.isView(v))
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
  if (Array.isArray(v)) return new Uint8Array(v)
  throw new TypeError(
    `cache blob unexpected: ${Object.prototype.toString.call(v)}`
  )
}

const gunzip = async (bytes: Uint8Array): Promise<string> => {
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  writer.write(bytes)
  writer.close()
  return new Response(ds.readable).text()
}

// 按 dandanplay 的功能组分别计数，与后台统计口径一一对应
// D1 单写者原子 upsert：无竞态、无单 Key 限流，WHERE used < limit 保证不超发
async function consumeQuota(env: Env, group: string): Promise<boolean> {
  // 按东八区切天，与 dandanplay 的计数口径对齐
  const today = new Date(Date.now() + 8 * 3600 * 1000)
    .toISOString()
    .slice(0, 10)
  const limit = Number(env.DAILY_QUOTA) || 2300
  const row = await env.DB.prepare(
    `INSERT INTO quota(grp, day, used) VALUES(?1, ?2, 1)
       ON CONFLICT(grp, day) DO UPDATE SET used = used + 1
       WHERE used < ?3
       RETURNING used`
  )
    .bind(group, today, limit)
    .first<{ used: number }>()
  return row !== null
}

// 单 IP 双窗口限额（参考 OpenAI 滚动额度思路）：
// 5 小时滚动 60 次，超出仅限流；每日 120 次，超出进封禁流程
// 实际限额 = 基础值 × 倍率；倍率是 secret（QUOTA_MULTIPLIER），高峰期可在网页上直接改，无需重新部署
const IP_FIVE_HOUR_LIMIT = 60
const IP_FIVE_HOUR_SECONDS = 5 * 3600
const IP_DAILY_LIMIT = 120

// 未设置或非法时按 1 处理
function getLimitMultiplier(env: Env): number {
  const n = Number(env.QUOTA_MULTIPLIER)
  return Number.isFinite(n) && n > 0 ? n : 1
}

// 只读检查双窗口限额：'ok' 放行，'throttle' 限流（附恢复时间），'ban' 封禁
async function checkIpLimits(
  env: Env,
  ip: string,
  mult: number
): Promise<{ state: 'ok' | 'throttle' | 'ban'; retryAt?: number }> {
  const now = Math.floor(Date.now() / 1000)
  const today = new Date(Date.now() + 8 * 3600 * 1000)
    .toISOString()
    .slice(0, 10)
  const dailyLimit = IP_DAILY_LIMIT * mult
  const fiveHourLimit = IP_FIVE_HOUR_LIMIT * mult

  const daily = await env.DB.prepare(
    'SELECT cnt FROM ip_usage WHERE ip = ?1 AND day = ?2'
  )
    .bind(ip, today)
    .first<{ cnt: number }>()
  if ((daily?.cnt ?? 0) >= dailyLimit) return { state: 'ban' }

  const win = await env.DB.prepare(
    'SELECT COUNT(*) AS c, MIN(ts) AS min_ts FROM ip_call WHERE ip = ?1 AND ts >= ?2'
  )
    .bind(ip, now - IP_FIVE_HOUR_SECONDS)
    .first<{ c: number; min_ts: number | null }>()
  if ((win?.c ?? 0) >= fiveHourLimit) {
    // 窗口内最早一次调用满 5 小时后释放名额，即恢复时间
    return {
      state: 'throttle',
      retryAt: (win?.min_ts ?? now) + IP_FIVE_HOUR_SECONDS,
    }
  }

  return { state: 'ok' }
}

// 记录一次上游调用：累加当日计数 + 写入时间戳（供 5 小时滚动窗口），并清理过期记录
async function recordUpstreamCall(env: Env, ip: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  const today = new Date(Date.now() + 8 * 3600 * 1000)
    .toISOString()
    .slice(0, 10)
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO ip_usage(ip, day, cnt) VALUES(?1, ?2, 1)
         ON CONFLICT(ip, day) DO UPDATE SET cnt = cnt + 1`
    ).bind(ip, today),
    env.DB.prepare('INSERT INTO ip_call(ip, ts) VALUES(?1, ?2)').bind(ip, now),
    env.DB.prepare('DELETE FROM ip_call WHERE ip = ?1 AND ts < ?2').bind(
      ip,
      now - 86400
    ),
  ])
}

// 封禁 IP：首次封 1 天（自动到期），封禁过期后再次触发则永久封禁。返回封禁到期时间（null=永久）
async function banIp(
  env: Env,
  ip: string,
  dailyLimit: number
): Promise<number | null> {
  const now = Math.floor(Date.now() / 1000)
  const existing = await env.DB.prepare(
    'SELECT offense_count, expires_at FROM blocked WHERE ip = ?1'
  )
    .bind(ip)
    .first<{ offense_count: number; expires_at: number | null }>()

  if (!existing) {
    const expiresAt = now + 86400
    await env.DB.prepare(
      'INSERT INTO blocked(ip, reason, created_at, offense_count, expires_at) VALUES(?1, ?2, ?3, 1, ?4)'
    )
      .bind(ip, `异常流量(${dailyLimit}次/天)`, now, expiresAt)
      .run()
    return expiresAt
  } else if (existing.expires_at !== null && existing.expires_at > now) {
    // 仍在封禁期内，不重复处理
    return existing.expires_at
  } else {
    // 封禁过期后再次触发 → 永久封禁
    await env.DB.prepare(
      'UPDATE blocked SET offense_count = offense_count + 1, expires_at = NULL WHERE ip = ?1'
    )
      .bind(ip)
      .run()
    return null
  }
}

async function callDandanplay(
  env: Env,
  group: string,
  path: string,
  params: URLSearchParams,
  ip: string
) {
  const mult = getLimitMultiplier(env)
  const { state, retryAt } = await checkIpLimits(env, ip, mult)
  if (state === 'ban') {
    const expiresAt = await banIp(env, ip, IP_DAILY_LIMIT * mult)
    return fail(banMessage(expiresAt), 403)
  }
  if (state === 'throttle') {
    const wait = (retryAt ?? 0) - Math.floor(Date.now() / 1000)
    return fail(
      `5 小时额度已用完（${Math.round(
        IP_FIVE_HOUR_LIMIT * mult
      )} 次），${formatWait(wait)} 后可恢复`,
      429
    )
  }

  if (!(await consumeQuota(env, group))) {
    return fail('今日弹幕额度已用完，请稍后再试', 429)
  }

  await recordUpstreamCall(env, ip)

  const upstream = new URL(env.UPSTREAM + path)
  params.forEach((value, key) => upstream.searchParams.set(key, value))

  const res = await fetch(upstream, {
    headers: {
      'X-AppId': env.DDP_APP_ID,
      'X-AppSecret': env.DDP_APP_SECRET,
    },
  })

  const text = await res.text()
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    // 上游返回非 JSON（网关错误页/空体），原样透传状态码与文本
    return new Response(text, {
      status: res.status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
      },
    })
  }
  return json(data, res.status)
}

async function cached(
  env: Env,
  cacheKey: string,
  ttl: number,
  load: () => Promise<Response>
) {
  const now = Math.floor(Date.now() / 1000)
  const row = await env.DB.prepare(
    `SELECT value FROM cache WHERE key = ?1 AND expires_at > ?2`
  )
    .bind(cacheKey, now)
    .first<{ value: ArrayBuffer }>()
  if (row) return json(JSON.parse(await gunzip(toBytes(row.value))))

  const res = await load()
  if (res.status === 200) {
    const text = await res.clone().text()
    try {
      const body = JSON.parse(text) as { success?: boolean }
      if (body.success !== false) {
        await env.DB.prepare(
          `INSERT OR REPLACE INTO cache(key, value, expires_at) VALUES(?1, ?2, ?3)`
        )
          .bind(cacheKey, await gzip(text), now + ttl)
          .run()
      }
    } catch {
      // 200 但非 JSON 的响应不缓存
    }
  }
  return res
}

// 日志字段截断，避免超长 header/查询串撑爆存储
const clip = (v: string | null): string | null => (v ? v.slice(0, 200) : null)

// 请求日志在响应确定后异步落库：状态码、查询参数与来源头便于按 IP/状态排查
const logRequest = (
  env: Env,
  request: Request,
  url: URL,
  ip: string,
  status: number
): Promise<void> =>
  env.DB.prepare(
    `INSERT INTO reqlog(ip, path, ts, status, query, ua, referer, origin)
     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
  )
    .bind(
      ip,
      url.pathname,
      Math.floor(Date.now() / 1000),
      status,
      clip(url.search.replace(/^\?/, '')),
      clip(request.headers.get('user-agent')),
      clip(request.headers.get('referer')),
      clip(request.headers.get('origin'))
    )
    .run()
    .then(() => undefined)

// 路由与限额检查；日志由 fetch 在拿到响应后统一记录
async function route(
  request: Request,
  env: Env,
  url: URL,
  ip: string
): Promise<Response> {
  const now = Math.floor(Date.now() / 1000)
  const blocked = await env.DB.prepare(
    'SELECT expires_at FROM blocked WHERE ip = ?1 AND (expires_at IS NULL OR expires_at > ?2)'
  )
    .bind(ip, now)
    .first<{ expires_at: number | null }>()
  if (blocked) return fail(banMessage(blocked.expires_at), 403)

  if (request.method !== 'GET') return fail('仅支持 GET', 405)

  const limiter = await env.AGEFANS_LIMITER.limit({ key: ip })
  if (!limiter.success) return fail('请求过于频繁，请稍后再试', 429)

  if (url.pathname === '/') {
    return json({ ok: true, service: 'agefans-danmaku' })
  }

  const commentMatch = url.pathname.match(/^\/api\/v2\/comment\/(\d+)$/)
  if (commentMatch) {
    const episodeId = commentMatch[1]
    const query = url.searchParams.toString()
    return cached(env, `c:${episodeId}?${query}`, 24 * 3600, () =>
      callDandanplay(
        env,
        'comment',
        `/api/v2/comment/${episodeId}`,
        url.searchParams,
        ip
      )
    )
  }

  if (url.pathname === '/api/v2/search/anime') {
    const keyword = url.searchParams.get('keyword') ?? ''
    if (!keyword) return fail('缺少 keyword', 400)
    return cached(env, `s:${keyword}`, 24 * 3600, () =>
      callDandanplay(
        env,
        'search',
        '/api/v2/search/anime',
        url.searchParams,
        ip
      )
    )
  }

  const bangumiMatch = url.pathname.match(/^\/api\/v2\/bangumi\/([\w-]+)$/)
  if (bangumiMatch) {
    const animeId = bangumiMatch[1]
    return cached(env, `b:${animeId}`, 12 * 3600, () =>
      callDandanplay(
        env,
        'bangumi',
        `/api/v2/bangumi/${animeId}`,
        url.searchParams,
        ip
      )
    )
  }

  return fail('未知路径', 404)
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url)
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'

    const response = await route(request, env, url, ip)

    // 只记录 API 调用，忽略 /、favicon 等噪音请求；被拒请求（403/405/429/404）同样落库
    if (url.pathname.startsWith('/api/')) {
      ctx.waitUntil(logRequest(env, request, url, ip, response.status))
    }
    return response
  },

  // 定时清理（每日 04:00 UTC）：缓存过期即删，其余记录保留一周
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const now = Math.floor(Date.now() / 1000)
    const weekAgo = now - 7 * 86400
    const weekAgoDay = new Date(Date.now() + 8 * 3600 * 1000 - 7 * 86400 * 1000)
      .toISOString()
      .slice(0, 10)

    await env.DB.batch([
      env.DB.prepare('DELETE FROM cache WHERE expires_at <= ?1').bind(now),
      env.DB.prepare('DELETE FROM quota WHERE day < ?1').bind(weekAgoDay),
      env.DB.prepare('DELETE FROM ip_usage WHERE day < ?1').bind(weekAgoDay),
      env.DB.prepare('DELETE FROM reqlog WHERE ts < ?1').bind(weekAgo),
      env.DB.prepare('DELETE FROM ip_call WHERE ts < ?1').bind(weekAgo),
    ])
  },
}

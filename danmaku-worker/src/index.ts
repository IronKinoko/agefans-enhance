export interface Env {
  DB: D1Database
  AGEFANS_LIMITER: RateLimit
  DDP_APP_ID: string
  DDP_APP_SECRET: string
  UPSTREAM: string
  DAILY_QUOTA: string
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
    },
  })

const fail = (message: string, status: number) =>
  json({ errorCode: status, success: false, errorMessage: message }, status)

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

async function callDandanplay(
  env: Env,
  group: string,
  path: string,
  params: URLSearchParams
) {
  if (!(await consumeQuota(env, group))) {
    return fail('今日弹幕额度已用完，请稍后再试', 429)
  }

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
        'access-control-allow-origin': '*',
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (request.method !== 'GET') return fail('仅支持 GET', 405)

    const limiter = await env.AGEFANS_LIMITER.limit({
      key: request.headers.get('cf-connecting-ip') ?? 'unknown',
    })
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
          url.searchParams
        )
      )
    }

    if (url.pathname === '/api/v2/search/anime') {
      const keyword = url.searchParams.get('keyword') ?? ''
      if (!keyword) return fail('缺少 keyword', 400)
      return cached(env, `s:${keyword}`, 24 * 3600, () =>
        callDandanplay(env, 'search', '/api/v2/search/anime', url.searchParams)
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
          url.searchParams
        )
      )
    }

    return fail('未知路径', 404)
  },
}

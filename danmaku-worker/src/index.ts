export interface Env {
  CACHE: KVNamespace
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

// 按 dandanplay 的功能组分别计数，与后台统计口径一一对应
async function consumeQuota(env: Env, group: string): Promise<boolean> {
  // 按东八区切天，与 dandanplay 的计数口径对齐
  const today = new Date(Date.now() + 8 * 3600 * 1000)
    .toISOString()
    .slice(0, 10)
  const key = `quota:${group}:${today}`
  const used = Number(await env.CACHE.get(key)) || 0
  const limit = Number(env.DAILY_QUOTA) || 2300

  if (used >= limit) return false

  await env.CACHE.put(key, String(used + 1), { expirationTtl: 48 * 3600 })
  return true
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

  return json(await res.json())
}

async function cached(
  env: Env,
  cacheKey: string,
  ttl: number,
  load: () => Promise<Response>
) {
  const hit = await env.CACHE.get(cacheKey, 'json')
  if (hit !== null) return json(hit)

  const res = await load()
  if (res.status === 200) {
    const body = (await res.clone().json()) as { success?: boolean }
    if (body.success !== false) {
      await env.CACHE.put(cacheKey, JSON.stringify(body), {
        expirationTtl: ttl,
      })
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

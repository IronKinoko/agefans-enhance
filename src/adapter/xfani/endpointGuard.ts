import { execInUnsafeWindow } from '../../utils/execInUnsafeWindow'

/**
 * 稀饭动漫 Next 默认首选接口 https://api.xifanacg.com 走 Veilx-Edge CDN，
 * 未登录访客在后端会共享 CDN 回源 IP 的限流桶，极易直接 429；
 * 且站点前端 EndpointPool 不对 /functions/ 与 429 做故障转移。
 *
 * 这里将站点内置的其它官方备用节点置前，并在页面主世界劫持 fetch：
 * 1. 优先将 localStorage['xfdm:supabaseEndpoints'].lastGood 切到备用节点；
 * 2. 请求 issue-web-playback 时优先走可用备用节点，遇 429 / 5xx / 网络异常自动轮询其余官方节点。
 */
const DEFAULT_RATE_LIMITED_HOST = 'https://api.xifanacg.com'
const FALLBACK_ENDPOINTS = [
  'https://supa.xifanacg.com',
  'https://rzmsnqblptbceicadbyd.galentwww.cn',
  'https://api2.xifandm.net',
  DEFAULT_RATE_LIMITED_HOST,
] as const
const STORAGE_KEY = 'xfdm:supabaseEndpoints'
const PLAYBACK_PATH = '/functions/v1/issue-web-playback'
const RELOAD_GUARD_KEY = 'xfani_rate_limit_reloaded_href'
const RATE_LIMIT_TEXT = '请求过于频繁，登录可以立即观看'
/** 站点 EndpointPool 对 lastGood 的有效期为 6 小时，超过 3 小时即提前续期 */
const LAST_GOOD_REFRESH_MS = 3 * 60 * 60 * 1000

function isValidFallbackHost(host: unknown): host is string {
  return (
    typeof host === 'string' &&
    host.startsWith('https://') &&
    host !== DEFAULT_RATE_LIMITED_HOST
  )
}

function buildOrderedEndpoints(remote?: unknown) {
  const set = new Set<string>()
  for (const host of FALLBACK_ENDPOINTS) {
    if (host !== DEFAULT_RATE_LIMITED_HOST) set.add(host)
  }
  if (Array.isArray(remote)) {
    for (const item of remote) {
      if (isValidFallbackHost(item)) {
        set.add(item)
      }
    }
  }
  set.add(DEFAULT_RATE_LIMITED_HOST)
  return Array.from(set)
}

function preferFallbackEndpointInStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    const data: Record<string, unknown> =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : {}

    const now = Date.now()
    const hasValidLastGood = isValidFallbackHost(data.lastGood)
    const lastGoodFresh =
      typeof data.lastGoodAt === 'number' &&
      Number.isFinite(data.lastGoodAt) &&
      now >= data.lastGoodAt &&
      now - data.lastGoodAt < LAST_GOOD_REFRESH_MS
    const remotePrefersPrimary =
      Array.isArray(data.remote) && data.remote[0] === DEFAULT_RATE_LIMITED_HOST

    if (!hasValidLastGood || !lastGoodFresh || remotePrefersPrimary) {
      const ordered = buildOrderedEndpoints(data.remote)
      data.remote = ordered
      data.remoteAt = now
      data.lastGood =
        hasValidLastGood && ordered.includes(data.lastGood as string)
          ? data.lastGood
          : ordered[0]
      data.lastGoodAt = now
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
    }
  } catch {
    // 忽略隐私模式或存储受限异常
  }
}

export function installPlaybackEndpointGuard() {
  preferFallbackEndpointInStorage()

  // execInUnsafeWindow 会对函数执行 toString() 并在页面主世界运行，
  // 函数体内不能引用外部闭包变量。
  void execInUnsafeWindow(() => {
    const win = window as Window & {
      __xfaniPlaybackFetchGuardInstalled?: boolean
    }
    if (win.__xfaniPlaybackFetchGuardInstalled) return
    win.__xfaniPlaybackFetchGuardInstalled = true

    const DEFAULT_RATE_LIMITED_HOST = 'https://api.xifanacg.com'
    const FALLBACK_ENDPOINTS = [
      'https://supa.xifanacg.com',
      'https://rzmsnqblptbceicadbyd.galentwww.cn',
      'https://api2.xifandm.net',
      DEFAULT_RATE_LIMITED_HOST,
    ]
    const STORAGE_KEY = 'xfdm:supabaseEndpoints'
    const PLAYBACK_PATH = '/functions/v1/issue-web-playback'

    const getOrderedEndpoints = (): string[] => {
      const set = new Set<string>()
      for (const host of FALLBACK_ENDPOINTS) {
        if (host !== DEFAULT_RATE_LIMITED_HOST) set.add(host)
      }
      try {
        const raw = localStorage.getItem(STORAGE_KEY)
        const data = raw ? JSON.parse(raw) : null
        if (Array.isArray(data?.remote)) {
          for (const item of data.remote) {
            if (
              typeof item === 'string' &&
              item.startsWith('https://') &&
              item !== DEFAULT_RATE_LIMITED_HOST
            ) {
              set.add(item)
            }
          }
        }
      } catch {}
      set.add(DEFAULT_RATE_LIMITED_HOST)
      return Array.from(set)
    }

    const persistGoodHost = (host: string) => {
      try {
        const raw = localStorage.getItem(STORAGE_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        const data: Record<string, unknown> =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : {}
        data.lastGood = host
        data.lastGoodAt = Date.now()
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
      } catch {}
    }

    let preferredHost: string | null = null
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      const data = raw ? JSON.parse(raw) : null
      if (
        typeof data?.lastGood === 'string' &&
        data.lastGood.startsWith('https://') &&
        data.lastGood !== DEFAULT_RATE_LIMITED_HOST
      ) {
        preferredHost = data.lastGood
      }
    } catch {}

    const origFetch = window.fetch.bind(window)
    window.fetch = async function (
      input: RequestInfo | URL,
      init?: RequestInit
    ) {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.href
          : input?.url
      if (!urlStr || !urlStr.includes(PLAYBACK_PATH)) {
        return origFetch(input, init)
      }

      let parsed: URL
      try {
        parsed = new URL(urlStr, location.href)
      } catch {
        return origFetch(input, init)
      }

      const endpoints = getOrderedEndpoints()
      if (!endpoints.includes(parsed.origin)) {
        return origFetch(input, init)
      }

      const tryHosts: string[] = []
      if (preferredHost && endpoints.includes(preferredHost)) {
        tryHosts.push(preferredHost)
      }
      if (
        parsed.origin !== DEFAULT_RATE_LIMITED_HOST &&
        !tryHosts.includes(parsed.origin)
      ) {
        tryHosts.push(parsed.origin)
      }
      for (const host of endpoints) {
        if (!tryHosts.includes(host)) tryHosts.push(host)
      }

      const signal =
        init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const bodyBuffer =
        input instanceof Request &&
        init?.body === undefined &&
        input.method !== 'GET' &&
        input.method !== 'HEAD'
          ? await input.clone().arrayBuffer()
          : undefined

      const callHost = (host: string) => {
        const nextUrl = `${host}${parsed.pathname}${parsed.search}${parsed.hash}`
        if (input instanceof Request) {
          const reqInit: RequestInit = Object.assign(
            {
              method: input.method,
              headers: input.headers,
              credentials: input.credentials,
              cache: input.cache,
              redirect: input.redirect,
              referrer: input.referrer,
              referrerPolicy: input.referrerPolicy,
              integrity: input.integrity,
              keepalive: input.keepalive,
              mode: input.mode,
              signal: input.signal,
            },
            init
          )
          if (init?.body === undefined && bodyBuffer !== undefined) {
            reqInit.body = bodyBuffer
          }
          return origFetch(nextUrl, reqInit)
        }
        return origFetch(nextUrl, init)
      }

      let lastRes: Response | undefined
      let lastErr: unknown

      for (const host of tryHosts) {
        if (signal?.aborted) {
          throw (
            signal.reason ??
            new DOMException('The operation was aborted.', 'AbortError')
          )
        }
        try {
          const res = await callHost(host)
          if (res.status !== 429 && res.status < 500) {
            lastRes?.body?.cancel().catch(() => {})
            if (res.ok && host !== DEFAULT_RATE_LIMITED_HOST) {
              preferredHost = host
              persistGoodHost(host)
            }
            return res
          }
          lastRes?.body?.cancel().catch(() => {})
          lastRes = res
        } catch (err) {
          if (signal?.aborted) throw err
          lastErr = err
        }
      }

      if (lastRes) return lastRes
      throw lastErr
    }
  })
}

export function clearRateLimitReloadGuard() {
  try {
    if (sessionStorage.getItem(RELOAD_GUARD_KEY) === location.href) {
      sessionStorage.removeItem(RELOAD_GUARD_KEY)
    }
  } catch {}
}

/**
 * 兜底处理：由于脚本 @run-at 为 document-end，若首次打开页面时站点的第一笔
 * issue-web-playback 请求在劫持生效前就已发往 api.xifanacg.com 并返回 429，
 * 且备用节点尚未尝试过，则写入备用节点后仅自动重载一次恢复播放。
 */
export function recoverInitialRateLimit(scope?: Element | null) {
  const container = scope || document.querySelector('main')
  if (!container?.textContent?.includes(RATE_LIMIT_TEXT)) return

  try {
    if (sessionStorage.getItem(RELOAD_GUARD_KEY) === location.href) return
  } catch {
    return
  }

  const entries = performance.getEntriesByType('resource') as Array<
    PerformanceResourceTiming & { responseStatus?: number }
  >
  const playbackEntries = entries.filter((e) => e.name.includes(PLAYBACK_PATH))
  const hitPrimary429 = playbackEntries.some(
    (e) =>
      e.name.startsWith(DEFAULT_RATE_LIMITED_HOST) && e.responseStatus === 429
  )
  const triedFallback = playbackEntries.some(
    (e) => !e.name.startsWith(DEFAULT_RATE_LIMITED_HOST)
  )
  if (!hitPrimary429 || triedFallback) return

  preferFallbackEndpointInStorage()
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, location.href)
  } catch {}
  location.reload()
}

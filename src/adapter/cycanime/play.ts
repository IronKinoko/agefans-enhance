import { KPlayer } from '../../player'
import { createKPlayer } from '../common/createKPlayer'
import { sleep } from '../../utils/sleep'
import { local } from '../../utils/storage'
import { defineSubscribe } from '../common/defineSubscribe'
import { createSubscriptionView } from '../common/subscriptionSchedule'
import T from './subscribe.template.html'
import dayjs from 'dayjs'

type Dispose = () => void

const PLAYER_SELECTOR = '#k-player-wrapper'
const PLAY_PATH_RE = /\/anime\/\d+\/play\/\d+/

let currentParserSession = 0
let player: KPlayer | undefined
let startPlayHandler: ((diff: number) => void) | undefined
let currentSections: { id: number; title: string }[] = []
let stopObserveSubscribedListMount: (() => void) | undefined
let stopObserveSubscribeBtnMount: (() => void) | undefined
let stopSyncSubscribedList: (() => void) | undefined

const SUBSCRIPTION_VIEW_KEY = 'cycanime-subscription-view'
/** 从站点历史页跳转过来时暂存的断点，播放页消费一次后清除 */
const SITE_HISTORY_SEEK_KEY = 'cycanime-site-history-seek'
/** 暂存断点的有效期，避免过期数据影响后续正常播放 */
const SITE_HISTORY_SEEK_TTL = 10 * 60 * 1000
const DEFAULT_ACCOUNT = {
  username: 'ironuserscripts',
  password: 'U5PXEp.vc.LTj3',
}

const USER_AUTH_KEY = 'cycweb:auth:v2'
const USERSCRIPTS_AUTH_KEY = 'agefans-enhance:auth:v2'
const AUTH_KEYS = [USER_AUTH_KEY, USERSCRIPTS_AUTH_KEY]

// 令牌是否过期由服务端判定，脚本不再依赖 expiresAt 缓存字段
type Auth = {
  token: string
}

class ApiError extends Error {}

function getErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError && error.message) return error.message
  return fallback
}

function decodeJWT(token: string) {
  const payload = token.split('.')[1]
  const decoded = atob(payload)
  return JSON.parse(decoded)
}

type ApiEnvelope<T> = { code: number; msg: string; data: T | null }

function isSuccessStatus(status: number) {
  return status >= 200 && status < 300
}

async function fetchJSON<T>(
  url: string,
  init?: RequestInit
): Promise<{ status: number; body: T | null }> {
  const headers = { ...API.commonHeaders, ...init?.headers }
  const res = await fetch(url, { ...init, headers })
  return { status: res.status, body: await res.json().catch(() => null) }
}

let loginPromise: Promise<string> | undefined

/**
 * 服务端判定令牌失效时会返回 2xx 以外的状态，
 * 此时丢弃所有登录缓存（含个人账号），重新登录后重试一次，避免死循环。
 */
async function request<T>(
  url: string,
  { auth = false, ...init }: RequestInit & { auth?: boolean } = {}
): Promise<T> {
  if (auth) await API.ensureLogin()

  const send = () => fetchJSON<ApiEnvelope<T>>(url, init)
  let res = await send()

  if (!isSuccessStatus(res.status)) {
    if (!auth) throw new ApiError(`请求失败：HTTP ${res.status}`)
    API.clearAuth()
    await API.ensureLogin()
    res = await send()
  }

  if (!isSuccessStatus(res.status)) {
    throw new ApiError(`请求失败：${res.body?.msg || `HTTP ${res.status}`}`)
  }
  if (res.body?.code !== 0) {
    throw new ApiError(res.body?.msg || '接口返回异常')
  }
  if (res.body.data == null) {
    throw new ApiError('接口未返回数据')
  }
  return res.body.data
}

function observeDomMutations(onChange: () => void) {
  const observer = new MutationObserver(() => {
    onChange()
  })
  observer.observe(document.body, { childList: true, subtree: true })
  return () => observer.disconnect()
}

function parseAnimeId() {
  return window.location.pathname.match(/\/anime\/(\d+)/)?.[1] || ''
}

function remarksToStatus(remarks: string) {
  remarks = remarks?.trim() || ''
  const regexp = /周(.)(\d{2}):(\d{2})/
  const match = remarks.match(regexp)
  if (match) {
    const [, weekDayZhCN, hourStr, minuteStr] = match
    const DayZh = '日一二三四五六'
    let idx = DayZh.indexOf(weekDayZhCN)
    let hour = +hourStr
    if (hour >= 24) {
      hour = hour - 24
      idx = (idx + 1) % 7
    }
    return `周${DayZh[idx]}${hour.toString().padStart(2, '0')}:${minuteStr}`
  }

  return remarks
}

function calcRecentUpdatedAt({
  status,
  publish_date,
  isUpdated,
}: {
  status: string
  publish_date: string
  isUpdated?: boolean
}) {
  publish_date ||= '2000-01-01'
  status = status?.trim() || '已完结'
  if (status === '已完结') {
    return new Date(publish_date).getTime()
  }
  if (status === '不定时') {
    // 不定时更新的番组，默认认为6天内没有更新过，约等于每天都会重新查询一次
    return dayjs().subtract(6, 'day').valueOf()
  }
  if (isUpdated) {
    const publishDay = new Date(publish_date).getDay()
    const now = dayjs()
    const nowDay = now.day()
    const diffDays = (nowDay - publishDay + 7) % 7
    return now.subtract(diffDays, 'day').valueOf()
  }

  const regexp = /周(.)(\d{2}):(\d{2})/
  const match = status.match(regexp)
  if (match) {
    const [, weekDayZhCN, hourStr, minuteStr] = match
    const updateDay = '日一二三四五六'.indexOf(weekDayZhCN)
    const now = dayjs()
    const nowDay = now.day()
    const diffDays = (nowDay - updateDay + 7) % 7
    const rencent = now
      .subtract(diffDays, 'day')
      .hour(+hourStr)
      .minute(+minuteStr)
      .second(0)
    return rencent.valueOf()
  }

  return new Date(publish_date).getTime()
}

async function getCurrentSubInfo() {
  const currentTitle = $('[aria-current="page"]').first().text().trim()
  if (currentTitle) {
    return { title: currentTitle, url: window.location.href }
  }

  const match = window.location.href.match(/\/anime\/(\d+)\/play\/(\d+)/)
  if (!match) return { title: '', url: window.location.href }

  const animeId = +match[1]
  const episodeIndex = +match[2] - 1
  const sections = await API.getSctions(animeId)

  return {
    title: sections[episodeIndex]?.title || '',
    url: window.location.href,
  }
}

export const subscribe = defineSubscribe({
  getCurrent: getCurrentSubInfo,
  subscribe: {
    storageKey: 'cycanime-subscribe',
    getId: parseAnimeId,
    async getAnimeInfo(id, sm) {
      const animeId = +id
      if (!animeId) {
        throw new Error('Failed to parse anime id')
      }

      const [animeInfo, sections] = await Promise.all([
        API.getVideoInfo(animeId),
        API.getSctions(animeId),
      ])
      if (!sections.length) {
        throw new Error('No sections found')
      }

      const lastIndex = sections.length
      const lastSection = sections[lastIndex - 1]
      const lastUrl = `/anime/${animeId}/play/${lastIndex}`
      let sub = sm.getSubscription(id)

      const status = remarksToStatus(animeInfo.remarks)
      const updateInfo = {
        title: animeInfo.title,
        url: `/anime/${animeId}`,
        thumbnail: animeInfo.cover_url,
        updatedAt: calcRecentUpdatedAt({
          status,
          publish_date: animeInfo.publish_date,
          isUpdated: sub ? sub.last.title !== lastSection.title : true,
        }),
        status,
        last: {
          title: lastSection.title,
          url: lastUrl,
        },
      }

      if (!sub) {
        const firstSection = sections[0]
        const defaultCurrent = {
          title: firstSection.title,
          url: `/anime/${animeId}/play/1`,
        }
        const current =
          parseAnimeId() === id ? await getCurrentSubInfo() : defaultCurrent

        sub = {
          id,
          createdAt: Date.now(),
          checkedAt: Date.now(),
          current,
          ...updateInfo,
        }
      }

      return { ...sub, ...updateInfo }
    },
    renderSubscribedAnimes: (sm) => {
      const $root = $(T.subListContainer)
      const subscriptionView = createSubscriptionView(
        $root,
        sm,
        SUBSCRIPTION_VIEW_KEY,
        T.subList
      )

      const mount = () => {
        if (document.body.contains($root[0])) return

        $('#subListContainer').not($root).remove()
        const $tvSection = $('h2')
          .filter((_, el) => $(el).text().trim() === 'TV番组')
          .first()
          .closest('section')

        if ($tvSection.length) {
          $root.insertBefore($tvSection)
          subscriptionView.onMount()
        }
      }
      mount()

      stopObserveSubscribedListMount?.()
      stopObserveSubscribedListMount = observeDomMutations(mount)

      $root
        .off('click', '[data-subscription-id]')
        .on('click', '[data-subscription-id]', (event) => {
          event.preventDefault()
          event.stopPropagation()
          const id = $(event.currentTarget).attr('data-subscription-id')
          if (id) sm.deleteSubscription(id)
        })

      stopSyncSubscribedList?.()
      const stopSync = sm.onChange(subscriptionView.render, { immediate: true })
      stopSyncSubscribedList = () => {
        stopSync()
        subscriptionView.dispose()
      }
      return $root
    },
    renderSubscribeBtn: ($btn) => {
      const $wrap = $(
        '<div class="relative shrink-0 k-subscribe-btn-wrap"></div>'
      )

      const mount = () => {
        if (document.body.contains($wrap[0])) return

        $('.k-subscribe-btn-wrap').not($wrap).remove()
        const $followWrap = $('button')
          .filter((_, el) => $(el).text().trim().includes('追番'))
          .first()
          .parent()

        if ($followWrap.length) {
          $wrap.insertAfter($followWrap)
        }
      }

      $btn.addClass(
        [
          'k-subscribe-btn',
          'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md',
          'font-medium transition-colors',
          'focus-visible:outline-none focus-visible:ring-2',
          'focus-visible:ring-ring focus-visible:ring-offset-2',
          'focus-visible:ring-offset-background',
          'disabled:pointer-events-none disabled:opacity-50',
          'bg-secondary text-secondary-foreground hover:bg-secondary/80',
          'py-2 h-9 px-3.5 text-xs',
        ].join(' ')
      )
      $wrap.append($btn)

      mount()
      stopObserveSubscribeBtnMount?.()
      stopObserveSubscribeBtnMount = observeDomMutations(mount)
    },
  },
})

export function runInTop() {
  const disposeList: Dispose[] = [takeOverOriginPlayer(), mountParser()]
  subscribe.renderSubscribeBtn()

  return () => {
    stopObserveSubscribeBtnMount?.()
    stopObserveSubscribeBtnMount = undefined
    $('.k-subscribe-btn-wrap').remove()

    disposeList.forEach((dispose) => dispose())
  }
}

/** 历史页执行：拦截「继续播放」点击，暂存断点供播放页消费 */
export function runInHistory() {
  return interceptHistoryContinueClick()
}

export function runInHome() {
  subscribe.renderSubscribedAnimes()
  return () => {
    stopObserveSubscribedListMount?.()
    stopObserveSubscribedListMount = undefined
    stopSyncSubscribedList?.()
    stopSyncSubscribedList = undefined
    $('#subListContainer').remove()
  }
}

function mountParser() {
  const sessionId = ++currentParserSession

  parser(() => sessionId !== currentParserSession)

  return () => {
    if (currentParserSession === sessionId) {
      currentParserSession++
    }
    if (!isPlayPage()) {
      destroyPlayer()
    }
  }
}

function cleanupInjectedPlayer() {
  document.querySelectorAll(PLAYER_SELECTOR).forEach((el) => el.remove())
}

function getPlayContainer(): Element | undefined {
  // 站点播放器容器可能在 React 重渲染时被整体替换，
  // 每次都重新解析最新节点，避免把播放器挂到已经脱离文档的旧容器上
  const containers = document.querySelectorAll('.relative.aspect-video')
  for (let i = containers.length - 1; i >= 0; i--) {
    if (document.contains(containers[i])) return containers[i]
  }
  return undefined
}

function setViewportScrollLocked(locked: boolean) {
  document.documentElement.style.overflow = locked ? 'hidden' : ''
  document.documentElement.style.scrollbarGutter = locked ? 'auto' : ''
}

function destroyPlayer() {
  startPlayHandler = undefined
  player?.destroy()
  player = undefined
  cleanupInjectedPlayer()
  document.body.classList.remove('widescreen')
  setViewportScrollLocked(false)
}

function isPlayPage() {
  return PLAY_PATH_RE.test(window.location.pathname)
}

/**
 * 拦截站点历史页「继续播放」按钮的点击。
 * 站点跳转的 URL 不携带进度，这里在导航发生前把站点历史记录里的进度
 * 暂存到本地，播放页加载后以它为准 seek，并清除脚本自身的断点记录，
 * 避免两套断点互相覆盖。
 */
function interceptHistoryContinueClick(): Dispose {
  const onClick = async (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const button = target.closest('button')
    if (!button || !button.textContent?.includes('继续播放')) return

    const article = button.closest('article')
    if (!article) return

    // 跳转目标由站点解析历史记录后通过 React Router 导航，DOM 里没有链接。
    // 番剧 id 取卡片里的详情链接，集数和进度从卡片正文文本解析
    const hrefMatch = article
      .querySelector<HTMLAnchorElement>('a[href^="/anime/"]')
      ?.getAttribute('href')
      ?.match(/\/anime\/(\d+)/)
    if (!hrefMatch) return

    // 小按钮没有 aria-label，集数从卡片正文的「第x集」文本解析
    const episodeMatch = article.textContent!.match(/第\s*0*(\d{1,4})\s*[集话]/)
    if (!episodeMatch) return

    const progressMatch = article?.textContent?.match(
      /(\d{1,2}:\d{2}(?::\d{2})?)\s*\/\s*\d{1,2}:\d{2}/
    )
    if (!progressMatch) return

    const parts = progressMatch[1].split(':')
    const time = parts.map((n) => +n).reduce((acc, n) => acc * 60 + n, 0)
    if (time <= 0) return

    local.setItem(SITE_HISTORY_SEEK_KEY, {
      animeId: +hrefMatch[1],
      episodeIndex: +episodeMatch[1] - 1,
      time,
      createdAt: Date.now(),
    })
  }

  // 捕获阶段监听，先于站点自身的导航逻辑执行
  document.addEventListener('click', onClick, true)
  return () => document.removeEventListener('click', onClick, true)
}

/**
 * 读取并消费站点历史跳转暂存的断点。
 * 只有 animeId + episodeIndex 与当前页面一致、且未过期时才返回，
 * 读取后立即清除，保证只生效一次，不会和脚本自身的断点续播冲突。
 */
function consumeSiteHistorySeek(): number | undefined {
  const seek = local.getItem<{
    animeId: number
    episodeIndex: number
    time: number
    createdAt: number
  }>(SITE_HISTORY_SEEK_KEY)
  local.removeItem(SITE_HISTORY_SEEK_KEY)

  if (!seek) return
  if (Date.now() - seek.createdAt > SITE_HISTORY_SEEK_TTL) return

  try {
    const { animeId, episodeIndex } = parsePageId()
    if (animeId !== seek.animeId || episodeIndex !== seek.episodeIndex) {
      return
    }
  } catch (error) {
    return
  }
  return seek.time
}

const ORIGIN_VIDEO_SELECTOR = '.art-video-player video'

function takeOverOriginPlayer(): Dispose {
  const discardedVideos = new WeakSet<HTMLVideoElement>()

  const discard = (video: HTMLVideoElement) => {
    if (!video.closest('.art-video-player') || discardedVideos.has(video)) {
      return
    }

    discardedVideos.add(video)
    video.pause()
    video.muted = true
    video.volume = 0
    video.removeAttribute('src')
    video.querySelectorAll('source').forEach((source) => source.remove())
    try {
      video.load()
    } catch {}
    video.remove()
  }

  const scan = (node: Node) => {
    if (!(node instanceof Element)) return
    if (
      node instanceof HTMLVideoElement &&
      node.matches(ORIGIN_VIDEO_SELECTOR)
    ) {
      discard(node)
    }
    node
      .querySelectorAll<HTMLVideoElement>(ORIGIN_VIDEO_SELECTOR)
      .forEach(discard)
  }

  const observer = new MutationObserver((records) => {
    records.forEach((record) => {
      if (record.type === 'attributes') {
        if (record.target instanceof HTMLVideoElement) {
          discard(record.target)
        }
        return
      }
      record.addedNodes.forEach(scan)
    })
  })

  const onPlay = (event: Event) => {
    if (event.target instanceof HTMLVideoElement) {
      discard(event.target)
    }
  }

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src'],
  })
  document.addEventListener('play', onPlay, true)
  scan(document.documentElement)

  return () => {
    observer.disconnect()
    document.removeEventListener('play', onPlay, true)
  }
}

const API = {
  commonHeaders: <Record<string, string>>{
    'x-app-name': 'cyc_web',
    'x-app-version': 'cycweb',
    'x-time-zone': 'Asia/Hong_Kong',
  },
  setToken(token: string | undefined) {
    if (token) {
      API.commonHeaders.authorization = token
    } else {
      delete API.commonHeaders.authorization
    }
  },
  clearAuth() {
    API.setToken(undefined)
    AUTH_KEYS.forEach((key) => local.removeItem(key))
    // 网站自身也缓存了登录状态，需通知其重新同步，避免继续使用已失效的令牌
    window.dispatchEvent(new Event('cycweb:auth-session'))
  },
  // 依次使用个人账号令牌、脚本自动登录令牌，都没有时自动登录脚本默认账号
  getAuthToken: (): string | undefined => {
    const userAuth = local.getItem<Auth>(USER_AUTH_KEY)
    if (userAuth?.token) {
      try {
        // 如果当前登录的账号是 ironuserscripts，则清除本地存储的登录信息，避免影响用户正常使用
        const payload = decodeJWT(userAuth.token)
        if (
          payload.username !== DEFAULT_ACCOUNT.username ||
          process.env.NODE_ENV === 'development'
        ) {
          return userAuth.token
        }
        local.removeItem(USER_AUTH_KEY)
      } catch (error) {}
    }

    const userscriptsAuth = local.getItem<Auth>(USERSCRIPTS_AUTH_KEY)
    return userscriptsAuth?.token
  },
  login: () => {
    // 登录请求不应携带已失效的令牌
    API.setToken(undefined)

    // 多个请求同时失效时只发起一次登录
    loginPromise ||= (async () => {
      type LoginResponse = {
        code: number
        msg: string
        data: {
          token: string
          expires_at: string
          user: {
            id: number
            username: string
            nickname: string
            email: string
            avatar_url: string
          }
        } | null
      }

      const res = await fetchJSON<LoginResponse>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(DEFAULT_ACCOUNT),
        headers: { 'content-type': 'application/json' },
      })

      if (!isSuccessStatus(res.status)) {
        throw new ApiError(
          `脚本自动登录失败，请联系开发者解决：${
            res.body?.msg || `HTTP ${res.status}`
          }`
        )
      }

      const token = res.body?.data?.token
      if (res.body?.code !== 0 || !token) {
        throw new ApiError(
          `脚本自动登录失败，请联系开发者解决：${res.body?.msg || '未知错误'}`
        )
      }

      // 将登录信息保存到本地存储中，供后续请求使用，并且不修改用户的登录状态
      local.setItem(USERSCRIPTS_AUTH_KEY, { token } satisfies Auth)

      return token
    })().finally(() => {
      loginPromise = undefined
    })

    return loginPromise
  },
  ensureLogin: async () => {
    const cachedToken = API.getAuthToken()
    if (cachedToken) {
      API.setToken(cachedToken)
      return
    }

    API.setToken(await API.login())
  },
  getSctions: async (animeId: number) => {
    type Section = {
      id: number
      title: string
    }
    type SectionData = {
      list: Section[]
      pager: { page: number; page_size: number; total: number }
    }

    const pageSize = 100
    const getSectionByPage = async (page: number) => {
      return request<SectionData>(
        `/api/videos/${animeId}/sections?player_code=cychub&page=${
          page + 1
        }&page_size=${pageSize}`
      )
    }

    const sections: Section[] = []
    const firstPageData = await getSectionByPage(0)

    const pageCount = Math.ceil(
      firstPageData.pager.total / firstPageData.pager.page_size
    )
    sections.push(...firstPageData.list)

    if (pageCount > 1) {
      const promises = []
      for (let i = 1; i < pageCount; i++) {
        promises.push(getSectionByPage(i))
      }
      const results = await Promise.all(promises)
      results.forEach((data) => {
        sections.push(...data.list)
      })
    }

    return sections
  },
  getVideoInfo: async (animeId: number) => {
    type VideoInfo = {
      title: string
      cover_url: string
      remarks: string
      publish_date: string
    }

    return request<VideoInfo>(`/api/videos/${animeId}`)
  },

  getEpisodePlayUrl: async (episodeId: number) => {
    type PlayUrl = { url: string; name: string }

    const data = await request<PlayUrl>(
      `/api/v2/sections/${episodeId}/play-url`,
      { auth: true }
    )
    if (!data.url) {
      throw new ApiError('获取播放地址失败')
    }
    return data
  },
  // 仅在用户本人已登录时上报播放进度，脚本默认账号（ironuserscripts）不上报
  reportHistory: async (
    sectionId: number,
    progress: number,
    duration: number
  ) => {
    const userAuth = local.getItem<Auth>(USER_AUTH_KEY)
    if (!userAuth?.token) return
    try {
      await fetchJSON('/api/user/histories/report', {
        method: 'POST',
        body: JSON.stringify({
          section_id: sectionId,
          progress: Math.floor(progress),
          duration: Math.floor(duration),
        }),
        headers: { 'content-type': 'application/json' },
      })
    } catch (error) {
      // 上报失败静默忽略，不影响播放
    }
  },
}

function parsePageId() {
  const match = window.location.href.match(/\/anime\/(\d+)\/play\/(\d+)/)
  if (!match) throw new Error('Failed to parse animeId from URL')

  return {
    animeId: +match[1],
    episodeIndex: +match[2] - 1,
  }
}

/** 当前 URL 对应的页面标识，用于识别 SPA 路由是否发生了切换 */
function getPlayPageKey() {
  const { animeId, episodeIndex } = parsePageId()
  return `${animeId}:${episodeIndex}`
}

/**
 * 把播放进度上报到站点历史记录接口（时间单位 ms）。
 * timeupdate 内做 3s 节流，播放/暂停/拖动进度时立即上报一次；
 * sectionId 每次实时从当前 URL + 已加载的集数列表解析，SPA 切集后自动跟随。
 */
function bindHistoryReport(player: KPlayer) {
  let lastReportAt = 0
  const report = (force = false) => {
    const now = Date.now()
    if (!force && now - lastReportAt < 3000) return
    lastReportAt = now

    // 集数列表未加载完成或正在重新拉取时跳过，避免把旧列表的 sectionId 配给新集数
    const section = currentSections[parseEpisodeIndex()]
    if (!section?.id) return

    const duration = player.plyr.duration * 1000
    const progress = player.currentTime * 1000
    if (!Number.isFinite(duration) || duration <= 0) return
    API.reportHistory(section.id, progress, duration)
  }

  player.on('timeupdate', () => report())
  // 播放/暂停/拖动进度需要立即上报，绕过 3s 节流窗口
  player.on('playing', () => report(true))
  player.on('pause', () => report(true))
  player.on('seeked', () => report(true))
}

function parseEpisodeIndex() {
  const match = window.location.pathname.match(/\/play\/(\d+)/)
  return match ? +match[1] - 1 : -1
}

async function initPlayer(
  isDisposed: () => boolean,
  onSwitchEpisode: (diff: number) => void
) {
  startPlayHandler = onSwitchEpisode

  if (player) return player

  let container: Element | undefined
  while (!container) {
    container = getPlayContainer()
    if (!container) await sleep(100)
    if (isDisposed()) return
  }
  if (isDisposed()) return

  cleanupInjectedPlayer()

  const playerRoot = document.createElement('div')
  container.append(playerRoot)

  player = createKPlayer(playerRoot)
  player.on('prev', () => startPlayHandler?.(-1))
  player.on('next', () => startPlayHandler?.(1))
  player.on('canplay', () => {
    subscribe.onCanPlay()
  })

  player.on('enterwidescreen', () => {
    document.body.classList.add('widescreen')
    setViewportScrollLocked(true)
  })
  player.on('exitwidescreen', () => {
    document.body.classList.remove('widescreen')
    if (!player?.plyr.fullscreen.active) {
      setViewportScrollLocked(false)
    }
  })
  player.on('enterfullscreen', () => {
    setViewportScrollLocked(true)
  })
  player.on('exitfullscreen', () => {
    if (!player?.isWideScreen) {
      setViewportScrollLocked(false)
    }
  })

  // 每次创建播放器都重新绑定，监听随 plyr.destroy() 自动清理
  bindHistoryReport(player)

  // 从站点历史页跳转过来时，以站点历史的进度为准：
  // 直接覆盖脚本自身缓存的断点，后续 canplay 的断点续播会 seek 到这个位置，
  // 避免脚本旧断点和站点历史记录互相冲突
  const siteHistoryTime = consumeSiteHistorySeek()
  if (siteHistoryTime !== undefined) {
    player.setCurrentTimeLog(siteHistoryTime)
  }

  return player
}

async function parser(isDisposed: () => boolean) {
  let sections = currentSections
  // 站点 SPA 跳转后会在一段时间内连续触发多次路由变化，
  // 只处理最终稳定下来的那次，避免中间态把播放器挂载后又拆掉
  const pageKey = getPlayPageKey()
  await sleep(300)
  if (isDisposed() || getPlayPageKey() !== pageKey) return

  const startPlay = async (diff: number) => {
    if (isDisposed()) return

    const { episodeIndex } = parsePageId()

    const nextIdx = episodeIndex + diff
    if (nextIdx < 0 || nextIdx >= sections.length) return

    const episode = sections[nextIdx]

    if (diff !== 0) {
      // 如果是切换集数，直接点击对应的集数按钮，后续由路由变化产生改变
      const target = $<HTMLElement>(`[title="${episode.title}"]`)[0]
      if (target) target.click()
      return
    }

    try {
      const playUrlData = await API.getEpisodePlayUrl(episode.id)
      if (isDisposed()) return
      if (!player) return
      player.src = playUrlData.url
    } catch (error) {
      if (isDisposed()) return
      player?.message.info(
        getErrorMessage(error, '获取播放地址失败，请刷新页面重新尝试'),
        4000
      )
    }
  }

  try {
    const nextPlayer = await initPlayer(isDisposed, (diff) => {
      startPlay(diff)
    })
    if (isDisposed()) return
    player = nextPlayer
    if (!player) return

    const { animeId } = parsePageId()
    // 切集后重新拉取列表期间先清空，上报逻辑会因取不到 section 而跳过
    currentSections = []
    currentSections = await API.getSctions(animeId)
    sections = currentSections
    if (isDisposed()) return

    await startPlay(0)
  } catch (error) {
    if (isDisposed()) return
    player?.message.info(
      getErrorMessage(error, '页面初始化失败了，请刷新页面重新尝试'),
      4000
    )
  }
}

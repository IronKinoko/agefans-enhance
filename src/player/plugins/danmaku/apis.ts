import { memoize } from 'lodash-es'
import { request, RequestOptions } from '../../../utils/request'
import { Comment, RawComments } from './types'
import { convert32ToHex } from './utils'

// https://api.dandanplay.net/swagger/index.html
// 所有请求经由自建缓存代理（danmaku-worker/），AppId/AppSecret 与每日额度在服务端统一管理。
const WORKER_BASE = 'https://agefans-ddp-danmaku.plana.love'

const client = <T = unknown>(opts: RequestOptions) =>
  request<T>({ ...opts, url: WORKER_BASE + opts.url })

type DDPResult<T> = {
  errorCode: number
  success: boolean
  errorMessage: string
} & T

// 缓存统一在服务端（Worker）做，客户端只负责把失败响应转成异常
async function requestDDP<T>(opts: RequestOptions): Promise<T> {
  const res = await client<T>(opts)
  // Worker 崩溃/网关错误页等非 JSON 响应时 res 为 null 或原始文本，给出可读提示
  if (!res || typeof res !== 'object') {
    throw new Error('弹幕服务返回异常（非 JSON 响应）')
  }
  if ((res as DDPResult<T>).success === false) {
    throw new Error((res as DDPResult<T>).errorMessage)
  }
  return res
}

export async function getComments(
  episodeId: number | string
): Promise<Comment[]> {
  const res = await requestDDP<RawComments>({
    url: `/api/v2/comment/${episodeId}`,
    params: { chConvert: 1, withRelated: true },
  })

  const cmts = res.comments.map((o) => {
    const [time, type, color] = o.p.split(',')

    return {
      mode: ({ 1: 'rtl', 4: 'bottom', 5: 'top' } as const)[type] || 'rtl',
      text: o.m,
      time: parseFloat(time),
      style: { color: convert32ToHex(color) },
    }
  })

  return cmts.sort((a, b) => a.time - b.time)
}

type DDPSearchAnimeResponse = DDPResult<{
  animes: {
    animeId: number
    animeTitle: string
    bangumiId: string
    episodeCount: number
    imageUrl: string
    isFavorited: boolean
    rating: number
    startDate: string
    type: string
    typeDescription: string
  }[]
}>

export async function queryAnimes(anime: string) {
  const res = await requestDDP<DDPSearchAnimeResponse>({
    url: `/api/v2/search/anime`,
    params: { keyword: anime },
  })

  if (!res.success) throw new Error(res.errorMessage)

  const nameCountMap = new Map<string, number>()
  res.animes.forEach((o) => {
    nameCountMap.set(o.animeTitle, (nameCountMap.get(o.animeTitle) || 0) + 1)
  })

  return res.animes.map((o) => ({
    id: o.bangumiId,
    name:
      nameCountMap.get(o.animeTitle)! > 1
        ? `${o.animeTitle}(${o.typeDescription})`
        : o.animeTitle,
  }))
}

type DDPBangumiResponse = DDPResult<{
  bangumi: {
    episodes: {
      episodeId: number
      episodeTitle: string
    }[]
  }
}>

export const queryEpisodes = memoize(async function (animeId: string) {
  try {
    const res = await requestDDP<DDPBangumiResponse>({
      url: `/api/v2/bangumi/${animeId}`,
    })
    return res.bangumi.episodes.map((o) => ({
      id: o.episodeId,
      name: o.episodeTitle,
    }))
  } catch (error) {
    setTimeout(() => queryEpisodes.cache.clear?.(), 100)
    throw error
  }
})

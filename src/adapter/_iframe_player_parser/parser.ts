import { KPlayer } from '../../player'
import { createKPlayer } from '../common/createKPlayer'
import { execInUnsafeWindow } from '../../utils/execInUnsafeWindow'
import { queryDom } from '../../utils/queryDom'
import { sleep } from '../../utils/sleep'
import { wait } from '../../utils/wait'

let player: KPlayer

export const parser = {
  'danmu.yhdmjx.com': async () => {
    function detectLoadError() {
      let timeId = setInterval(() => {
        if (document.body.innerText.includes('动漫专用解析')) {
          clearInterval(timeId)

          const dom = document.querySelector<HTMLHeadingElement>('b h1')!
          const root = document.querySelector<HTMLTableCellElement>('table td')!
          const errorMessage = dom.innerHTML
          root.innerHTML = `
            <style>p,h1{ font-family: 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif'; }</style>
            <h1>动漫解析失败</h1>
            <p>当前时间：<span id="current-time"></span></p>
            <p>检测到页面加载失败，<span id="status">2秒后自动重试</span></p>
            <p>如果一直无法加载，请尝试切换到其他线路</p>
            <p>${errorMessage}</p>
            `

          setInterval(() => {
            document.getElementById('current-time')!.innerText =
              new Date().toLocaleTimeString()
          }, 16)

          setTimeout(() => {
            document.getElementById('status')!.innerText = '正在刷新重试中...'
            location.reload()
          }, 2000)
        }
      }, 16)
      return () => clearInterval(timeId)
    }

    const dispose = detectLoadError()

    const video = await queryDom<HTMLVideoElement>('video')
    video.src = ''
    dispose()

    player = createKPlayer('#player', { eventToParentWindow: true })

    player.src = await execInUnsafeWindow(() =>
      window.v_decrypt(window.config.url, window._token_key, window.key_token)
    )
  },
  'pro.ascepan.top': async () => {
    const video = await queryDom<HTMLVideoElement>('video')
    video.src = ''

    player = createKPlayer('#player', { eventToParentWindow: true })
    player.src = await execInUnsafeWindow(() => window.config.url)
  },
  'sp-flv.com': async () => {
    const video = await queryDom<HTMLVideoElement>('video')

    await wait(() => !!video.currentSrc)
    let url = video.currentSrc

    if (url.startsWith('blob:')) {
      url = await execInUnsafeWindow(() => window.video_url)

      if (url) {
        video.src = ''
        player = createKPlayer('#mplayer-media-wrapper', {
          eventToParentWindow: true,
        })
        player.src = url
      }
    } else {
      video.src = ''
      player = createKPlayer('#mplayer-media-wrapper', {
        eventToParentWindow: true,
      })
      player.src = url
    }
  },
  /**
   * agefans-01
   * @include 43.240.74.134:8443/vip/?url=
   */
  'agefans-01': async () => {
    let url: string = ''
    while (!url) {
      url = await execInUnsafeWindow(() => window.stray?.url)
      await sleep(100)
    }
    $('#artplayer').remove()
    $('body').append('<div id="k-player-container"/>')
    player = createKPlayer('#k-player-container', { eventToParentWindow: true })
    player.src = url
  },
  /**
   * agefans-02
   * @include 43.240.74.134:8443/m3u8/?url=
   */
  'agefans-02': async () => {
    let url: string = ''
    while (!url) {
      url = await execInUnsafeWindow(() => window.art?.hls?.url || window.Vurl)
      await sleep(100)
    }

    await execInUnsafeWindow(() => window.art.destroy(false))

    $('#loading').remove()
    $('body').append('<div id="k-player-container"/>')
    player = createKPlayer('#k-player-container', { eventToParentWindow: true })
    player.src = url
  },
  /**
   * agefans-03
   * @include yyds.wuzhoupai.com:8443/?url=
   */
  'agefans-03': async () => {
    let url: string = ''
    while (!url) {
      url = await execInUnsafeWindow(() => window.stray?.url)
      await sleep(100)
    }

    await execInUnsafeWindow(() => window.art?.destroy(false))

    $('#artplayer').remove()
    $('#loading').remove()
    $('.player-wrapper').remove()
    $('body').append('<div id="k-player-container"/>')
    player = createKPlayer('#k-player-container', { eventToParentWindow: true })
    player.src = url
  },
}

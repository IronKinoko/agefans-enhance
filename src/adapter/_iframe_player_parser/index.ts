import { runtime } from '../../runtime'
import { parser } from './parser'
import './index.scss'

// 这是个解析器网站，里面只有一个播放器。将其替换成 KPlayer
runtime.register({
  domains: [
    'pro.ascepan.top',
    'danmu.yhdmjx.com',
    'sp-flv.com',
    '43.240.74.134',
    '43.240.156.118',
    'jx.ejtsyc.com',
    'jx.wuzhoupai.com',
    'yyds.wuzhoupai.com',
  ],
  opts: [
    {
      test: () => window.location.href.includes('danmu.yhdmjx.com/m3u8.php'),
      runInIframe: true,
      run: parser['danmu.yhdmjx.com'],
    },
    {
      test: () => window.location.href.includes('pro.ascepan.top/player'),
      runInIframe: true,
      run: parser['pro.ascepan.top'],
      setup: () => $('body').addClass('pro-ascepan-top'),
    },
    {
      test: () => !!window.location.href.match(/sp-flv\.com.*url=/),
      runInIframe: true,
      run: parser['sp-flv.com'],
    },
    {
      test: () =>
        !!window.location.href.match(
          /((43\.240\.74\.134)|(43\.240\.156\.118)|(jx\.ejtsyc\.com)|(jx\.wuzhoupai\.com)).*vip.*url=/
        ),
      runInIframe: true,
      run: parser['agefans-01'],
    },
    {
      test: () =>
        !!window.location.href.match(
          /((43\.240\.74\.134)|(43\.240\.156\.118)|(jx\.ejtsyc\.com)|(jx\.wuzhoupai\.com)).*m3u8.*url=/
        ),
      runInIframe: true,
      run: parser['agefans-02'],
    },
    {
      test: () => !!window.location.href.match(/yyds\.wuzhoupai\.com.*url=/),
      runInIframe: true,
      run: parser['agefans-03'],
    },
  ],
  search: {
    getSearchName: () => {
      return new Promise((resolve) => {
        const fn = (e: MessageEvent<any>) => {
          if (e.data.key === 'getSearchName') {
            resolve(e.data.name)
            window.removeEventListener('message', fn)
          }
        }
        window.addEventListener('message', fn)
        parent.postMessage({ key: 'getSearchName' }, '*')
      })
    },
    getEpisode: () => {
      return new Promise((resolve) => {
        const fn = (e: MessageEvent<any>) => {
          if (e.data.key === 'getEpisode') {
            resolve(e.data.name)
            window.removeEventListener('message', fn)
          }
        }
        window.addEventListener('message', fn)
        parent.postMessage({ key: 'getEpisode' }, '*')
      })
    },
  },
})

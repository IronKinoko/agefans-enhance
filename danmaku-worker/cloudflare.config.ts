import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'agefans-danmaku',
    compatibilityDate: '2024-09-23',
    workersDev: true,
    entrypoint: 'src/index.ts',
    env: {
      UPSTREAM: bindings.text('https://api.dandanplay.net'),
      DAILY_QUOTA: bindings.text('2400'),
      CACHE: bindings.kv({
        id: 'e3e449e464164befa9bb852ce145b12f',
      }),
      AGEFANS_LIMITER: bindings.rateLimit({
        namespace: '1001',
        simple: {
          limit: 60,
          period: 60,
        },
      }),
    },
  },
})

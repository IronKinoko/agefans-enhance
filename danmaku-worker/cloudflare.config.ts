import { bindings, defineConfig, triggers } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'agefans-danmaku',
    compatibilityDate: '2024-09-23',
    workersDev: false,
    entrypoint: 'src/index.ts',
    triggers: [triggers.scheduled({ schedule: '0 4 * * *' })],
    observability: {
      logs: {
        enabled: true,
        persist: true,
      },
    },
    env: {
      UPSTREAM: bindings.text('https://api.dandanplay.net'),
      DAILY_QUOTA: bindings.text('2400'),
      DDP_APP_ID: bindings.secret(),
      DDP_APP_SECRET: bindings.secret(),
      DB: bindings.d1({ name: 'agefans-danmaku' }),
      QUOTA_MULTIPLIER: bindings.secret(),
      AGEFANS_LIMITER: bindings.rateLimit({
        namespace: '1003',
        simple: {
          limit: 30,
          period: 60,
        },
      }),
    },
  },
})

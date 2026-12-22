# 开发与验证流程

本文档面向后续接手的 agent，描述本仓库（agefans-enhance 油猴脚本）的本地开发环境、
浏览器验证方式和修改流程规范。按本文操作可以完整复现「改代码 → 编译 → 浏览器实测」闭环。

## 环境信息

### Codex

- 运行环境：Codex CLI / Codex desktop，工作目录即仓库根目录。
- 内置浏览器（in-app browser，browser id 为 `iab`）已预装 **Tampermonkey** 扩展，
  并加载了名为 `agefans-Enhance-Dev.user.js` 的 dev 脚本，指向本地 `dist/index.user.js`。
- 浏览器操作通过 `cua_repl` 工具完成（Playwright 风格的 locator API + 截图）。
  注意：`tab.playwright.evaluate` 在用户脚本作用域执行，`fetch` / `XMLHttpRequest` /
  `localStorage` 等全局对象可能不可用，需要调接口验证时改用终端 `curl` / `python3`。

### 构建（bocchi）

- `pnpm run dev`：启动 bocchi dev，监听 `src/` 变化，自动重新编译输出到 `dist/index.user.js`。
  这是一个**长驻进程**，要用 tty 模式启动并记录 session id，后续通过写 stdin / 轮询查看输出。
- `pnpm run build`：一次性构建。
- `pnpm run lint`：`tsc --noEmit` 类型检查，提交前必须通过。
- 编译失败时 dev 进程不会退出，会在输出里打印 `[!] Error`，**必须检查 dev 输出确认编译成功**，
  否则浏览器里跑的还是旧代码。

### 油猴脚本加载链路

```
src/**/*.ts --bocchi dev--> dist/index.user.js --Tampermonkey--> 浏览器页面
```

- 浏览器不会自动热更新脚本内容，**每次编译完成后必须刷新页面**（`tab.reload()` 或重新 `goto`）。
- 如果用户反馈「看不到效果」，优先检查：dev 进程是否还活着、最近一次编译是否报错、页面是否刷新过。

### 环境前置检查

开始自动化验证前，先确认 Codex 内置浏览器环境可用：

1. 通过 `cua_repl` 检查是否存在 `iab`（in-app browser）：

   ```js
   let state = await cua.getState()
   // browsers 数组中应有 { id, type: "iab", name: "ChatGPT in-app browser" }
   ```

2. 如果没有 `iab`，说明当前环境没有 Codex 内置浏览器，**停下来请用户安装**：

   - 安装 Codex（desktop 或 CLI 均可，需支持内置浏览器）；
   - 在内置浏览器中安装 Tampermonkey（油猴）扩展；
   - 请用户把本仓库的 dev 脚本（指向本地 `dist/index.user.js` 的 userscript）
     安装到 Tampermonkey 中。该脚本已配置为**自动更新**，dev 服务编译后会自动
     应用本地最新代码，agent 无需手动同步脚本内容。

3. 环境就绪后，确认 Tampermonkey 里已启用 dev 脚本（页面控制台出现
   `[agefans-enhance]` 日志即为生效），后续即可按本文流程自动化验证：
   启动 dev 服务修改代码，编译完成后刷新浏览器页面即可看到最新效果。

## 浏览器验证流程

1. 启动 dev（如未运行）：

   ```bash
   pnpm run dev   # tty: true，记住 session id
   ```

2. 获取/创建内置浏览器标签页：

   ```js
   let browser = await agent.browsers.get('iab')
   let tabs = await browser.tabs.list()
   let tab = tabs.length
     ? await browser.tabs.get(tabs[0].id)
     : await browser.tabs.new()
   ```

   标签页可能因回合结束被回收，报 `Tab ... is not part of browser session` 时重新 list/new。

3. 打开目标站点页面（以次元城为例）：

   ```js
   await tab.goto('https://www.cycani.org/anime/3949/play/11')
   await tab.playwright.waitForTimeout(6000) // 等待脚本接管播放器
   ```

4. 用 locator 检查关键状态，而不是只看截图：

   ```js
   let s = await tab.playwright.evaluate(() => {
     const v = document.querySelector('#k-player-wrapper video')
     return { ready: v?.readyState, paused: v?.paused, time: v?.currentTime }
   })
   ```

   - 脚本播放器容器是 `#k-player-wrapper`（plyr），站点原生播放器是 `.art-video-player`。
   - `readyState === 4` 且 `paused === false` 基本可判定播放正常。
   - 视觉确认用 `tab.screenshot()` + `nodeRepl.emitImage`。

5. 查看脚本控制台日志：

   ```js
   let logs = await tab.dev.logs({ limit: 50 }) // 全量
   let errs = await tab.dev.logs({ levels: ['error'], limit: 20 }) // 仅错误
   let dbg = await tab.dev.logs({ filter: '[debug]', limit: 30 }) // 按子串过滤
   ```

6. 需要调站点接口验证数据时，在终端用 curl/python3（带站点要求的请求头），
   不要在 `evaluate` 里发请求。次元城接口示例见「调试技巧」。

## 修改流程规范

1. **先复现**：在内置浏览器里按用户描述的路径复现问题，确认现象与日志，再动代码。
2. **加临时日志定位**：在可疑分支加 `console.log('[debug]', ...)`，dev 编译后刷新页面复现，
   用 `tab.dev.logs({ filter: '[debug]' })` 读输出。定位完成后**必须移除所有调试日志**。
3. **小步修改**：每次只改一个假设点，改完等 dev 输出 `created dist` 再刷新验证，
   避免一次改多处导致无法归因。
4. **完成后自检**：
   - `pnpm run lint` 通过；
   - `git diff` 自查，确认没有遗留 `console.log('[debug]`、注释与代码一致。
5. **不要提交代码**：git commit / push / PR 一律等用户明确要求后再执行，
   修改完成并验证通过后向用户汇报即可。

## 调试技巧（次元城）

- 脚本默认账号（用于自动登录）：`ironuserscripts`，密码见
  `src/adapter/cycanime/play.ts` 的 `DEFAULT_ACCOUNT`。
- 站点接口需要请求头：`x-app-name: cyc_web`、`x-app-version: cycweb`、
  `x-time-zone: Asia/Hong_Kong`；登录接口 `POST /api/auth/login` 返回 token，
  后续请求带 `authorization: <token>`。
- 常用接口：
  - `GET /api/user/histories?page_size=N`：站点观看历史（progress/duration 单位 ms）。
  - `GET /api/videos/{id}/sections?player_code=cychub&page=1&page_size=100`：剧集列表。
  - `GET /api/v2/sections/{sectionId}/play-url`：播放地址（需登录）。
- 站点是 React SPA，路由变化会连续触发多次，适配器侧已做防抖处理（见
  `src/adapter/cycanime/play.ts` 的 `parser`），改动路由相关逻辑时注意保留。
- 站点历史页「继续播放」按钮有两个（封面大按钮带 aria-label、正文小按钮不带），
  拦截/模拟点击时两个都要覆盖。

## 常见坑

- **dev 进程被杀后忘记重启**：用户刷新页面会加载旧 dist 或无脚本，表现为「没效果」。
  重启前用 `pgrep -fl bocchi` 确认进程状态。
- **编译报错但页面还在跑旧代码**：bocchi dev 报错后不退出，务必看 dev 输出。
- **evaluate 作用域受限**：见「环境信息」，接口验证走终端。
- **SPA 路由防抖**：站点跳转会触发多次路由变化，`mountParser`/`parser` 依赖
  `currentParserSession` 和 `getPlayPageKey` 做去抖，改动时不要破坏该机制。

# echan-web

E-chan 作为 **DSH Web 前端插件**运行：她把 echan 的 Live2D 渲染层挂进 dsh 的网页界面右下角，跟随当前
会话做出反应（工具执行 → `focus`，工具失败 → `worried`，回合结束 → 气泡 + `idle`）。

> 仅本地使用：不发布到 npm、不推 GitHub。`dsh-plugin/` 已加入 `.gitignore`。

## 包结构（这是一个自包含的 dsh 插件）

```
dsh-plugin/
  package.json           name/version/dsh.bundle.patch/files/scripts
  cordis.patch.yml       bundle patch：把 echan-web 插进 profile 的层栈
  server/
    index.js             cordis 插件：注入脚本、挂路由、监听 session 事件
    observe.js           session 事件 → hook 事件（自带，不依赖 echan 仓库）
    routes.js            路由表与 API
    state.js             单调 seq 的事件日志
    files.js             静态资源白名单、Range、Host/Origin 校验
    paths.js             数据目录规则（Windows/macOS/Linux）
    settings.js          web 设置持久化、OpenAI TTS 端点与路径工具
  client/
    widget.js            浮层容器、拖动/缩放、正式右键菜单与设置对话框
    host.js              window.echanHost 的浏览器实现（含 TTS/降级音频播放）
    overlay.css          渲染层样式的容器单位版本
    app/                 ← 构建产物：从 echan 源码复制而来，不入库
      renderer/*.js      渲染层（含字体）
      shared/*.js        渲染层 import 的共享模块
      motions.json       cue/state/hooks 定义
  scripts/build.mjs      从 ../src 复制渲染层（按 import 闭包）
  test/mapping.test.mjs  服务端单测
```

**包内不含模型。** 模型是「仅个人本地使用」的美术资源，由 `echan fetch` 装到用户数据目录，
插件只在本地伺服：

- Windows `%APPDATA%\echan\model`
- macOS `~/Library/Application Support/echan/model`
- Linux `$XDG_CONFIG_HOME/echan/model`（默认 `~/.config/echan/model`）

同一份包在 Windows / Linux / macOS 都能跑：只用 Node 标准库 + 浏览器，没有 Electron、没有平台
API、没有端口写死（挂在 dsh 自己的 webServer 上）。

## 构建与安装

```bash
cd dsh-plugin
node scripts/build.mjs      # 从 ../src 生成 client/app
```

三种安装方式，任选其一：

```bash
# 1) 开发用：link 到工作目录，改完重启 dsh 即生效
dsh plugin --profile web add link:D:/projects/e_chan/echan/dsh-plugin

# 2) 打包安装（自包含；prepack 会自动重新 build）
cd dsh-plugin && npm pack            # -> echan-web-0.1.0.tgz
dsh plugin --profile web add file:D:/projects/e_chan/echan/dsh-plugin/echan-web-0.1.0.tgz

# 3) 将来若发布 npm，命令与 2 相同：
dsh plugin --profile web add echan-web
```

卸载：

```bash
dsh plugin --profile web remove echan-web
```

`dsh web` 每次启动的 token 不同，浏览器首次访问用日志里打印的 `?token=…` 链接。

验证：

```bash
curl -s http://127.0.0.1:3080/echan/api/ping.json
# {"ok":true,"plugin":"echan-web","model":true,"built":true}
```

`model:false` → 先跑一次 `node cli/echan.js fetch`；`built:false` → 忘了 `node scripts/build.mjs`。

### 改了 echan 的渲染层之后

`client/app` 是复制品，不会自动跟随。改了 `src/renderer/*` 或 `src/shared/*` 之后：

```bash
node dsh-plugin/scripts/build.mjs   # 然后重启 dsh
```

`npm pack` 的 `prepack` 也会跑一次 build，所以发出去的包总是最新的。

## 为什么是「服务端插件 + 自带客户端资源」

dsh 有两种客户端扩展方式：

| 方式                                           | 形态                                                              | 本项目                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `dsh.client` 官方客户端扩展                    | React 组件 + `slots.inject('settings.section', …)` 之类的具名插槽 | 不适用：渲染层是原生 DOM/Canvas，没有 React 依赖，也没有可用的「全局浮层」插槽 |
| 服务端插件 + `webserver/index-inject` 注入脚本 | 插件注册路由，自己把脚本塞进页面                                  | **采用**，与 `dsh-whale-widget` 同一套做法                                     |

`dsh-whale-widget`（跨 Windows/Linux 运行）就是后者：`dsh.bundle.patch` + `main` + `files` +
自带客户端 JS + `webServer.register` 精确路由。本项目的包结构照着它对齐，额外多了一层
「渲染层从 echan 源码构建进来」的自包含处理。

## 工作方式

```
dsh web (server)                        浏览器（dsh 页面）
┌──────────────────────────────┐        ┌────────────────────────────────┐
│ echan-web cordis 插件         │        │ 注入的 <script src=/echan/widget.js>
│  ├ webserver/index-inject    │───────▶│  └ #echan-root 容器（透明浮层）  │
│  ├ webServer.register(...)   │        │     └ echan renderer.js         │
│  │   /echan/app/renderer/*   │◀───────│        + avatar/bubble/pointer  │
│  │   /echan/app/shared/*     │        │     └ window.echanHost (shim)   │
│  │   /echan/app/model/*      │        │                                │
│  │   /echan/api/state.json   │◀─轮询──│  400ms 拉一次增量事件           │
│  │   /echan/api/command      │◀─POST──│  右键菜单 / 指令                │
│  └ on('session/event')       │        └────────────────────────────────┘
│      └ server/observe.js
└──────────────────────────────┘
```

- **渲染层零复制**：`client/app` 由构建脚本从 `src/` 复制，浏览器直接按 ESM 加载，没有打包器。
- **事件复用**：`server/observe.js` 与 Electron 版同样的 session 事件判据（工具调用、工具失败、
  回合正常结束、审批），只是把结果写进内存状态而不是发命名管道。
- **状态是事件日志**：`/echan/api/state.json?since=<seq>` 返回 `seq` 之后的事件。

## 对 echan 本体做的几处小改动

浏览器里没有 `echan://` 协议，也没有「窗口」，所以共享代码改了几处，Electron 版行为不变：

| 文件                       | 改动                                                                                           | 原因                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `src/renderer/renderer.js` | 模型 URL 改用 `new URL('../model/', import.meta.url)`                                          | 模块相对解析，两个宿主都成立                                           |
| `src/renderer/renderer.js` | 无条件 `window.__echan = avatar`                                                               | 宿主拿到 `run` / `bubble` 的句柄                                       |
| `src/renderer/bubble.js`   | `createBubble(el, viewport?)`，默认仍是 `window`                                               | 浮层比窗口小，气泡按浮层尺寸排版                                       |
| `src/renderer/pointer.js`  | 指针捕获/滚轮/右键只在事件目标为 canvas 时生效；菜单位置传给宿主；点击反应通知 `host.interact` | 网页菜单浮在她身上时不会被 canvas 抢走点击；网页宿主播放预生成互动音频 |

`src/renderer/style.css` 没有改动；网页里用的是 `client/overlay.css`——同一套样式，作用域限定
`#echan-root`，尺寸换成容器查询单位（`cqw`/`cqh`）。

## 路由

| 方法     | 路径                            | 说明                                                |
| -------- | ------------------------------- | --------------------------------------------------- |
| GET      | `/echan/widget.js`              | 被注入的引导脚本                                    |
| GET      | `/echan/client/host.js`         | `window.echanHost` 的浏览器实现                     |
| GET      | `/echan/client/overlay.css`     | 浮层样式                                            |
| GET      | `/echan/app/renderer/*`         | 渲染层 JS/字体（构建产物）                          |
| GET      | `/echan/app/shared/*`           | 渲染层 import 的共享模块                            |
| GET      | `/echan/app/model/*`            | 用户数据目录里的模型（带 Range）                    |
| GET      | `/echan/api/config.json`        | motions + 用户 cue + `hooks` 映射                   |
| GET      | `/echan/api/state.json?since=N` | 轮询：`seq` 之后的事件                              |
| POST     | `/echan/api/command`            | `{"command":{"cue":"teasing"}}` 等控制指令          |
| POST     | `/echan/api/ui`                 | `{"bubble":false,"mute":true}`                      |
| POST     | `/echan/api/event`              | 浏览器回报 `ready`                                  |
| GET      | `/echan/api/settings`           | 读取语音/降级合成设置                               |
| POST     | `/echan/api/settings`           | 保存设置到 `<data>/web-settings.json`               |
| GET      | `/echan/api/voices`             | 列出 `<data>/models/voices/*.voice.gguf`            |
| POST     | `/echan/api/voice/check`        | 检查参考音频路径是否存在及大小                      |
| POST     | `/echan/api/tts`                | 代理到配置的 OpenAI 兼容 `/v1/audio/speech`         |
| POST     | `/echan/api/tts/generate`       | 调用 TTS 并把结果保存为 WAV/MP3 到磁盘              |
| GET/POST | `/echan/api/alert-audio`        | 读取 `ask`/`done` 自备音频（POST 可带表单设置覆盖） |
| GET/POST | `/echan/api/interaction-audio`  | 读取点击互动预生成音频（`?kind=pat/shy/surprised`） |
| GET      | `/echan/api/fallback-vowel`     | 读取 TTS 预生成的降级元音样本（`?vowel=o`）         |

所有可访问的文件在插件启动时枚举成固定路径表，请求只是查表，因此不存在路径穿越。

## 安全

- 只服务回环地址：校验 `Host` / `Origin` / `Sec-Fetch-Site`；需别的来源时设 `ECHAN_TRUSTED_HOSTS`
  （逗号分隔）。
- 写接口在 dsh 的鉴权之后：**`POST` 需要浏览器 cookie**。外部脚本必须带 dsh 的 token。
- 模型只在数据目录本地伺服，不随包分发。

## 使用

- 右下角出现她；**拖动**移动，**滚轮**缩放（0.5–1.5），位置、缩放和贴边状态存 `localStorage`。
  拖到屏幕左/右/上/下边缘会自动吸附贴壁，窗口缩小或放大时都保持所贴的边；拖离边缘后恢复绝对定位。
- 只有她的**不透明像素**接收鼠标，其余区域点击照常落到下面的页面。
- **右键**打开菜单（出现在鼠标附近）：分组条目、**动作与表情**与**大小**二级菜单、气泡/语音开关、
  **静音总结朗读**、**静音提示音**、停止朗读、设置、回到右下角、隐藏。点击菜单外或她身上的任意像素、
  按 Esc 都会关闭菜单。
- **点击互动**：单击头部 = `pat`，单击身体 = `shy`，双击 = `surprised`；同时显示对应气泡并播放
  `<data>/interactions/*.wav` 预生成音频（点击时不调用 TTS）。点击优先级最高：正在朗读会先停止
  当前朗读，再播互动音；互动播放期间新的自动朗读（提示音/回复）会等它播完，hook 表情不会打断它。
  互动不受「静音总结朗读」「静音提示音」影响；菜单「语音」关闭时只显示气泡不出声。
- 隐藏后右下角留一个 `E` 按钮，点一下回来。

### 设置与语音

**设置…** 打开对话框，设置保存在 `<data>/web-settings.json`（与模型同目录）：

- **语音播报**：回复完成时调用 OpenAI 兼容的 `/v1/audio/speech`。可填基础地址（自动补全
  `/v1/audio/speech`）、API Key、模型、音色、响应格式（`pcm` 用于 speech.cpp，或 `wav`/`mp3`）、
  语速，以及高级附带的 JSON 请求字段。
- **声音克隆**：填写磁盘上的参考音频路径（绝对路径、`~` 或相对 echan 数据目录）与参考文本；检查
  按钮会验证文件并显示大小。请求会附带 `reference_audio` 路径、`reference_wav_base64`（音频内容
  base64，兼容 VoxCPM2 这类远程 TTS）与 `reference_text` 字段；需要 `prompt_text` 续写模式时可在
  高级字段里显式传入。也可从 `models/voices/` 已导入的 `.voice.gguf` 里点选音色名。
- **降级合成**：后端不可用或未配置时，用元音占位音继续朗读并驱动口型；可调元音
  （o/a/e/i/u）、基频、语速（字符/秒）和音量。设置里的「用 TTS 合成元音并保存」会用当前后端
  生成五个元音样本并保存到 `<data>/fallback/vowels/*.wav`；存在时降级播放优先使用这些 TTS 样本
  （同样受基频/语速/音量控制），否则回落到浏览器本地振荡合成；「试听降级音」会显示实际来源。
- **提示音**：需要用户回答（`approval/request` 审批或 `user-questions/request` 提问）时播放
  `ask` 提示音，任务正常结束（`stop`）时播放 `done` 提示音；各自可启用、选择方式（`auto` 自动走
  语音后端、失败用降级音；`placeholder` 始终用占位元音；`file` 播放自备音频文件）并编辑提示文本，
  也能在对话框里单独试听。`file` 模式可填写磁盘路径（绝对路径、`~` 或相对 echan 数据目录），
  并支持用当前 TTS 后端直接「生成并保存」成 WAV 到该路径。任务结束时先播 `done` 提示音，再朗读
  回复总结。
- **互动反应**：配置单击头部 / 单击身体 / 双击的气泡文本与预生成音频路径（默认
  `<data>/interactions/{pat,shy,surprised}.wav`）。每个反应有「生成并保存」与「试听」；点击时直接
  读取已保存文件，不会现场合成。修改气泡文本后可重新生成音频保持同步。
- **两种静音互不影响**：菜单里的「静音总结朗读」只阻止回合结束的回复朗读，「静音提示音」只阻止
  `ask` / `done` 提示音；两者都不影响另一个，也不影响点击互动。
- **试听**：保存前就能用当前表单设置测试走后端还是降级路径；试听区也能把任意文本用 TTS 合成并
  保存为占位音频。
- 打开设置对话框时会暂停 Live2D 渲染循环，关闭后恢复，避免设置页卡顿。

浏览器首次播放需要一次用户手势（点击页面即可解锁 AudioContext）。

## 测试

```bash
cd dsh-plugin && node --test test/mapping.test.mjs
```

覆盖：注入只加一行、session 事件 → `pre_tool` / `post_tool_error` / `stop` 的映射、中断回合不说话、
`since` 增量、命令入队、非本机 Host 被拒、UI 开关持久化、设置读写/路径检查/TTS 错误路径、
node 专用模块不出现在浏览器路径上。

## 已知限制

- 语音只朗读回合结束时气泡里的回复文本，不包含 Electron 版的语音标签、回复摘要与进度播报。
- 语音克隆字段名固定为 `reference_audio` / `reference_text`；不同兼容后端若用别的字段名，请通过
  设置里的「附加请求字段」补齐。
- 点击互动不会实时合成：若修改了互动气泡文本，需要点「生成并保存」更新对应音频；文件缺失时会
  退化为只显示气泡。
- 浏览器自动播放策略：页面没有任何交互时 AudioContext 会被挂起，点一下页面即可恢复。
- **单浮层**：所有会话共用一块，跟随最近的事件。
- **`defined` 不落盘**：网页里 `define … save` 只影响当前页面，不写 `motions.user.json`。
- 点击与拖动有约一帧延迟：`pointer-events` 按她在指针下的 alpha 每帧切换。

## 排错

| 现象                        | 检查                                                                      |
| --------------------------- | ------------------------------------------------------------------------- |
| 启动日志 `failed to import` | 包内是否缺 `client/app`（重跑 `scripts/build.mjs`）                       |
| `ping` 里 `built:false`     | 同上                                                                      |
| `ping` 里 `model:false`     | `node cli/echan.js fetch`                                                 |
| 页面里没有她                | 控制台看 `/echan/widget.js` 是否 404                                      |
| 点击穿透异常                | 移开指针后 `#echan-root` 的 `pointer-events` 是否变回 `none`              |
| 插件没加载                  | `dsh web --dump-config` 里找 `echan-web`，或看启动日志 `did not activate` |

## 授权

包里的 `LICENSE` 是 echan 仓库的 MIT + 模型声明：MIT 覆盖程序（含 `motions.json`），**不覆盖**
E-chan 模型与美术资源。字体 Yusei Magic 走 SIL OFL 1.1，`client/app/renderer/fonts/OFL.txt` 随包附带。
PSD2Live 运行时（`p2l.js` / `p2l_runtime.wasm`）来自用户数据目录，不在包内。

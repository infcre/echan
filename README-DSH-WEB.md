# echan + DSH Web 插件（fork 说明）

这是 [echan](https://github.com/shino369/echan) 的个人 fork，在保留原有 Electron 桌面助手的前提下，
新增了一个 **DeepSeek Harness（dsh）Web 前端插件**形态：她作为浮层活在 dsh 的网页界面右下角，
跟随当前会话做表情、动作和气泡。

上游作者：shino369（MIT）。模型与美术资源不随仓库分发，见文末「授权」。

---

## 这个 fork 加了什么

| 位置                                           | 内容                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `dsh-plugin/`                                  | dsh 插件（服务端 cordis 插件 + 浏览器浮层），自包含、可 `npm pack`；正式右键菜单与设置面板 |
| `dsh-plugin/`                                  | OpenAI 兼容 TTS 语音播报、参考音频克隆字段、元音降级合成（可用 TTS 预生成并保存样本）      |
| `src/renderer/renderer.js`                     | 模型 URL 改为模块相对解析；无条件暴露 `window.__echan`（宿主句柄）                         |
| `src/renderer/bubble.js`                       | `createBubble(el, viewport?)` 增加可注入视口，默认行为不变                                 |
| `src/renderer/pointer.js`                      | 仅 canvas 目标触发捕获/滚轮/右键，并把菜单位置坐标传给宿主                                 |
| `.gitignore` / `.eslintrc` / `.prettierignore` | 让 `dsh-plugin/` 纳入仓库，同时忽略构建产物                                                |

桌面版（`electron .` / `echan avatar on`）的行为与上游一致，插件的改动是向后兼容的。

## 目录

```
.
├── src/                   上游代码（主进程、渲染层、共享模块、语音等）
├── cli/                   上游 CLI（fetch / avatar / cue / state / snapshot …）
├── hooks/echan/           上游 hook（dsh / claude / codex / agy）
├── dsh-plugin/            ★ 本 fork 新增：DSH Web 插件
│   ├── package.json       name/version、dsh.bundle.patch、files、scripts
│   ├── cordis.patch.yml   bundle patch
│   ├── server/            index / observe / routes / state / files / paths / settings
│   ├── client/            widget.js / host.js / overlay.css
│   │   └── app/           ← 构建产物（git 忽略），由 scripts/build.mjs 生成
│   ├── scripts/build.mjs  从 ../src 复制渲染层（按 import 闭包）
│   ├── test/              服务端单测（node --test）
│   └── README.md          插件自己的详细文档
└── README-DSH-WEB.md      本文件
```

`dsh-plugin/README.md` 里有插件的路由、安全模型、限制和排错表；这里讲的是「怎么把这套东西搬到另一台设备」。

## 新设备起步

### 依赖

- Node ≥ 24（上游要求）、pnpm 12
- dsh（DeepSeek Harness），带 web 前端
- 桌面版另需 Electron（`pnpm install` 会装，pnpm 12 若不下载二进制则手动
  `node node_modules/electron/install.js`）

### 第一次跑起来

```bash
git clone <你的 fork>
cd echan
pnpm install

# 1) 模型（仅个人使用，不进仓库）
node cli/echan.js fetch          # 装到用户数据目录

# 2) 构建插件要伺服的渲染层副本
node dsh-plugin/scripts/build.mjs

# 3) 装插件（绝对路径）
dsh plugin --profile web add link:$PWD/dsh-plugin
#   Windows: dsh plugin --profile web add link:D:/path/to/echan/dsh-plugin

# 4) 起 dsh web，用日志里的 ?token= 链接打开
dsh web
```

浏览器打开后会看到右下角的她；`curl -s http://127.0.0.1:3080/echan/api/ping.json` 应返回
`{"ok":true,"plugin":"echan-web","model":true,"built":true}`。

数据目录（`echan fetch` 的落点、`motions.user.json`）：

| 平台    | 路径                                  |
| ------- | ------------------------------------- |
| Windows | `%APPDATA%\echan`                     |
| macOS   | `~/Library/Application Support/echan` |
| Linux   | `${XDG_CONFIG_HOME:-~/.config}/echan` |

### 插件安装的三种方式

```bash
# 开发：link，改完重启 dsh 即生效（记得先重新 build）
dsh plugin --profile web add link:/abs/path/to/echan/dsh-plugin

# 打包：自包含，prepack 会自动 build
cd dsh-plugin && npm pack
dsh plugin --profile web add file:/abs/path/to/echan-web-0.1.0.tgz

# 将来发布 npm 后
dsh plugin --profile web add echan-web
```

卸载：`dsh plugin --profile web remove echan-web`。

## 日常开发

改了渲染层（`src/renderer/*`、`src/shared/*`）之后，插件伺服的是一份复制品，必须重建：

```bash
node dsh-plugin/scripts/build.mjs   # 然后重启 dsh
```

改了 `dsh-plugin/` 自身（server/client）不需要 build，重启 dsh 即可。

检查：

```bash
pnpm typecheck && pnpm lint && pnpm format:check
cd dsh-plugin && node --test test/mapping.test.mjs
```

（`test/voice/voice.test.js` 里有一条用例在本机因 Node 子进程崩溃 `0xC0000409` 失败，
与本次改动无关，用 `git stash` 在干净代码上可复现。）

## 桌面版仍然可用

```bash
pnpm start                      # 或 node cli/echan.js avatar on
node cli/echan.js cue smile
node cli/echan.js state outfit=pop
```

与插件互不依赖：桌面版走命名管道 + IPC，插件走 dsh 的 HTTP。两边共用同一套渲染层与动作配置。

## 与上游的已知差异

- `src/renderer/renderer.js` 用 `import.meta.url` 解析模型路径（上游是相对文档 URL 的
  `'../model/…'`）。Electron 里两者等价。
- `window.__echan` 现在总是暴露（上游只在 `?e2e=1` 时）。这是插件拿 `run` / `bubble` 句柄的方式。
- `bubble.js` 多一个可选 `viewport` 参数，默认仍是 `window`。
- `pointer.js` 只对 canvas 目标做指针捕获/滚轮/右键，并传菜单位置；点击反应通过可选
  `host.interact` 交给网页宿主播放预生成互动音频，Electron 的 canvas 仍是唯一目标。
- 插件支持设置面板、OpenAI 兼容语音、本地元音降级音与点击互动预生成气泡/音频，但不含
  `define … save` 落盘、单浮层。详见 `dsh-plugin/README.md`。
- 浮层拖到屏幕边缘会自动吸附贴壁，浏览器窗口缩小或放大时都保持所贴的边；拖离边缘后恢复绝对定位。

## 授权

- 代码与 `motions.json`：MIT（见 `LICENSE` 上半部分）。
- **E-chan 模型与美术资源：仅限个人本机使用，不随仓库分发。** 用 `node cli/echan.js fetch` 获取，
  或 `echan import` 导入自己的模型。迁移到自己的另一台设备属于个人本地使用，但不要公开分发。
- Yusei Magic 字体：SIL OFL 1.1（`src/renderer/fonts/OFL.txt`）。
- PSD2Live 运行时（`p2l.js` / `p2l_runtime.wasm`）：MIT，随模型目录一起从上游发布物获取。

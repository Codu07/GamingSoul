# Gaming Soul

Gaming Soul 是陪玩家玩游戏的桌面 AI 伙伴。Windows 文字版支持配置模型、聊天、按需查看游戏窗口、比较装备和连续追问。独立的 Bot Core 仍可在终端运行。桌宠、语音、手柄和安装包留到第三阶段。

## Windows 桌面版

开发环境需要 Node.js 24+、Rust 1.89+（MSVC）、Visual Studio C++ Build Tools、Windows SDK 和 WebView2。窗口捕获使用 Windows Graphics Capture。当前在 Windows 11 验证。

```sh
npm ci
npm run dev:desktop
```

1. 首次打开默认离线演示，无需 Key。点「比较装备」填入示例问题，按 Enter 发送。点左侧「游戏画面」可换样图 A、B、C。演示模式只识别三张样图，选真实窗口可在本机验证能否收到画面。
2. 打开「设置」，选择 DeepSeek 或 Kimi，保留推荐型号或填写模型 ID，输入 API Key。点「测试连接」会先发一句文字，再按需用内置样图 A 验证工具调用与图像回答。测试不读取游戏窗口，不进入聊天历史。测试与正式对话可能收费。
3. 点击「保存并返回」，在「游戏画面」选择游戏窗口。保持窗口可见，展开对比面板再问「这件换吗？」。只有模型需要时才抓一帧。后续问题可能再次传送历史画面。点回答下方的耗时可查看本题计数。若无法看图，关闭「按需看图」并保存，即可使用纯文本模式。
4. 等待时可停止回答并改问。出错后可手动重试。切换设置页不结束对话。结束会话、关闭目标窗口、切换游戏或应用新模型配置会清空会话。关闭主窗口退出程序。

桌面配置位于 `%LOCALAPPDATA%\com.gamingsoul.desktop\preferences.sqlite3`。密钥经 Windows DPAPI 按当前账户加密，可在设置中替换或移除。桌面程序不会导入 CLI 的 `config/keys.local.json`。游戏窗口、对话和画面不写入数据库。桌面版关闭文件和 PowerShell 工具，纯文本模式关闭所有工具。

`npm run build:desktop` 生成 `src-tauri/target/release/gaming-soul.exe`。本阶段可直接双击运行，仍需保留项目目录、已安装的 npm 依赖和系统 Node.js。验证结果和复测方法见[第二阶段记录](./docs/desktop_validation_v0_1.md)。

## 在终端用 Mock 运行

需要 Node.js 24 或更新版本。在项目根目录执行以下命令。

```sh
npm ci
npm run dev:core
```

输入下面的内容，每次等待一条回答。默认使用本地模拟服务，无需 Key。图像来自 [fixtures](./fixtures/README.md)，不会捕获桌面。

```text
今天我想玩稳一点。
/panel A
这件换吗？
那我只刷小怪呢？
/panel B
再看这件，还是求稳。
/panel C
现在这件呢？
/quit
```

| 终端命令 | 作用 |
| --- | --- |
| `/panel A`、`/panel B`、`/panel C`、`/panel fail` | 选择下次工具调用返回的面板，或模拟截图失败。选择面板本身不会发图 |
| `/provider kimi`、`/provider deepseek` | 切换服务商并开始新对话，保持当前 Mock 或真实模式 |
| `/cancel` 或 Ctrl+C | 取消生成中的回答 |
| `/end` | 清空当前会话，下一条输入开始新对话 |
| `/help`、`/quit` | 查看帮助、退出 |

## 使用真实模型

[config/models.json](./config/models.json) 集中设置默认服务商、接口、模型、看图开关、思考强度、超时和调用上限。第一阶段已用 DeepSeek 完成真实联测，Kimi 暂时只做 Mock 验证。

| 配置名 | 模型 ID | 接口 | 说明 |
| --- | --- | --- | --- |
| `deepseek` | `deepseek-flash` | `https://api.deepseek.com` | [DeepSeek 图像理解](https://api-docs.deepseek.com/zh-cn/guides/vision/) |
| `kimi` | `kimi-k3.2-flash` | `https://api.moonshot.cn/v1` | [Kimi K3.2 Flash 文档](https://platform.kimi.com/docs/guide/kimi-k3-2-flash-quickstart) 当前标注尚未开放公共 API。使用低推理强度，不自动换型号 |

1. 如果 `config/keys.local.json` 不存在，复制 [config/keys.example.json](./config/keys.example.json) 为该文件。只填写所选服务商的字段。此文件由 Git 忽略，采用本地明文配置。
2. 使用 `--live` 显式启动真实调用。下面命令任选一个。更改配置后重启程序。
3. 输入问题。每次真实请求都可能产生费用。会话越长，随请求发送的历史消息和图片越多。

```sh
npm run dev:core -- --live --provider deepseek
npm run dev:core -- --live --provider kimi
```

可加 `--text-only` 测试纯文本模式。只有启用图片的配置才注册 `capture_screen()`。

## 会话和上下文

一个会话复用一个 Pi Agent，系统消息和工具声明只在会话开始时初始化。每个问题按以下顺序追加，工具调用可以有零轮或多轮。

```text
system
  user → (assistant 调用工具 → tool 结果)* → assistant 最终回答
  user → (assistant 调用工具 → tool 结果)* → assistant 最终回答
```

工具结果、截图和回答原文都保留在同一段历史中。取消会终止正在进行的请求，已经进入上下文的消息仍保留。`/end` 或切换服务商开启新会话。

每题最多新截一张图。`captures` 统计新截图数量，`imagesSent` 统计本题各次模型请求实际携带的图片总数，包括历史图片。因此追问可以是 `captures=0`、`imagesSent=1`。

## 操作本机文件

DeepSeek 和 Kimi 均可调用 Pi 原生文件工具，纯文本模式也可使用。相对路径从 Bot Core 的启动目录解析，也可以指定绝对路径。文件操作会影响本机文件，读取结果进入会话，LIVE 模式下会随请求发给所选模型。

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `ls` | 可选 `path`、`limit` | 列出指定目录，默认列出启动目录 |
| `read` | `path`，可选 `offset`、`limit` | 读取文件，文本可从指定行开始读取，首行编号为 1 |
| `write` | `path`、`content` | 新建文件并创建所需目录，目标已存在时覆盖全文 |
| `edit` | `path`、`edits` | 按 `oldText` 与 `newText` 局部替换，原文片段须唯一，多处修改不能重叠 |

包含写入或编辑的同批调用按顺序执行。可以在同一会话里先让 Bot 查看配置，再让它只改一个指定值并读回核对。`node --test test/files.test.ts` 用 Mock 对话和临时文件验证此流程。

## 在 Windows 上使用 PowerShell

Bot Core 在 Windows 上给 DeepSeek 和 Kimi 都注册 [Pi 原生 PowerShell 工具](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/tools/powershell.ts)，纯文本模式也能使用。命令直接在运行 Bot Core 的电脑上执行，可以读写文件、检查进程或启动应用。命令和返回给模型的输出会进入本次会话，在 LIVE 模式下随对话发给模型服务商。

启动 `node src/cli.ts --live --provider deepseek` 后可以说“帮我用 PowerShell 查看本机 PowerShell 版本”。默认 Mock 对这个示例也会运行真实的只读版本查询，其他自然语言操作需要真实模型。

- `powershell` 接受 `command` 字符串和可选的 `timeout` 秒数。每次从 Bot Core 的启动目录开启独立进程。同批命令按顺序执行。跨调用请用绝对路径。
- [配置文件](./config/models.json) 中 `powershell.enabled` 默认开启，`maxCalls` 默认每题 4 次，`timeoutMs` 默认单次最长 30 秒。修改配置后重启。
- `/cancel` 会中止正在执行的命令，已经产生的文件变更会保留。`powershellCalls` 统计执行次数，`powershellErrors` 统计失败的调用。

## 搜索攻略和阅读网页

用 `npm run dev:core -- --live --provider deepseek` 启动，直接用自然语言提问。模型根据问题决定查资料、读网页或直接回答。用下面两句话可以分别验证搜索后读取原文和直接阅读链接。

```text
请搜索《博德之门3》8号补丁公告，打开拉瑞安官网原文确认新增了几个子职业，给出一句话和出处。
请读 https://baldursgate3.game/news/the-final-patch-new-subclasses-photo-mode-and-cross-play_138 并总结这次更新的三个主要功能。
```

- `web_search` 调用 [DeepSeek Search](https://api-docs.deepseek.com/zh-cn/guides/search/)，返回会话内编号、站点、标题、日期和摘要。加点查询额外寻找逐级表，最多附一篇正文节选。
- `web_fetch` 调用 [DeepSeek Fetch](https://api-docs.deepseek.com/zh-cn/guides/fetch/)，用来源编号或玩家给的 URL 读取网页，可用关键词定位段落。读取失败可在预算内改查其他匹配来源。界面附加的链接不会写回模型答复。
- 两个工具复用 DeepSeek 的 Key，独立接口可能另行计费。纯文本模式也可联网。Mock 模式只访问本机模拟服务，Kimi 配置不调用 DeepSeek。
- [模型配置](./config/models.json) 的 `web` 段默认开启，每题最多访问 4 次，每次超时 6 秒。单次搜索最多 5 条，每条摘要最多 200 字符，单次读取最多 2,600 字符。设置 `enabled` 为 `false` 后重启可关闭。
- `searches`、`fetches` 统计实际请求数，`webErrors` 统计失败的工具调用。`webTrace` 按发起顺序列出查询词或页面、耗时、接口状态、结果编号和错误。服务商抓取接口的 404 只说明本次读取失败。
- `web.officialSites` 为补丁查询提供官网域名。`web.lowTrustDomains` 所列站点及其子域名排到结果末尾，跳过自动正文节选。模型仍可读这些页面以寻找线索，引用时会显示提示。

## 构建与验证

| 命令 | 范围 |
| --- | --- |
| `npm test` | Bot Core 与桌面前端的 TypeScript 类型检查，运行 Node 离线测试 |
| `npm run test:desktop` | 前端类型检查与构建、连接能力与异常、Rust 宿主、密钥、子进程和样图回归 |
| `npm run test:window` | 需要可交互的 Windows 桌面，自动打开并关闭两个独立练习窗口，验证单帧捕获和会话生命周期 |
| `npm run test:core` | 真实 Pi 循环、本机 HTTP 流式 Mock、取消、工具异常及 JSONL 子进程 |
| `npm run test:session` | 本机 Mock 核对同一会话中的 Pi 历史和实际请求，打印消息顺序及每次请求的消息数，无需 API Key |
| `node --test test/powershell.test.ts` | Windows 上通过 Mock 对话调用真实 PowerShell，验证临时文件读写、超时和取消 |
| `npm run test:search` | 用两条独立的[攻略用例](./test/cases/search.test.ts)从 Bot 对话入口验证搜索、读取与引用流程，默认 Mock |
| `npm run test:search -- --live` | 两题各启一个独立 CLI 会话，使用真实 DeepSeek，打印调用记录、回答与人工复核项。自动检查不能判定技能顺序是否正确 |
| `npm run test:vision` | 两套配置各跑一遍模拟样图脚本 |
| `npm run test:vision -- --live --provider deepseek` | 使用 DeepSeek 真实接口运行六题，按[样图说明](./fixtures/README.md)核对回答 |
| `npm run test:vision -- --live --provider kimi` | 使用 Kimi K3.2 Flash 真实接口运行相同脚本 |
| `npm run build` | 输出到 `dist/`，可从项目根目录运行 `node dist/src/cli.js` |

Mock 通过回环地址接收实际 Chat Completions 请求，返回预设的 SSE 消息与工具调用。它按样图内容匹配预设答复，Token 数也是模拟值。真实模型何时看屏、能否识别属性和给出合理建议需要另外验证。

## 开发资料

- [第二阶段进度与整体开发计划](./docs/development_plan_v0_1.md#desktop)
- [Bot Core 消息协议](./docs/bot_core_protocol_v0_1.md)
- [系统架构](./docs/system_architecture_v0_1.md) · [产品需求](./docs/product_design_v0_1.md) · [架构审查](./docs/architecture_review_v0_1.md)

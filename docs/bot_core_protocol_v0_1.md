# Bot Core 消息协议 v0.1

独立调试 CLI 时，从项目根目录启动 `node src/cli.ts --jsonl --provider kimi`，构建后可换成 `node dist/src/cli.js --jsonl --provider kimi`。CLI 默认使用本机 Mock。真实请求加 `--live`，只使用[所选服务商的配置](../README.md)。也可用 `npm run --silent core:jsonl` 避免 npm 启动信息进入标准输出。

标准输入、输出使用 UTF-8 JSONL，一行一个对象。标准错误用于启动错误。一个进程维护一段当前会话，同一会话中 `messageId` 为宿主生成的非空唯一字符串。提交按顺序处理，结果回传、取消和结束会话立即处理。语音转写与键盘共用 `message.submit`。

## 第二阶段桌面入口

Rust 运行 `node src/desktop.ts`。桌面入口与 CLI 复用下述 Session 消息，额外接受两个仅用于进程控制的输入。CLI 的 `--jsonl` 行为保持不变。

- `session.start` 在首条聊天消息前初始化一次。宿主从 SQLite 读取配置，经 stdin 传入 `profile`，包含 `provider`、`model`、`vision` 和 `key`。桌面端必须提供密钥，缺失时禁止发送，不回退到 CLI 密钥或模拟回答。不得记录控制消息原文。
- `settings.test` 携带独立的 `id` 和待测 `profile`，可在首次聊天前使用。返回 `settings.result`、原 `id` 及 `result`。其中 `connected` 表示文字回答成功，`tools` 表示调用截图工具并拿到样图，`vision` 还要求请求实际携图且正确识别样图关键属性。失败说明在 `error` 中。该测试使用独立上下文和样图 A，不访问选定窗口。

## 文字问答

同一会话共享一个 Pi Agent。首条为系统消息。之后每条玩家消息依次追加零轮或多轮助手工具调用及对应结果，最后追加助手答复。已提交的消息不因取消、工具预算用完或下一题到来而重写。`session.end` 会结束这段历史。

运行 `npm run test:session` 可用本机 Mock 查看 [Pi 历史与模型请求的对照](../test/session.test.ts)。以下是连续提问的示例。每行都追加在上一行之后。

```text
system
user → assistant(final)
user → assistant(web_search) → tool → assistant(web_fetch) → tool → assistant(final)
user → assistant(final)
```

五次模型请求依次携带 2、4、6、8、10 条消息，最后一条回答追加后 Pi 共保存 11 条消息。一次助手消息可以请求多个工具，各结果按 `tool_call_id` 配对。取消尚未执行的排队输入不会写入历史。执行中的取消和失败保留已提交的消息，Pi 适配器不会把中断的助手输出作为完整回答发给模型。

宿主发给 Bot Core 的消息示例。

```json
{"type":"message.submit","messageId":"q1","text":"今天我想玩稳一点。"}
```

成功时 Bot Core 返回一次 `reply.final`，只有其中的 `text` 需要显示或播报。示例中的用量和时间仅供说明。

```json
{"type":"reply.final","messageId":"q1","text":"记住了，今天优先生存。","metrics":{"requests":1,"toolCalls":0,"captures":0,"imagesSent":0,"searches":0,"fetches":0,"webErrors":0,"powershellCalls":0,"powershellErrors":0,"finalReplies":1,"tokens":15,"elapsedMs":12}}
```

## 联网问答

仍使用 `message.submit`。Bot Core 在进程内执行 `web_search` 和 `web_fetch`，不向桌面宿主发送这两个工具的 `tool.request`。来源编号在会话内稳定，链接只在返回 `reply.final.text` 时补充。每题分别统计模型 HTTP 请求数 `requests`、搜索请求数 `searches`、抓取请求数 `fetches` 和联网工具失败次数 `webErrors`。有实际联网请求时，`metrics.webTrace` 记录每次的工具、查询词或页面路径、耗时、HTTP 状态、来源编号、节选字数或错误。取消本题也会终止正在等待的联网请求。

## 本机文件

Bot Core 直接执行 Pi 原生 `ls`、`read`、`write` 和 `edit`。宿主继续使用 `message.submit`，无需处理文件工具的 `tool.request`。调用计入 `metrics.toolCalls`，每个结果通过调用编号与对应的助手消息配对。

## 本机 PowerShell

Windows 上的 `powershell` 由 Bot Core 直接调用 Pi 原生工具，无需宿主响应 `tool.request`。调用和结果依次追加到原会话。`metrics.powershellCalls` 统计交给 Pi 执行的命令数，`metrics.powershellErrors` 统计工具错误，包含参数错误和超出次数限制。`message.cancel` 和 `session.end` 会中止正在运行的命令。

## 截图问答

1. 宿主提交 `{"type":"message.submit","messageId":"q2","text":"这件换吗？"}`。
2. 模型决定调用截图时，Bot Core 发出 `tool.request`。宿主读出本次的 `callId`。一个问题最多向宿主要一张图。
3. 宿主回一条 `tool.result`。必须原样返回该问题和调用的两个编号。过期、错号与重复的结果会被忽略。
4. Bot Core 将图片随工具结果一起追加。Pi 的 Chat Completions 适配器把图片编码为紧跟工具结果的图文消息。`captures` 只计新截图，`imagesSent` 累计各次请求携带的全部图片。失败或超时时，模型得到文字失败信息，可继续回答。

示例中的调用编号和图片内容需要替换为真实值。

```json
{"type":"tool.request","messageId":"q2","callId":"example-id","name":"capture_screen","args":{}}
```

成功时发送 PNG 或 JPEG 文件的标准 Base64 字符串，不含 data URL 前缀，编码后最多 8,000,000 个字符。

```json
{"type":"tool.result","messageId":"q2","callId":"example-id","image":{"mimeType":"image/png","data":"<base64>"}}
```

失败时只需传错误说明。

```json
{"type":"tool.result","messageId":"q2","callId":"example-id","error":"游戏窗口已关闭"}
```

## 取消和恢复

| 方向 | 消息 | 处理 |
| --- | --- | --- |
| 宿主 → Core | `{"type":"message.cancel","messageId":"q2"}` | 取消正在生成、等待截图或排队的问题。已经结束的编号忽略 |
| Core → 宿主 | `reply.cancelled` | 含原消息编号和统计信息，不再播报。改问使用新编号 |
| Core → 宿主 | `reply.error` | 含原消息编号、`error` 和统计信息。模型错误不会自动重试。下一题可继续 |
| 宿主 → Core | `{"type":"session.end"}` | 清除会话、当前任务和排队请求。后续提交开启新会话 |
| Core → 宿主 | `{"type":"session.ended"}` | 结束整段会话时只发一次此事件，无需再等待各题结果 |
| Core → 宿主 | `protocol.error` | JSON 无效、消息格式不符、编号重复等。含 `error`，可提取编号时带 `messageId` |

完整的父子进程示例见 [protocol.test.ts](../test/protocol.test.ts)。测试会实际写入样图、模拟错号、在等待工具时取消，并检查后续回答。

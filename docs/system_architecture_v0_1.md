# Gaming Soul 系统架构 v0.1

**方案状态**　已实现独立的 [Bot Core 与终端入口](../README.md)、Tauri 2 桌面宿主、React 对话与设置页、Windows 单帧截图。详见[桌面版验证记录](./desktop_validation_v0_1.md)。桌宠、语音、手柄与安装包属于第三阶段。

首版用 [Pi](https://github.com/earendil-works/pi) 的常规 ReAct Loop 构建 Bot Core。与 Coding Agent 共用同一种工作方式，游戏伙伴的差异集中在 System Prompt 和工具集。主窗口打字和语音转写走同一个文本入口。去掉语音模块后，聊天、截图问答和追问仍能完整运行。

## 1. 系统总图

![主窗口、桌宠和悬浮层通过桌面宿主连接 Bot Core。语音在本机转成文字，Pi 在工具调用完成后输出最终回答。](./diagrams/gaming_soul_v0_1.svg)

[矢量原图](./diagrams/gaming_soul_v0_1.svg) · [高清 PNG](./diagrams/gaming_soul_v0_1.png) · [装备问答时序图](./diagrams/equipment_turn_v0_1.svg)

| 组件 | 首版职责 |
| --- | --- |
| 主对话窗口、桌宠、游戏悬浮层 · React + TypeScript | 共享同一会话。主窗口展示完整聊天与设置，桌宠显示短回复和收音状态，悬浮层显示可隐藏的字幕 |
| 桌面宿主 · Tauri 2 + Rust | 管理窗口、托盘、手柄、目标游戏窗口和 Node.js 子进程。转交文字消息，执行游戏窗口截图 |
| Voice Engine · sherpa-onnx | 作为宿主侧可插拔的语音模块，把玩家说的话转成文字，把助手的最终答复合成为语音 |
| Bot Core · Node.js + TypeScript | 运行 Pi Agent，维护当前对话，加载 System Prompt 和工具，调用玩家选择的模型，输出回复文本 |
| Game Context | 首版只定义游戏资料查询接口。通用网页工具由 Bot Core 直接执行 |

关闭主窗口可以收起为桌宠。隐藏悬浮层不影响手柄和语音。切换窗口时显示已有会话，不重复提交或播放。结束陪伴或退出游戏后清理本次对话和播放队列。退出应用时一并结束 Bot Core。

## 2. Bot Core

### 2.1 常规 ReAct Loop

一个会话只有一个 Pi Agent，所有提问都交给这个实例。使用 [`@earendil-works/pi-agent-core`](https://github.com/earendil-works/pi/blob/main/packages/agent/README.md) 处理消息历史、工具调用、事件和取消，使用 [`@earendil-works/pi-ai`](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md) 连接模型。

```text
system_message
  user_message → [assistant_message(tool_calls) → tool_message]* → assistant_message(final_answer)
  user_message → [assistant_message(tool_calls) → tool_message]* → assistant_message(final_answer)
```

1. 会话开始时固定 System Prompt 和工具声明。每次调用 `prompt` 只追加玩家输入。同一会话的每次模型请求都以此前的完整消息序列开头。
2. 模型可以直接回答，也可以发起工具调用。Pi 执行相应工具，把结果追加到同一次运行中，再次请求模型。这个过程可以重复多轮。
3. 模型给出最终答复后，Bot Core 将回复文本传回宿主。界面显示文字，Voice Engine 按需朗读一次。工具参数、工具结果和中间消息不进入播报。
4. 取消只中止当前运行，保留已经追加的消息和工具结果。下一题接在现有历史之后。结束会话或切换服务商时开启新的历史。联网额度和调用计数按问题重置。

### 2.2 System Prompt 和工具集

[System Prompt](../src/prompt.ts) 用中文编写，在会话开始时按实际可用的工具生成，分为四段。

| 段落 | 作用 |
| --- | --- |
| `<Role>` | 定义 GamingSoul 是玩家的游戏伙伴，记住当前进度、目标和偏好 |
| `<Task>` | 说明陪聊、查攻略、提供游戏建议、协助安装插件和 Mod 等能力 |
| `<ToolGuide>` | 说明何时看屏、查资料、操作本机文件，以及如何验证结果 |
| `<ResponseGuide>` | 规定过程说明和最终答复跟随玩家的语言，区分已验证的结果和建议 |

桌面版注册按需截图工具 `capture_screen` 和适用的 DeepSeek 联网工具 `web_search`、`web_fetch`。纯文本模式关闭工具，兼容不接受工具声明的模型。CLI 另有 Pi 原生文件工具及 Windows PowerShell。为符合首版只给手动指引的产品范围，桌面入口不向模型提供本机读写或命令执行工具。

### 2.3 按需截图

- **调用时机。** 每次提问先追加玩家文本。模型决定是否调用无参数的 `capture_screen()`。后台不轮询、不预录。
- **工具执行。** Bot Core 请求桌面宿主截取当前游戏窗口，宿主返回单帧图片。游戏窗口不可用时返回原因，模型可请玩家重新展示面板或口述属性。
- **图片使用。** 每题最多新截一张，图片随工具结果一起追加。后续模型请求包含历史图片，因此实际传输量会随对话增长。
- **继续追问。** 历史图片是当时的画面。足以回答时沿用已有信息。玩家展示新装备时重新看屏。

### 2.4 自选模型与 BYOK

玩家选择服务商和模型，提供一把 API Key。服务商、模型、手柄映射和语音偏好等设置保存在本机 SQLite 中。首版聊天内容和当前玩法目标只在本次会话内使用。

首批接入 [DeepSeek](https://api-docs.deepseek.com/zh-cn/guides/vision/) 和 [Kimi](https://platform.kimi.com/docs/guide/kimi-k3-2-flash-quickstart)。[文件配置](../config/models.json)提供接口和推荐型号。桌面用户配置从 SQLite 加载，API Key 由 Windows DPAPI 加密。密钥只经子进程的私有输入管道传递，不出现在启动参数、界面快照或模型测试结果中。`deepseek-flash` 已用同一把 Key 完成真实的文字提问、工具调用、看图回答和纯文字追问。`kimi-k3.2-flash` 暂时只通过 Mock 验证。

选用仅支持文本的模型，或当前接口无法接收工具返回的图片时，保留聊天与口述问答。换用支持完整流程的模型即可使用看屏功能。语音不需要额外的 API Key。

### 2.5 网页搜索与抓取

DeepSeek 配置下，模型可以调用 [web_search](https://api-docs.deepseek.com/zh-cn/guides/search/) 查找资料或调用 [web_fetch](https://api-docs.deepseek.com/zh-cn/guides/fetch/) 阅读指定页面。Bot Core 通过 `POST /v1/tools/search` 和 `POST /v1/tools/fetch` 向 DeepSeek 提交查询词或 URL。两者都复用对话 Key，不需要桌面宿主执行网络操作。

网页结果在写入前选取摘要或原文片段。来源按 URL 在会话内编号，追问可直接引用旧编号。界面附加的链接不写回历史。每题独立限制请求次数和超时，达到上限后用请求参数 `tool_choice=none` 让模型作答，保留原系统消息与工具声明。

## 3. Voice Engine 作为外接模块

```text
语音输入    玩家说话 → Voice Engine 本地转写 → 文本
键盘输入    主窗口打字 → 文本
共用流程    文本 → Bot Core → LLM ⇄ Bot Core 执行工具（零到多轮）→ 最终回复文本
文字输出    最终回复文本 → 主窗口、桌宠、字幕
语音输出    最终回复文本 → Voice Engine 本地合成 → 播放
```

Voice Engine 在逻辑上独立，首版随 Rust 宿主运行。输入侧把最终转写交给与键盘相同的提交函数，临时转写只供界面显示。输出侧消费最终回复文本，自行分句、合成与播放。Bot Core 无需了解音频设备、采样率、音色或语音模型。语音模块不参与工具调用，也不直接请求 LLM。

| 环节 | 本地实现建议 |
| --- | --- |
| 人声检测 | sherpa-onnx `VoiceActivityDetector`，候选 Silero VAD。支持自由对话和手柄按住说话 |
| 语音识别 | `OnlineRecognizer`，候选[中英双语流式 Zipformer](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/online-transducer/zipformer-transducer-models.html) |
| 语音合成 | `OfflineTts`，候选[中英双语 Kokoro](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html) |
| 设备和播放 | 宿主处理录音、回声、音频设备切换、播放与打断。按键和窗口控件可直接关麦、停止播放或结束陪伴 |

只有语音模块使用 [sherpa-onnx Rust API](https://docs.rs/sherpa-onnx/latest/sherpa_onnx/)。默认语音包随安装程序分发，包含运行库、模型、词典和中文音色。录音与合成音频都留在本机。断网可以自检收音、转写与试听。语音包不可用时仍能打字和阅读回复。

## 4. Game Context 只留接口

本次对话中的目标、口述信息和已知装备随 Pi 的会话历史传递。Game Context 用于后续查询外部游戏资料。首版预留以下 TypeScript 接口。

```ts
interface GameContext {
  search(query: string, game?: string): Promise<
    Array<{ text: string; source?: string }>
  >;
}
```

Bot Core 在没有 Game Context 的情况下可以独立运行并搜索网页。后续游戏专用知识库的资料来源、索引和检索策略留到接入此接口时确定。

## 5. 一次装备问答

![Voice Engine 提交文字，Bot Core 通过 Pi 调用模型和截图工具，最后由 Voice Engine 朗读答复](./diagrams/equipment_turn_v0_1.svg)

| 玩家说 | Bot Core 与模型 | Voice Engine 输出示例 |
| --- | --- | --- |
| “我今天想玩稳一点。” | 在当前会话记住生存优先，直接回答 | “好，今天优先看生存。” |
| “这件装备要换吗？” | 模型调用截图工具，读到右边提高伤害但减少生命，再给出建议 | “先留身上这件。右边伤害更高，但少了生命加成。” |
| “那我只刷小怪呢？” | 沿用对话里已有的两项差异，按临时目标回答，不重新截图 | “清小怪可以试右边这件，打首领再换回来。” |

## 6. 进程通信与验证

第二阶段由 [Rust 宿主](../src-tauri/src/host.rs)在首次提问或连接测试时启动一个 [Node 子进程](../src/desktop.ts)。React 先订阅状态再获取快照，用版本号排除迟到的状态。Rust 用进程代次和问题编号匹配回答，用 Windows Job Object 管理子进程退出。截图时按 HWND 和 PID 校验目标，按请求创建和关闭帧池，JPEG 只在内存中编码。空闲时仅检查目标是否退出。安装包内置运行环境和多窗口共享属于下一阶段。

三个窗口通过 [Tauri](https://v2.tauri.app/develop/calling-frontend/) 与宿主通信。宿主使用 [Sidecar](https://v2.tauri.app/develop/sidecar/) 运行随应用分发的 Node.js 子进程。宿主与 Bot Core 通过标准输入和标准输出逐行传递 JSON，日志走标准错误。

| 消息示例 | 方向 | 内容 |
| --- | --- | --- |
| `message.submit` | 宿主 → Bot Core | 打字或语音转写得到的文本 |
| `tool.request` / `tool.result` | Bot Core ⇄ 宿主 | 需要桌面能力的工具调用及结果，例如截图 |
| `reply.final` | Bot Core → 宿主 | 最终回复文本，供界面和语音模块共用 |
| `message.cancel` / `session.end` | 宿主 → Bot Core | 打断当前回答或结束本次陪伴 |

同一问题使用同一个消息编号，工具调用另带调用编号。新问题提交后丢弃旧问题迟到的输出。模型超时或子进程退出时提示玩家，恢复后不补播旧回答。

首轮按以下顺序验证。

1. **纯文字。** 不加载 Voice Engine 和 Game Context，用一把 Key 完成闲聊、按需截图、装备对比和追问。
2. **接入本地语音。** 用口述重复相同问题。检查转写只提交一次，零次、一次和多次工具调用都只朗读最终回复。测试插话后旧回答不会续播。
3. **进入游戏。** 隐藏悬浮层，用手柄完成对话。按[产品验收标准](./product_design_v0_1.md#validation)记录玩家说完到首句有效答复的耗时、打断耗时、截图次数和模型用量。
4. **后续评估。** 有实际误截、漏截、延迟与 Token 用量数据后，再评估类似 jev 的独立截图决策模型。

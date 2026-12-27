# Gaming Soul 系统架构 v0.1

**方案状态**　Windows 桌面端设计草案，尚未实现。对应[产品需求 v0.1](./product_design_v0_1.md)中的语音陪伴、手柄交互和装备比较。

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
| Game Context | 首版只定义查询接口。后续接入 Search 和知识库 |

关闭主窗口可以收起为桌宠。隐藏悬浮层不影响手柄和语音。切换窗口时显示已有会话，不重复提交或播放。结束陪伴或退出游戏后清理本次对话和播放队列。退出应用时一并结束 Bot Core。

## 2. Bot Core

### 2.1 常规 ReAct Loop

一个玩家问题对应一次 Agent 运行。使用 [`@earendil-works/pi-agent-core`](https://github.com/earendil-works/pi/blob/main/packages/agent/README.md) 处理消息历史、工具调用、事件和取消，使用 [`@earendil-works/pi-ai`](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md) 连接模型。应用复用 Pi 的循环，不再维护第二套调度器。

```text
玩家文本 → Bot Core → Pi Agent → 请求 LLM
  ├─ 模型请求工具 → Pi 执行工具 → 结果返回 LLM → 继续本轮
  └─ 模型给出答复 → Bot Core 输出最终文本 → 界面 / Voice Engine
```

1. Bot Core 通过 `prompt(text)` 提交问题，Pi 将 System Prompt、会话历史和可用工具交给模型。
2. 模型可以直接回答，也可以发起工具调用。Pi 执行相应工具，把结果追加到同一次运行中，再次请求模型。这个过程可以重复多轮。
3. 模型给出最终答复后，Bot Core 将回复文本传回宿主。界面显示文字，Voice Engine 按需朗读一次。工具参数、工具结果和中间消息不进入播报。
4. 玩家改口时，宿主先停播。Bot Core 取消仍在进行的 Agent 运行，待其结束后提交新问题。聊天和语音使用同一取消逻辑。

### 2.2 System Prompt 和工具集

System Prompt 定义伙伴的表达方式、游戏场景和工具使用时机。下面是一段用于验证流程的初稿。

> 你是陪玩家一起玩 RPG 的游戏伙伴。闲聊时自然接话。回答换装问题时先说换不换，再给出一条与玩家目标相关的理由。
>
> 需要看眼前的面板时调用 `capture_screen()`。通用机制、闲聊和能沿用刚才信息的追问直接回答。分不清“刚才那件”和“现在这件”时，先问清比较对象。
>
> 区分画面上看到的属性和你的判断。缺少关键属性时，告诉玩家还要展开哪一项。版本不明时不要编造精确的提升比例。玩家临时改变目标时，保留原来的玩法偏好。

首版先接通 `capture_screen()`。装备比较由模型结合截图、玩家目标和近期对话完成。后续新增游戏工具时，只需提供工具描述、参数和执行函数，沿用同一循环。天赋加点和 Mod 安装留到后续，首版提供建议和手动步骤。

### 2.3 按需截图

- **调用时机。** 每个问题的首个模型请求只含文字上下文和工具定义。模型决定是否调用无参数的 `capture_screen()`。后台不轮询、不预录，也不增加本地关键词规则或独立决策模型。
- **工具执行。** Bot Core 请求桌面宿主截取当前游戏窗口，宿主返回单帧图片。游戏窗口不可用时返回原因，模型可请玩家重新展示面板或口述属性。
- **图片使用。** 同一个玩家问题可以经历多轮工具调用，最多截一张、发送一次。只在紧接着的模型请求中把图片作为工具结果发给同一模型。图文请求不自动重发。
- **继续追问。** 后续对话保留文字信息，清除历史中的原图。若已知属性足以回答，就沿用文字。信息不够时指出缺项，玩家展示新装备后可再次提问。

### 2.4 自选模型与 BYOK

玩家选择服务商和模型，提供一把 API Key。服务商、模型、手柄映射和语音偏好等设置保存在本机 SQLite 中。首版聊天内容和当前玩法目标只在本次会话内使用。

推荐配置使用同一个多模态模型完成对话、工具调用和看图。首批候选包括 [DeepSeek](https://api-docs.deepseek.com/zh-cn/guides/vision/) 和 [OpenAI](https://developers.openai.com/api/docs/guides/images-vision?api-mode=responses)。验证组合时，用样例图片走完“文字提问 → 模型调工具 → 图片作为工具结果返回 → 看图回答 → 纯文字追问”。

选用仅支持文本的模型，或当前接口无法接收工具返回的图片时，保留聊天与口述问答。换用支持完整流程的模型即可使用看屏功能。语音不需要额外的 API Key。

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

首版不实例化查询实现，也不向模型注册空工具。Bot Core 在没有 Game Context 的情况下可独立运行。后续将 Search 与知识库接到此接口，再将查询封装成普通的 Pi 工具，模型按需调用。具体数据源、索引和检索策略留到接入时确定。

## 5. 一次装备问答

![Voice Engine 提交文字，Bot Core 通过 Pi 调用模型和截图工具，最后由 Voice Engine 朗读答复](./diagrams/equipment_turn_v0_1.svg)

| 玩家说 | Bot Core 与模型 | Voice Engine 输出示例 |
| --- | --- | --- |
| “我今天想玩稳一点。” | 在当前会话记住生存优先，直接回答 | “好，今天优先看生存。” |
| “这件装备要换吗？” | 模型调用截图工具，读到右边提高伤害但减少生命，再给出建议 | “先留身上这件。右边伤害更高，但少了生命加成。” |
| “那我只刷小怪呢？” | 沿用对话里已有的两项差异，按临时目标回答，不重复发图 | “清小怪可以试右边这件，打首领再换回来。” |

## 6. 进程通信与验证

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

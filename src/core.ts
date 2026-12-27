import { Agent, type AgentState, type AgentTool } from "@earendil-works/pi-agent-core";
import { createEditTool, createLsTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { Connection } from "./config.ts";
import { systemPrompt } from "./prompt.ts";
import { webTools, type WebMetrics } from "./web.ts";
import { powerShellTool, type PowerShellMetrics } from "./powershell.ts";

export type Frame = { mimeType: "image/png" | "image/jpeg"; data: string };
export type Capture = (signal: AbortSignal) => Promise<Frame>;
export class CaptureFailure extends Error {}
export type Metrics = WebMetrics & PowerShellMetrics & {
  requests: number; toolCalls: number; captures: number; imagesSent: number;
  finalReplies: number; tokens: number; elapsedMs: number;
};
export function emptyMetrics(): Metrics {
  return { requests: 0, toolCalls: 0, captures: 0, imagesSent: 0, searches: 0, fetches: 0, webErrors: 0,
    powershellCalls: 0, powershellErrors: 0, finalReplies: 0, tokens: 0, elapsedMs: 0 };
}
export type Answer =
  | { type: "reply.final"; text: string; metrics: Metrics }
  | { type: "reply.error"; error: string; metrics: Metrics }
  | { type: "reply.cancelled"; metrics: Metrics };

export function validateFrame(frame: Frame): void {
  if (!frame || !["image/png", "image/jpeg"].includes(frame.mimeType) ||
      typeof frame.data !== "string" || !frame.data || frame.data.length > 8_000_000 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)) throw new Error("无效图片");
  const prefix = frame.mimeType === "image/png" ? "89504e470d0a1a0a" : "ffd8ff";
  if (!Buffer.from(frame.data.slice(0, 12), "base64").toString("hex").startsWith(prefix)) {
    throw new Error("图片格式与类型不符");
  }
}

function modelError(message: string): string {
  if (/timeout|timed out/i.test(message)) return "模型请求超时";
  if (/401|unauthorized/i.test(message)) return "API Key 无效，请在设置中更新密钥";
  if (/402|quota|balance|余额/i.test(message)) return "额度不足，请检查服务商账户余额和用量限制";
  if (/429/.test(message)) return "请求过于频繁，请稍后重试或检查额度";
  if (/403|404|not found|model_not|model.*exist/i.test(message)) return "模型不可用，请检查模型 ID 和 API Key 的访问权限";
  if (/400|422/.test(message)) return "模型不接受当前请求，请检查型号或切换到纯文本模式";
  if (/connection|fetch failed/i.test(message)) return "连接模型服务失败";
  return "模型未返回有效答复，请检查配置及网络";
}

type Turn = {
  capture: Capture;
  metrics: Metrics;
  attempted: boolean;
  cancelled: boolean;
  httpStatus: number;
  failure?: string;
};

/** One Pi transcript per session. Only end() replaces it. */
export class BotCore {
  readonly #connection: Connection;
  #session: { agent: Agent; web: ReturnType<typeof webTools> };
  #active?: Turn;

  readonly #localTools: boolean;

  constructor(connection: Connection, options = { localTools: true }) {
    this.#connection = connection;
    this.#localTools = options.localTools;
    this.#session = this.#createSession();
  }

  cancel() {
    if (!this.#active) return;
    this.#active.cancelled = true;
    this.#session.agent.abort();
  }

  end() {
    this.cancel();
    this.#session = this.#createSession();
  }

  #createSession() {
    const { settings, model, vision, apiKey, thinking } = this.#connection;
    const web = webTools(this.#connection);
    const screen: AgentTool = {
      name: "capture_screen", label: "查看当前游戏面板",
      description: "仅用于玩家询问眼前的具体物品或要求查看当前游戏画面。通用攻略、加点、版本查询和陈述目标均不要截图。每题至多一次。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_call, _params, signal) => {
        const turn = this.#active!;
        if (turn.attempted) throw new Error("本题已尝试截图，请根据已有信息回答，缺少信息时请玩家补充。");
        turn.attempted = true;
        const timeout = AbortSignal.timeout(settings.captureTimeoutMs);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        combined.throwIfAborted();
        try {
          const frame = await turn.capture(combined);
          combined.throwIfAborted();
          validateFrame(frame);
          turn.metrics.captures++;
          return { content: [
            { type: "text", text: "本次游戏画面已获取。" },
            { type: "image", mimeType: frame.mimeType, data: frame.data },
          ], details: undefined };
        } catch (error) {
          const reason = error instanceof CaptureFailure ? error.message : timeout.aborted ? "截图超时" : "未能获取游戏面板";
          throw new Error(reason + "。请玩家重新展示或口述属性。不要再次调用截图或根据旧图推断当前面板。");
        }
      },
    };

    const shell = this.#localTools && powerShellTool(this.#connection, () => this.#active!.metrics);
    const cwd = process.cwd();
    // When a batch mutates a file, later calls must see the result of the preceding writes.
    const tools: AgentState["tools"] = [
      ...(vision ? [screen] : []), ...web.tools, ...(shell ? [shell] : []),
    ];
    if (this.#localTools) tools.push(
      createReadTool(cwd),
      { ...createWriteTool(cwd), executionMode: "sequential", replay: "never" },
      { ...createEditTool(cwd), executionMode: "sequential", replay: "never" },
      createLsTool(cwd),
    );
    const agent = new Agent({
      initialState: { systemPrompt: systemPrompt(vision, web.tools.length > 0, settings.web.officialSites, !!shell, this.#localTools),
        model, thinkingLevel: thinking, tools },
      streamFn: (_model, context, options) => {
        const turn = this.#active!;
        const { metrics } = turn;
        // A request option can close the loop without editing the transcript or its tool declarations.
        const final = web.remaining() <= 0 || metrics.requests >= settings.maxRequests - 1;
        return streamSimple(model, context, {
          ...options, apiKey, maxRetries: 0, timeoutMs: settings.requestTimeoutMs, maxTokens: settings.maxTokens,
          ...(final ? { toolChoice: "none" } : {}),
          fetch: async (url, init) => {
            options?.signal?.throwIfAborted();
            metrics.requests++;
            const body = init?.body;
            if (typeof body === "string") metrics.imagesSent += body.match(/"url"\s*:\s*"data:image\//g)?.length ?? 0;
            turn.httpStatus = 0;
            const deadline = AbortSignal.timeout(settings.requestTimeoutMs);
            const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
            const response = await fetch(url, { ...init, signal, redirect: "error" });
            turn.httpStatus = response.status;
            return response;
          },
        });
      },
      finishTurn: ({ toolResults }) => {
        const turn = this.#active!;
        if (turn.cancelled) return { action: "end" };
        if (toolResults.length && turn.metrics.requests >= settings.maxRequests) {
          turn.failure = "工具循环达到本题请求上限";
          return { action: "end" };
        }
      },
    });
    agent.subscribe(event => {
      if (event.type !== "message_end") return;
      const { metrics } = this.#active!;
      if (event.message.role === "toolResult" && event.message.isError) {
        if (event.message.toolName.startsWith("web_")) metrics.webErrors++;
        if (event.message.toolName === "powershell") metrics.powershellErrors++;
      }
      if (event.message.role !== "assistant") return;
      metrics.toolCalls += event.message.content.filter(c => c.type === "toolCall").length;
      metrics.tokens += event.message.usage.totalTokens;
    });
    return { agent, web };
  }

  async ask(text: string, capture: Capture): Promise<Answer> {
    if (this.#active) throw new Error("上一条问题尚未结束");
    if (!text.trim()) throw new Error("消息不能为空");
    const { agent, web } = this.#session;
    const start = performance.now();
    const metrics = emptyMetrics();
    const turn: Turn = { capture, metrics, attempted: false, cancelled: false, httpStatus: 0 };
    this.#active = turn;
    web.begin(metrics);
    try {
      await agent.prompt({ role: "user", content: text, timestamp: Date.now() });
      const last = agent.state.messages.at(-1);
      if (turn.cancelled) return { type: "reply.cancelled", metrics };
      if (turn.failure || last?.role !== "assistant" || last.stopReason !== "stop") {
        const reason = last?.role === "assistant" ? last.errorMessage ?? last.stopReason : "";
        return { type: "reply.error", error: turn.failure ?? (reason === "length" ? "答复超过长度限制" :
          modelError(turn.httpStatus + " " + reason)), metrics };
      }
      const reply = last.content.filter(part => part.type === "text").map(part => part.text).join("");
      if (!reply.trim()) return { type: "reply.error", error: "模型返回空答复", metrics };
      metrics.finalReplies = 1;
      return { type: "reply.final", text: reply, metrics };
    } finally {
      metrics.elapsedMs = Math.round(performance.now() - start);
      this.#active = undefined;
    }
  }
}

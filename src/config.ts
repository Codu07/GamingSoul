import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Model } from "@earendil-works/pi-ai";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";

export type Provider = "deepseek" | "kimi";
type Thinking = "off" | "low" | "medium" | "high" | "xhigh" | "max";
interface Profile {
  baseUrl: string;
  model: string;
  vision: boolean;
  thinking: Thinking;
}
export interface Settings {
  defaultProvider: Provider;
  requestTimeoutMs: number;
  captureTimeoutMs: number;
  maxRequests: number;
  maxTokens: number;
  powershell: {
    enabled: boolean;
    timeoutMs: number;
    maxCalls: number;
  };
  web: {
    enabled: boolean;
    timeoutMs: number;
    maxCalls: number;
    resultCount: number;
    maxSummaryChars: number;
    maxPageChars: number;
    lowTrustDomains?: string[];
    officialSites?: Record<string, string>;
  };
  providers: Record<Provider, Profile>;
}

export function isProvider(value: unknown): value is Provider {
  return value === "deepseek" || value === "kimi";
}

export function loadSettings(): Settings {
  const s: Settings = JSON.parse(readFileSync("config/models.json", "utf8"));
  if (!isProvider(s.defaultProvider)) throw new Error("请检查 defaultProvider");
  if (typeof s.powershell?.enabled !== "boolean" || s.powershell.timeoutMs > 2_147_483_647) {
    throw new Error("请检查 powershell 配置");
  }
  if (typeof s.web?.enabled !== "boolean" || s.web.resultCount > 50) throw new Error("请检查 web 配置");
  const { lowTrustDomains = [], officialSites = {} } = s.web;
  if (!Array.isArray(lowTrustDomains) || !officialSites || Array.isArray(officialSites) ||
      typeof officialSites !== "object" || [...lowTrustDomains, ...Object.values(officialSites)]
        .some(d => typeof d !== "string" || !/^[\w.-]+\.[a-z]+$/i.test(d))) {
    throw new Error("请检查 web 站点配置，使用不带协议和路径的域名");
  }
  for (const n of [s.maxRequests, s.maxTokens, s.captureTimeoutMs, s.requestTimeoutMs,
    s.powershell.timeoutMs, s.powershell.maxCalls,
    s.web.timeoutMs, s.web.maxCalls, s.web.resultCount, s.web.maxSummaryChars, s.web.maxPageChars]) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error("模型限制参数应为正整数");
  }
  for (const name of ["deepseek", "kimi"] as const) {
    const p = s.providers?.[name];
    if (!p?.model || !p.baseUrl || typeof p.vision !== "boolean" ||
      !["off","low","medium","high","xhigh","max"].includes(p.thinking)) {
      throw new Error("请检查 config/models.json 的 " + name + " 配置");
    }
  }
  return s;
}

export function parseFlags() {
  const { values } = parseArgs({ options: {
    provider: { type: "string" }, live: { type: "boolean" }, mock: { type: "boolean" },
    jsonl: { type: "boolean" }, "text-only": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.live && values.mock) throw new Error("请选择 --live 或 --mock");
  if (values.provider && !isProvider(values.provider)) throw new Error("请选择 deepseek 或 kimi");
  return { live: !!values.live, jsonl: !!values.jsonl, textOnly: !!values["text-only"],
    help: !!values.help, provider: values.provider as Provider | undefined };
}

function loadKey(provider: Provider): string {
  let key;
  try {
    key = JSON.parse(readFileSync("config/keys.local.json", "utf8"))[provider];
  } catch {
    throw new Error("请按 config/keys.example.json 创建 config/keys.local.json");
  }
  if (typeof key !== "string" || !key.trim()) throw new Error("请在 config/keys.local.json 中填写 " + provider + " 的 API Key");
  return key.trim();
}

export function connection(settings: Settings, provider: Provider, mockUrl?: string, textOnly = false,
  desktopKey?: string) {
  const profile = settings.providers[provider];
  const vision = profile.vision && !textOnly;
  const common = {
    id: profile.model, name: profile.model,
    baseUrl: mockUrl ?? profile.baseUrl,
    input: vision ? ["text", "image"] : ["text"],
  } satisfies Partial<Model<"openai-completions">>;
  // The pinned Pi catalog does not yet include K3.2 Flash. Use its Chat Completions wire format.
  const model: Model<"openai-completions"> = provider === "deepseek"
    ? { ...DEEPSEEK_MODELS["deepseek-flash"], ...common }
    : {
      ...common, api: "openai-completions", provider: "moonshotai-cn", reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
      contextWindow: 1_048_576, maxTokens: 1_048_576,
      // No pricing assumption. The CLI reports tokens only.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsStore: false, supportsStrictMode: false, thinkingFormat: "openai",
        maxTokensField: "max_completion_tokens", supportsReasoningEffort: true,
        requiresReasoningContentOnAssistantMessages: true },
    };
  return { settings, model, provider, vision, thinking: profile.thinking,
    apiKey: mockUrl ? "local-mock-" + provider : desktopKey ?? loadKey(provider) };
}

export type Connection = ReturnType<typeof connection>;

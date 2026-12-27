import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createPowerShellTool } from "@earendil-works/pi-coding-agent";
import type { Connection } from "./config.ts";

export interface PowerShellMetrics {
  powershellCalls: number;
  powershellErrors: number;
}

/** Keep Pi's executor, cancellation, output truncation and exit-code handling. */
export function powerShellTool(connection: Connection, metrics: () => PowerShellMetrics): AgentTool | undefined {
  const config = connection.settings.powershell;
  if (!config.enabled || process.platform !== "win32") return;

  const native = createPowerShellTool(process.cwd(), { exposeSessionEnvironment: false });
  const seconds = config.timeoutMs / 1000;
  const redact = (text: string) => text.replaceAll(connection.apiKey, "[已隐藏]");
  return {
    ...native,
    executionMode: "sequential",
    replay: "never",
    parameters: {
      ...native.parameters,
      properties: {
        ...native.parameters.properties,
        timeout: { type: "number", exclusiveMinimum: 0, maximum: seconds,
          description: `超时秒数，默认及上限为 ${seconds} 秒` },
      },
    },
    async execute(id, args, signal) {
      signal?.throwIfAborted();
      const { command, timeout = seconds } = args as { command: string; timeout?: number };
      if (!command.trim()) throw new Error("PowerShell 命令不能为空");
      const turn = metrics();
      if (turn.powershellCalls >= config.maxCalls) throw new Error("本题 PowerShell 次数已用完，请根据已有结果回答。");
      turn.powershellCalls++;
      try {
        const result = await native.execute(id, { command, timeout }, signal);
        return { ...result, content: result.content.map(p => p.type === "text" ? { ...p, text: redact(p.text) } : p) };
      } catch (error) {
        throw new Error(redact(error instanceof Error ? error.message : "PowerShell 执行失败"));
      }
    },
  };
}

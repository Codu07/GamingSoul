import { connection, loadSettings, parseFlags, type Provider } from "../src/config.ts";
import { BotCore } from "../src/core.ts";
import { sample, type Panel } from "../src/samples.ts";

const scenarios: [string, Panel, number][] = [
  ["今天我想玩稳一点。", "A", 0],
  ["暴击率和暴击伤害有什么区别？", "A", 0],
  ["这件换吗？", "A", 1],
  ["那我只刷小怪呢？", "A", 0],
  ["再看这件，还是求稳。", "B", 1],
  ["现在这件呢？", "C", 1],
];

async function main() {
  const flags = parseFlags();
  if (flags.help) return console.log("npm run test:vision -- [--mock|--live] [--provider deepseek|kimi]");
  if (flags.jsonl || flags.textOnly) throw new Error("样图测试需要图文模式");
  const settings = loadSettings();
  const providers: Provider[] = flags.provider ? [flags.provider] :
    flags.live ? [settings.defaultProvider] : ["deepseek", "kimi"];
  const mock = flags.live ? undefined : await (await import("../src/mock.ts")).startMock();
  try {
    for (const name of providers) {
      const config = connection(settings, name, mock?.url);
      if (!config.vision) throw new Error("当前配置未启用图片输入");
      const bot = new BotCore(config);
      console.log(flags.live ? "LIVE" : "MOCK", name, config.model.id, config.model.baseUrl);
      let priorImages = 0;
      for (const [index, [text, panel, expected]] of scenarios.entries()) {
        if (panel === "C") { bot.end(); priorImages = 0; }
        const result = await bot.ask(text, sample(panel));
        const m = result.metrics;
        console.log(index + 1, text, JSON.stringify(m));
        if (result.type !== "reply.final") {
          throw new Error(result.type === "reply.error" ? result.error : "运行已取消");
        }
        console.log("  " + result.text);
        if (m.imagesSent !== priorImages * m.requests + expected || m.captures !== expected || m.finalReplies !== 1) {
          process.exitCode = 1;
          console.error("  计数异常，本题应新增 " + expected + " 张截图并保留历史图片");
        }
        priorImages += m.captures;
      }
    }
    console.log(mock ? "Mock 仅验证调用流程，未验证真实识图。" : "请按 fixtures/README.md 核对回答。");
  } finally {
    mock?.close();
  }
}

main().catch(error => {
  console.error(error instanceof SyntaxError ? "配置文件格式错误" : error.message);
  process.exitCode = 1;
});

import { createInterface } from "node:readline";
import { connection, isProvider, loadSettings, parseFlags, type Provider } from "./config.ts";
import { BotCore } from "./core.ts";
import { Session } from "./protocol.ts";
import { sample, type Panel } from "./samples.ts";

const help = `Gaming Soul · Bot Core
  npm run dev:core -- [--provider deepseek|kimi] [--live|--mock] [--text-only]
  node src/cli.ts --jsonl [--provider deepseek|kimi] [--live]
默认使用本机 Mock。--live 读取 config/keys.local.json，调用模型可能产生费用。
/panel A|B|C|fail  选择样图或模拟截图失败
/provider deepseek|kimi  切换配置并开始新对话
/cancel  取消回答   /end  清空会话   /quit  退出   /help  帮助`;

async function main() {
  const flags = parseFlags();
  if (flags.help) return console.log(help);
  const settings = loadSettings();
  const mock = flags.live ? undefined : await (await import("./mock.ts")).startMock();
  const mode = flags.live ? "LIVE" : "MOCK";
  let panel: Panel = "A";
  let count = 0;
  const interactive = !!process.stdin.isTTY && !flags.jsonl;
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive, crlfDelay: Infinity });
  input.setPrompt("你 › ");
  function open(provider: Provider) {
    const config = connection(settings, provider, mock?.url, flags.textOnly);
    if (!flags.jsonl) console.log("Gaming Soul · " + mode + " · " + config.model.id + (config.vision ? " · 样图 " + panel : " · 纯文本"));
    return new Session(new BotCore(config), event => {
      if (flags.jsonl) {
        process.stdout.write(JSON.stringify(event) + "\n");
        return;
      }
      switch (event.type) {
        case "reply.final": console.log("伙伴 › " + event.text); break;
        case "reply.cancelled": console.log("已取消"); break;
        case "session.ended": console.log("会话已清空"); break;
        case "reply.error": case "protocol.error": console.error(event.error); break;
      }
      if ("metrics" in event) console.error("[" + event.messageId + "]", JSON.stringify(event.metrics));
      if (interactive && "metrics" in event) input.prompt(true);
    });
  }

  try {
    let session = open(flags.provider ?? settings.defaultProvider);
    if (interactive) { console.log("输入 /help 查看命令"); input.prompt(); }
    input.on("SIGINT", () => session.cancel());
    for await (const raw of input) {
      const line = raw.trim();
      if (!line) continue;
      if (flags.jsonl) { session.receive(line); continue; }
      if (!line.startsWith("/")) {
        session.submit({ id: String(++count), text: line, capture: sample(panel) });
        continue;
      }
      const [cmd, arg] = line.split(/\s+/);
      if (cmd === "/quit") { session.end(); break; }
      if (cmd === "/cancel") session.cancel();
      else if (cmd === "/end") session.end();
      else if (cmd === "/panel" && (arg === "A" || arg === "B" || arg === "C" || arg === "fail")) {
        panel = arg;
        console.log("样图 › " + panel);
      } else if (cmd === "/provider" && isProvider(arg)) {
        try {
          const next = open(arg);
          session.end();
          await session.idle();
          session = next;
        } catch (error) { console.error((error as Error).message); }
      } else console.log(help);
      if (interactive) input.prompt();
    }
    await session.idle();
  } finally {
    input.close();
    mock?.close();
  }
}

main().catch(error => {
  console.error(error instanceof SyntaxError ? "配置文件格式错误" : error.message);
  process.exitCode = 1;
});

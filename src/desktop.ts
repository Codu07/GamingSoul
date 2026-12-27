import { createInterface } from "node:readline";
import { connection, isProvider, loadSettings, type Connection, type Provider, type Settings } from "./config.ts";
import { BotCore } from "./core.ts";
import { Session } from "./protocol.ts";
import { sample } from "./samples.ts";

interface Profile {
  provider: Provider;
  model: string;
  vision: boolean;
  key: string;
}

function configure(p: Profile, settings: Settings, check: boolean): Connection {
  if (!isProvider(p.provider) || !p.model.trim() || !p.key?.trim()) {
    throw new Error("模型配置不完整");
  }
  settings.providers[p.provider].model = p.model;
  // A text-only model may reject even the presence of tool declarations.
  settings.web.enabled &&= !check && p.vision;
  if (check) settings.requestTimeoutMs = Math.min(settings.requestTimeoutMs, 20_000);
  return connection(settings, p.provider, undefined, !p.vision, p.key.trim());
}

// Each probe runs in isolation. The sample and its expected values never enter the player's session.
export async function checkProfile(config: Connection) {
  const plain = new BotCore({ ...config, vision: false, model: { ...config.model, input: ["text"] } },
    { localTools: false });
  const first = await plain.ask("连接测试，请只回「你好」。", sample("fail"));
  if (first.type !== "reply.final") {
    return { connected: false, tools: false, vision: false, error: first.type === "reply.error" ? first.error : "测试已停止" };
  }
  if (!config.vision) return { connected: true, tools: false, vision: false };

  const bot = new BotCore(config, { localTools: false });
  const answer = await bot.ask("请调用截图工具帮我看这件装备，列出左右两件装备的名称和各自的生命上限数值。", sample("A"));
  const tools = answer.metrics.captures === 1;
  const vision = tools && answer.metrics.imagesSent > 0 && answer.type === "reply.final" &&
    /青岩/.test(answer.text) && /320/.test(answer.text) && /110/.test(answer.text);
  const error = answer.type === "reply.error" ? answer.error
    : !tools ? "模型未调用截图工具，可使用纯文本模式或换回推荐模型"
    : !vision ? "样图属性未能核实，请重测或使用纯文本模式" : undefined;
  return { connected: true, tools, vision, error };
}

const send = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");

export async function runDesktop(load = loadSettings) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let session: Session | undefined;
  try {
    for await (const line of input) {
      const msg = JSON.parse(line);
      if (msg.type === "session.start" || msg.type === "settings.test") {
        const config = configure(msg.profile, load(), msg.type === "settings.test");
        if (msg.type === "settings.test") {
          const id = msg.id;
          void checkProfile(config)
            .then(result => send({ type: "settings.result", id, result }))
            .catch(() => send({ type: "settings.result", id, result: {
              connected: false, tools: false, vision: false, error: "测试失败，请检查网络和模型设置",
            } }));
        } else {
          if (session) throw new Error("重复初始化");
          session = new Session(new BotCore(config, { localTools: false }), send);
        }
      } else if (session) session.receive(line);
      else throw new Error("尚未初始化");
    }
  } finally {
    input.close();
  }
}

if (import.meta.main) runDesktop().catch(() => {
  // Do not print parser exceptions. The private control pipe may contain credentials.
  console.error("桌面通信失败，请检查配置并重启");
  process.exitCode = 1;
});

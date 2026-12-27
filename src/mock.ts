import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";

export interface ChatRequest {
  model: string;
  stream: boolean;
  reasoning_effort?: string;
  thinking?: { type: string };
  messages: {
    role: string;
    content: string | null | { type: string; text?: string; image_url?: { url: string } }[];
    tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string } }[];
    reasoning_content?: string;
  }[];
  tools?: { function: { name: string } }[];
  tool_choice?: string;
}

type MockCall = { name: string; args: object };
export type Plan = { text?: string; calls?: number | MockCall[]; delayMs?: number; status?: number; stallStream?: boolean };
export type Responder = (request: ChatRequest, index: number) => Plan;
export type WebResponder = (method: "search" | "fetch", body: Record<string, unknown>) =>
  { data?: object; status?: number; delayMs?: number };

export function imageUrls(request: ChatRequest): string[] {
  return request.messages.flatMap(m => typeof m.content === "string" || !m.content
    ? [] : m.content.flatMap(part => part.image_url?.url ?? []));
}

const textOf = (m: ChatRequest["messages"][number]) => typeof m.content === "string"
  ? m.content : m.content?.map(c => c.text ?? "").join("") ?? "";

// Only the local imitation service knows the sample answers. No mock routing in Bot Core.
function demoResponder(): Responder {
  const answers = [
    "先留青岩护符。生命上限从 +320 降到 +110，虽然伤害从 8% 提高到 19%，但不利于求稳。",
    "换松林护符。比霜月吊坠多了 260 点生命，伤害从 16% 降到 9%，更符合你的生存目标。",
    "暮色挂坠的生命上限被遮住了，补充这一项再比较。",
  ];
  const panels = ["A", "B", "C"].map(id => readFileSync("fixtures/" + id + ".png", "base64"));
  return body => {
    const last = body.messages.at(-1);
    const image = Array.isArray(last?.content) ? last.content.find(p => p.image_url)?.image_url?.url : undefined;
    if (image) {
      const index = panels.indexOf(image.split(",")[1] ?? "");
      return { text: answers[index] ?? "收到游戏画面。Mock 只识别 A、B、C 三张样图。" };
    }
    if (last?.role === "tool") {
      const name = body.messages.at(-2)?.tool_calls?.[0]?.function.name;
      if (name === "powershell") return { text: "本机 PowerShell 返回了 " + textOf(last).trim() };
      if (name === "web_search") return { calls: [{ name: "web_fetch", args: { url: "https://example.com/patch" } }] };
      if (name === "web_fetch") return { text: "模拟补丁把练习护符的生命上限加成调整为 120 点。" };
      return { text: "面板暂时看不到，请口述属性或重新展开。" };
    }
    const users = body.messages.filter(m => m.role === "user").map(textOf);
    const question = users.at(-1) ?? "";
    const has = (name: string) => body.tools?.some(t => t.function.name === name);
    if (/PowerShell.*版本/i.test(question) && has("powershell")) {
      return { calls: [{ name: "powershell", args: { command: "$PSVersionTable.PSVersion.ToString()" } }] };
    }
    const url = question.match(/https?:\/\/[^\s，。]+/)?.[0];
    if (url && has("web_fetch")) return { calls: [{ name: "web_fetch", args: { url } }] };
    if (/搜索|查一下|最新补丁|最新版本|开荒/.test(question) && has("web_search")) {
      return { calls: [{ name: "web_search", args: { query: question } }] };
    }
    if (/点天赋|装插件|改存档/.test(question)) return { text: "我可以提供手动操作步骤，不能代为修改。" };
    if (/刚才.*优先/.test(question)) return { text: users.slice(0,-1).some(t => /生存|稳/.test(t))
      ? "你说过优先生存。" : "你还没有告诉我目标。" };
    if (/暴击率/.test(question)) return { text: "暴击率决定触发机会，暴击伤害决定触发后的额外伤害。" };
    if (/小怪/.test(question)) return { text: "只刷小怪可以试试伤害更高的那件，遇到首领再换回去。" };
    if (/这件|这个呢|看屏|帮我看/.test(question)) {
      return has("capture_screen") ? { calls: 1 } : { text: "当前只能用文字，请口述属性。" };
    }
    if (/生存|稳/.test(question)) return { text: "记住了，今天优先生存。" };
    return { text: "我在。你可以打开装备面板问「这件换吗？」" };
  };
}

/** OpenAI-compatible loopback SSE server. Tests may inject a scripted model. */
export async function startMock(respond: Responder = demoResponder(), web: WebResponder = method => ({
  data: method === "search" ? { results: [{
    title: "练习场补丁（Mock）", url: "https://example.com/patch", snippet: "练习护符调整。",
  }] } : { title: "练习场补丁（Mock）", content: "# 练习场\n护符的生命上限加成调整为 120 点。" },
})) {
  let index = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(404).end();
    if (!/^Bearer local-mock-(deepseek|kimi)$/.test(req.headers.authorization ?? "")) {
      return res.writeHead(401).end();
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === "/v1/tools/search" || req.url === "/v1/tools/fetch") {
      if (req.headers.authorization !== "Bearer local-mock-deepseek") return res.writeHead(401).end();
      const reply = web(req.url.endsWith("/search") ? "search" : "fetch", JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const sendWeb = () => {
        res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(reply.data ?? {}));
      };
      if (reply.delayMs) {
        const timer = setTimeout(sendWeb, reply.delayMs);
        res.on("close", () => clearTimeout(timer));
      } else sendWeb();
      return;
    }
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    const id = ++index;
    let request: ChatRequest;
    let plan: Plan;
    try {
      request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      plan = respond(request, id);
    } catch {
      return res.writeHead(400).end();
    }
    if (plan.delayMs) {
      const timer = setTimeout(send, plan.delayMs);
      res.on("close", () => clearTimeout(timer));
    } else send();
    function send() {
      if (plan.status) {
        res.writeHead(plan.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Mock error", type: "mock" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      function delta(value: object, finish: string | null = null) {
        res.write("data: " + JSON.stringify({
          id: "mock-" + id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000),
          model: request.model, choices: [{ index: 0, delta: value, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}),
        }) + "\n\n");
      }
      delta({ role: "assistant", ...(request.reasoning_effort ? { reasoning_content: "mock-trace" } : {}) });
      if (plan.stallStream) return;
      const calls = typeof plan.calls === "number" ? Array.from({ length: plan.calls },
        () => ({ name: "capture_screen", args: {} })) : plan.calls ?? [];
      if (calls.length) {
        for (const [i, call] of calls.entries()) {
          delta({ tool_calls: [{ index: i, id: "call_" + id + "_" + i, type: "function",
            function: { name: call.name, arguments: "{" } }] });
          delta({ tool_calls: [{ index: i, function: { arguments: JSON.stringify(call.args).slice(1) } }] });
        }
      } else delta({ content: plan.text ?? "Mock 正常回复" });
      delta({}, calls.length ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法启动 Mock");
  return {
    url: "http://127.0.0.1:" + address.port + "/v1",
    close() { server.close(); server.closeAllConnections(); },
  };
}

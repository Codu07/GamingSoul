import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { connection, loadSettings, type Provider } from "../src/config.ts";
import { BotCore, type Answer } from "../src/core.ts";
import { sample } from "../src/samples.ts";
import { imageUrls, startMock, type ChatRequest, type Responder } from "../src/mock.ts";
import { assertAppendOnly } from "./transcript.ts";

async function setup(t: TestContext, respond?: Responder, name: Provider = "deepseek", textOnly = false) {
  const server = await startMock(respond);
  t.after(() => server.close());
  const settings = loadSettings();
  const bot = new BotCore(connection(settings, name, server.url, textOnly));
  return { bot, settings };
}

function final(answer: Answer) {
  assert.equal(answer.type, "reply.final");
  assert.equal(answer.metrics.finalReplies, 1);
  return answer.text;
}

for (const name of ["deepseek", "kimi"] as const) {
  test(name + " / 游戏伙伴的四段提示词与当前工具一致", async t => {
    for (const textOnly of [false, true]) {
      const wire: ChatRequest[] = [];
      const { bot } = await setup(t, request => {
        wire.push(request);
        return { text: "你好" };
      }, name, textOnly);
      final(await bot.ask("你是谁？", sample("A")));
      const { messages, tools } = wire[0]!;
      assert.equal(messages[0]?.role, "system");
      const prompt = messages[0]?.content;
      assert.ok(typeof prompt === "string");
      assert.deepEqual(prompt.match(/<\/?\w+>/g), [
        "<Role>", "</Role>", "<Task>", "</Task>", "<ToolGuide>", "</ToolGuide>", "<ResponseGuide>", "</ResponseGuide>",
      ]);
      assert.match(prompt, /<Role>\s*你是 GamingSoul，玩家的游戏伙伴。/);
      assert.match(prompt, /<ResponseGuide>[\s\S]*过程说明和最终回复都用玩家提问的语言/);
      const guide = prompt.split("<ToolGuide>")[1]!.split("</ToolGuide>")[0]!;
      for (const tool of ["capture_screen", "web_search", "web_fetch", "powershell", "read", "write", "edit", "ls"]) {
        assert.equal(guide.includes(tool), tools?.some(t => t.function.name === tool), tool);
      }
    }
  });

  test(name + " / 终端接口与目标记忆、重置、只给加点建议", async t => {
    const { bot } = await setup(t, undefined, name);
    const ask = (q: string) => bot.ask(q, sample("A")).then(final);
    await ask("今天优先生存");
    assert.match(await ask("刚才我想优先什么"), /优先生存/);
    bot.end();
    assert.match(await ask("刚才我想优先什么"), /还没有/);
    assert.match(await ask("直接帮我点天赋"), /手动/);
  });

  test(name + " / 样图 A、B、C 和普通追问", async t => {
    const { bot } = await setup(t, undefined, name);
    const cases = [
      ["今天想稳一点", "A", 0, /生存/],
      ["暴击率和暴击伤害有什么区别？", "A", 0, /触发/],
      ["这件换吗？", "A", 1, /青岩/],
      ["那我只刷小怪呢？", "A", 0, /小怪/],
      ["再看这件，还是求稳。", "B", 1, /松林/],
      ["现在这件呢？", "C", 1, /遮住/],
    ] as const;
    let priorImages = 0;
    for (const [text, panel, count, expected] of cases) {
      if (panel === "C") { bot.end(); priorImages = 0; }
      const result = await bot.ask(text, sample(panel));
      assert.match(final(result), expected, text);
      assert.equal(result.metrics.captures, count, text);
      assert.equal(result.metrics.imagesSent, priorImages * result.metrics.requests + count, text);
      priorImages += count;
      assert.equal(result.metrics.requests, count + 1, text);
    }
  });

  test(name + " / 连续调用只截一张，HTTP 消息只追加且保留历史图片", async t => {
    const wire: ChatRequest[] = [];
    const { bot } = await setup(t, (body, i) => {
      wire.push(body);
      return i <= 2 ? { calls: 2 } : { text: "最终文本" };
    }, name);
    let captures = 0;
    const result = await bot.ask("看一眼", signal => { captures++; return sample("A")(signal); });
    assert.equal(final(result), "最终文本");
    assert.equal(result.metrics.toolCalls, 4);
    assert.equal(captures, 1);
    assert.equal(result.metrics.imagesSent, 2);
    assert.equal(result.metrics.requests, 3);
    assert.equal(final(await bot.ask("追问", sample("B"))), "最终文本");
    assert.deepEqual(wire.map(req => imageUrls(req).length), [0, 1, 1, 1]);
    assertAppendOnly(wire);
    const first = wire[0]!;
    assert.equal(first.model, name === "deepseek" ? "deepseek-flash" : "kimi-k3.2-flash");
    assert.equal(first.stream, true);
    const tools = name === "deepseek" ? ["capture_screen", "web_search", "web_fetch"] : ["capture_screen"];
    if (process.platform === "win32") tools.push("powershell");
    tools.push("read", "write", "edit", "ls");
    assert.deepEqual(first.tools?.map(t => t.function.name), tools);
    assert.equal(first.messages[0]?.role, "system");
    assert.ok(!JSON.stringify(first.messages).includes("青岩"));
    const second = wire[1]!.messages;
    assert.deepEqual(second.filter(m => m.role === "tool").map(m => m.tool_call_id),
      second.find(m => m.role === "assistant")?.tool_calls?.map(c => c.id));
    if (name === "kimi") {
      assert.equal(first.reasoning_effort, "low");
      assert.equal(second.find(m => m.role === "assistant")?.reasoning_content, "mock-trace");
    } else assert.equal(first.thinking?.type, "disabled");
  });

  test(name + " / 纯文本不注册截图，口述可继续", async t => {
    const { bot } = await setup(t, undefined, name, true);
    const result = await bot.ask("帮我看这件", sample("A"));
    assert.match(final(result), /口述/);
    assert.equal(result.metrics.toolCalls, 0);
    assert.equal(result.metrics.imagesSent, 0);
    final(await bot.ask("生命更高，想稳一点", sample("B")));
  });
}

test("截图出错或坏图，模型收到失败原因且没有发图", async t => {
  const { bot } = await setup(t);
  for (const capture of [sample("fail"), async () => ({ data: "bad", mimeType: "image/png" as const })]) {
    const result = await bot.ask("帮我看这件", capture);
    assert.match(final(result), /口述/);
    assert.equal(result.metrics.captures, 0);
    assert.equal(result.metrics.imagesSent, 0);
  }
});

test("超时与服务错误保留已提交消息和图片，下一题正常", async t => {
  for (const reason of ["timeout", "stream", "server"]) {
    const wire: ChatRequest[] = [];
    const { bot, settings } = await setup(t, (body, index) => {
      wire.push(body);
      if (index === 1) return { calls: 1 };
      if (index === 2 && reason === "stream") return { stallStream: true };
      if (index === 2) return reason === "timeout" ? { delayMs: 1000 } : { status: 503 };
      return { text: "正常" };
    });
    settings.requestTimeoutMs = 180;
    const failed = await bot.ask("帮我看看", sample("A"));
    assert.equal(failed.type, "reply.error");
    assert.equal(failed.metrics.imagesSent, 1);
    assert.equal(failed.metrics.requests, 2);
    assert.equal(final(await bot.ask("新问题", sample("B"))), "正常");
    assert.deepEqual(wire.map(b => imageUrls(b).length), [0, 1, 1]);
    assertAppendOnly(wire);
  }
});

test("模型访问失败有提示，后续恢复", async t => {
  const { bot } = await setup(t, (_, i) => i === 1 ? { status: 401 } : { text: "已恢复" });
  const failed = await bot.ask("第一次", sample("A"));
  assert.equal(failed.type, "reply.error");
  assert.match(failed.error, /Key/);
  assert.equal(final(await bot.ask("第二次", sample("A"))), "已恢复");
});

test("取消慢请求不回滚提问，也不产生迟到答复", async t => {
  const ready = Promise.withResolvers<void>();
  const requests: ChatRequest[] = [];
  const { bot } = await setup(t, (body, i) => {
    requests.push(body);
    ready.resolve();
    return i === 1 ? { delayMs: 3000 } : { text: "新回答" };
  });
  const old = bot.ask("旧问题", sample("A"));
  await ready.promise;
  bot.cancel();
  assert.equal((await old).type, "reply.cancelled");
  assert.equal(final(await bot.ask("新问题", sample("B"))), "新回答");
  assertAppendOnly(requests);
  assert.deepEqual(requests[1]?.messages.filter(m => m.role === "user").map(m => m.content), ["旧问题", "新问题"]);
});

test("工具反复调用会停止，不会无限请求", async t => {
  const { bot, settings } = await setup(t, () => ({ calls: 1 }));
  settings.maxRequests = 3;
  const result = await bot.ask("这件", sample("A"));
  assert.equal(result.type, "reply.error");
  assert.equal(result.metrics.requests, 3);
  assert.equal(result.metrics.captures, 1);
  assert.equal(result.metrics.imagesSent, 2);
});

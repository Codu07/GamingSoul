import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { connection, loadSettings } from "../src/config.ts";
import { BotCore } from "../src/core.ts";
import { imageUrls, startMock, type ChatRequest, type Plan, type WebResponder } from "../src/mock.ts";
import { sample } from "../src/samples.ts";
import { assertAppendOnly } from "./transcript.ts";

const url = "https://example.com/patch";
const search = { name: "web_search", args: { query: "  游戏 补丁  ", count: 10 } };
const read = { name: "web_fetch", args: { url, keyword: "护符" } };
const hit = { url, title: "补丁公告", summary: "调整护符", date: "2026-01-01" };

async function scenario(t: TestContext, plans: Plan[], respond: WebResponder) {
  const requests: ChatRequest[] = [];
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const mock = await startMock((request, i) => {
    requests.push(request);
    return plans[i - 1] ?? { text: "无法查证" };
  }, (method, body) => {
    calls.push({ method, body });
    return respond(method, body);
  });
  t.after(() => mock.close());
  const settings = loadSettings();
  const bot = new BotCore(connection(settings, "deepseek", mock.url));
  return { requests, calls, settings, bot };
}

test("DeepSeek / 截图、搜索、读原文、追问均保留上下文，模型答复原样返回", async t => {
  const { requests, calls, bot, settings } = await scenario(t, [
    { calls: 1 }, { calls: [search] }, { calls: [read] },
    { text: "[生命提高到 120](https://wrong.example/patch)。[1][99]" }, { text: "已答" },
  ], method => method === "search" ? {
    data: { results: [{ ...hit, url: url + "#1" }, hit, { url: "file:///invalid" }, { title: "测试", url: url + "2", snippet: "短摘要" }] },
  } : { data: { title: "补丁公告", content: "前".repeat(200) + "护符 +120" + "后".repeat(100) } });
  settings.web.maxPageChars = 40;
  const answer = await bot.ask("这件装备最新改了什么？", sample("A"));
  assert.equal(answer.type, "reply.final");
  assert.equal(answer.text, "[生命提高到 120](https://wrong.example/patch)。[1][99]");
  assert.deepEqual(calls, [
    { method: "search", body: { query: "游戏 补丁", count: 5, need_content: false } },
    { method: "fetch", body: { url } },
  ]);
  assert.equal(answer.metrics.searches, 1);
  assert.equal(answer.metrics.fetches, 1);
  assert.equal(answer.metrics.webErrors, 0);
  const data = JSON.parse(String(requests[2]!.messages.at(-1)?.content));
  assert.equal(data.results.length, 2);
  assert.equal(data.results[0].date, hit.date);
  assert.equal(data.results[1].summary, "短摘要");
  const page = JSON.parse(String(requests[3]!.messages.at(-1)?.content));
  assert.equal(page.id, 1);
  assert.equal(page.truncated, true);
  assert.equal(page.content.length, 40);
  assert.match(page.content, /护符 \+120/);
  await bot.ask("刚才的来源？", sample("B"));
  assert.deepEqual(requests.map(r => imageUrls(r).length), [0, 1, 1, 1, 1]);
  assertAppendOnly(requests);
  const history = JSON.stringify(requests[4]);
  assert.ok(history.includes(url));
  assert.ok(history.includes("wrong.example"));
  assert.ok(history.includes("前前前"));
});

test("同一会话 / 逐轮追加用户、助手调用、工具结果和最终原文，不重新注入系统消息", async t => {
  const { requests, bot } = await scenario(t, [
    { calls: [search] }, { calls: [{ name: "web_fetch", args: { sourceId: 1 } }] },
    { text: "第一条原始答复。[1]" },
    { text: "第二条原始答复。" },
    { calls: [search] }, { text: "第三条原始答复。[1]" },
    { text: "第四条原始答复。" },
  ], method => ({ data: method === "search" ? { results: [hit] } : { content: "护符 +120" } }));
  for (const q of ["搜护符", "继续", "再核对", "然后呢"]) {
    const answer = await bot.ask(q, sample("fail"));
    assert.equal(answer.type, "reply.final");
    if (q === "继续") assert.equal(answer.text, "第二条原始答复。");
  }
  assertAppendOnly(requests);
  const messages = requests.at(-1)!.messages;
  assert.deepEqual(messages.map(m => m.role), [
    "system", "user", "assistant", "tool", "assistant", "tool", "assistant",
    "user", "assistant", "user", "assistant", "tool", "assistant", "user",
  ]);
  assert.equal(messages[6]?.content, "第一条原始答复。[1]");
  assert.equal(messages[8]?.content, "第二条原始答复。");
  assert.equal(messages[12]?.content, "第三条原始答复。[1]");
  for (const i of [3, 5, 11]) {
    assert.ok(messages[i]?.tool_call_id);
    assert.equal(messages[i]?.tool_call_id, messages[i - 1]?.tool_calls?.[0]?.id);
  }
});

test("纯文本可联网，关闭开关后不注册工具", async t => {
  const mock = await startMock();
  t.after(() => mock.close());
  const settings = loadSettings();
  for (const enabled of [true, false]) {
    settings.web.enabled = enabled;
    const bot = new BotCore(connection(settings, "deepseek", mock.url, true));
    const answer = await bot.ask("帮我读 " + url, sample("fail"));
    assert.equal(answer.type, "reply.final");
    assert.equal(answer.metrics.fetches, enabled ? 1 : 0);
    assert.equal(answer.metrics.searches, 0);
    assert.equal(answer.metrics.captures, 0);
  }
});

test("联网工具 / 不发送空白搜索、无效 URL 和带凭据的链接", async t => {
  const { calls, bot } = await scenario(t, [{ calls: [
    { name: "web_search", args: { query: "  " } },
    { name: "web_fetch", args: { url: "file:///example" } },
    { name: "web_fetch", args: { url: "https://user:abc@example.com" } },
  ] }], () => ({}));
  const answer = await bot.ask("测试输入", sample("fail"));
  assert.equal(answer.metrics.webErrors, 3);
  assert.equal(calls.length, 0);
});

test("联网工具 / 并发去重和请求上限", async t => {
  const { calls, requests, bot, settings } = await scenario(t, [{ calls: [search, search, read] }], () => ({ data: { results: [] } }));
  settings.web.maxCalls = 1;
  const answer = await bot.ask("查两次", sample("fail"));
  assert.equal(calls.length, 1);
  assert.equal(answer.metrics.webErrors, 2);
  assert.equal(requests[1]?.tool_choice, "none");
  await bot.ask("再查一次", sample("fail"));
  assert.ok(requests[2]?.tools?.some(t => t.function.name === "web_search"));
  assert.equal(requests[2]?.tool_choice, undefined);
  assertAppendOnly(requests);
});

test("联网工具 / 无结果、服务限流、正文缺失与超时都能继续对话，不重试", async t => {
  for (const [tool, response, errors] of [
    [search, { data: { results: [] } }, 0],
    [search, { status: 429, data: { error: "sensitive response" } }, 1],
    [read, { data: { title: "empty", content: " " } }, 1],
    [read, { delayMs: 1000 }, 1],
  ] as const) {
    const { settings, calls, requests, bot } = await scenario(t, [{ calls: [tool] }], () => response);
    settings.web.timeoutMs = 100;
    const answer = await bot.ask("查证一下", sample("fail"));
    assert.equal(answer.type, "reply.final");
    assert.equal(answer.text, "无法查证");
    assert.equal(answer.metrics.webErrors, errors);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify(requests[1]), /sensitive response|local-mock-deepseek/);
    assert.equal((await bot.ask("下一题", sample("A"))).type, "reply.final");
  }
});

test("联网工具 / 取消等待中的请求，无迟到答复", { timeout: 5000 }, async t => {
  const ready = Promise.withResolvers<void>();
  const { bot, requests } = await scenario(t, [{ calls: [read] }], () => {
    ready.resolve();
    return { delayMs: 10000 };
  });
  const old = bot.ask("旧问题", sample("A"));
  await ready.promise;
  bot.cancel();
  assert.equal((await old).type, "reply.cancelled");
  assert.equal(requests.length, 1);
  assert.equal((await bot.ask("新问题", sample("B"))).type, "reply.final");
  assertAppendOnly(requests);
});

test("按来源编号读取，404 后可改用另一篇，日志区分失败与成功", async t => {
  const backup = "https://example.org/leveling?ref=private#part";
  const { bot, calls, requests, settings } = await scenario(t, [
    { calls: [search] },
    { calls: [{ name: "web_fetch", args: { sourceId: 1 } }] },
    { calls: [{ name: "web_fetch", args: { sourceId: 2, keyword: "升级表" } }] },
    { text: "按升级表加点。[2]" },
  ], (method, body) => method === "search" ? { data: { results: [
    { ...hit, summary: "第一条".repeat(200) }, { title: "备选攻略", url: backup }
  ] } } : body.url === url ? { status: 404, data: { error: "service details" } }
    : { data: { content: "前".repeat(200) + "升级表" + "后".repeat(100) } });
  settings.web.maxPageChars = 50;
  settings.web.maxSummaryChars = 80;
  settings.web.maxCalls = 3;
  const reply = await bot.ask("最新版本怎么加点？", sample("fail"));
  assert.equal(reply.type, "reply.final");
  assert.equal(reply.text, "按升级表加点。[2]");
  assert.deepEqual(calls.slice(1).map(c => c.body.url), [url, backup]);
  const result = JSON.parse(String(requests[1]!.messages.at(-1)?.content));
  assert.equal(result.results[0].summary.length, 80);
  assert.equal(result.results[1].site, "example.org");
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.match(String(requests[2]!.messages.at(-1)?.content), /404.*还可联网 1 次.*换/);
  assert.doesNotMatch(String(requests[2]!.messages.at(-1)?.content), /service details|网页不存在/);
  const final = requests[3]!;
  assert.match(String(final.messages.at(-1)?.content), /升级表/);
  assert.match(String(final.messages[0]?.content), /补丁号.*官方补丁说明/);
  assert.equal(final.tool_choice, "none");
  assertAppendOnly(requests);
  const { webTrace: trace, webErrors } = reply.metrics;
  assert.equal(webErrors, 1);
  assert.deepEqual(trace?.map(r => r.status), [200, 404, 200]);
  assert.deepEqual(trace?.[0]?.resultIds, [1, 2]);
  assert.match(trace?.[1]?.error ?? "", /404/);
  assert.equal(trace?.[2]?.target, "https://example.org/leveling");
  assert.equal(trace?.[2]?.chars, 50);
  assert.ok(trace?.every(r => r.elapsedMs >= 0));
  assert.doesNotMatch(JSON.stringify(trace), /private|local-mock|service details|升级表/);
});

test("搜索预算 / 改写空格和条数不重发，编号跟随会话，最后一轮保留给回答", async t => {
  const byId = { name: "web_fetch", args: { sourceId: 1 } };
  const { bot, calls, requests, settings } = await scenario(t, [
    { calls: [search] },
    { calls: [{ name: "web_search", args: { query: "游戏    补丁", count: 1 } }] },
    { text: "已有结果。[1]" },
    { calls: [byId] },
    { text: "查看原文。[1]" },
    { calls: [byId] },
  ], method => ({ data: method === "search" ? { results: [hit] } : { content: "详情" } }));
  settings.maxRequests = 3;
  const first = await bot.ask("查更新", sample("fail"));
  assert.equal(first.type, "reply.final");
  assert.equal(first.metrics.webErrors, 1);
  assert.equal(requests[2]?.tool_choice, "none");
  const second = await bot.ask("读刚才的来源", sample("fail"));
  assert.equal(second.metrics.webErrors, 0);
  assert.equal(second.metrics.fetches, 1);
  assertAppendOnly(requests);
  bot.end();
  const third = await bot.ask("读编号 1", sample("fail"));
  assert.equal(third.metrics.webErrors, 1);
  assert.equal(third.metrics.fetches, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(requests[5]?.messages.map(m => m.role), ["system", "user"]);
});

test("加点表只取一篇，优先连续点数行，限定长度并保留其真实来源", async t => {
  const guide = "https://example.org/guide";
  const { bot, calls, requests, settings } = await scenario(t, [
    { calls: [{ name: "web_search", args: { query: "技能加点顺序" } }] },
    { text: "先闪避再反击。[2]" },
  ], () => ({ data: { results: [
    { ...hit, content: "1–70 级开荒攻略。Level 1 to 70" },
    { title: "逐级表", url: guide, content: "菜单".repeat(1000) +
      "\n| 1 | [闪避](https://example.org/dodge) |\n| 2 | 反击 |\n| 3 | 提升等级 |\n" + "附录".repeat(80) },
    { title: "其他路线", url: guide + "2", content: "1 | 点燃\n2 | 猛击" }
  ] } }));
  settings.web.maxPageChars = 60;
  const reply = await bot.ask("玩家问加点", sample("fail"));
  assert.equal(reply.type, "reply.final");
  assert.equal(calls[0]?.body.need_content, true);
  assert.equal(calls.length, 1);
  const result = JSON.parse(String(requests[1]!.messages.at(-1)?.content));
  assert.equal(result.passage.id, 2);
  assert.equal(result.passage.table, true);
  assert.equal(result.passage.content.length, 60);
  assert.match(result.passage.content, /闪避.*\n.*反击/);
  assert.doesNotMatch(result.passage.content, /菜单|点燃|https/);
  assert.equal(reply.text, "先闪避再反击。[2]");
});

test("低可信域名及子域名排在末尾，只作线索，相似域名不受影响", async t => {
  const other = "https://notali213.net/patch";
  const { bot, requests } = await scenario(t, [
    { calls: [{ name: "web_search", args: { query: "技能加点" } }] },
    { calls: [{ name: "web_fetch", args: { sourceId: 2 } }] },
    { text: "尚未核实。" },
  ], method => method === "search" ? { data: { results: [
    { ...hit, url: "https://gl.ali213.net/a", content: "1 | A\n2 | B" },
    { ...hit, url: "https://ali213.net/b" }, { ...hit, url: other },
  ] } } : { data: { content: "未经核实的说明" } });
  const answer = await bot.ask("查一下加点", sample("fail"));
  assert.equal(answer.type, "reply.final");
  const searchData = JSON.parse(String(requests[1]?.messages.at(-1)?.content));
  assert.deepEqual(searchData.results.map((r: { lowTrust?: boolean }) => !!r.lowTrust), [false, true, true]);
  assert.equal(searchData.passage, undefined);
  assert.equal(JSON.parse(String(requests[2]?.messages.at(-1)?.content)).lowTrust, true);
  assert.equal(answer.text, "尚未核实。");
});

test("限流时提前结束联网，不向模型或日志转发原始错误响应", async t => {
  const { bot, requests } = await scenario(t, [
    { calls: [{ name: "web_search", args: { query: "test local-mock-deepseek" } }] }
  ], () => ({ status: 429, data: { error: "sensitive response" } }));
  const result = await bot.ask("查最新公告", sample("fail"));
  assert.equal(requests[1]?.tool_choice, "none");
  assert.equal(result.metrics.webTrace?.[0]?.status, 429);
  assert.doesNotMatch(JSON.stringify(result.metrics), /local-mock-deepseek|sensitive response/);
  assert.doesNotMatch(String(requests[1]?.messages.at(-1)?.content), /sensitive response/);
});

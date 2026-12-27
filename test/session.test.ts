import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { connection, loadSettings, type Provider } from "../src/config.ts";
import { BotCore } from "../src/core.ts";
import { startMock, type ChatRequest, type Plan } from "../src/mock.ts";
import { Session } from "../src/protocol.ts";
import { sample } from "../src/samples.ts";
import { assertAppendOnly } from "./transcript.ts";

const submit = (id: string, text: string) => JSON.stringify({ type: "message.submit", messageId: id, text });
const end = JSON.stringify({ type: "session.end" });
const cancel = (id: string) => JSON.stringify({ type: "message.cancel", messageId: id });
const search = { name: "web_search", args: { query: "练习护符补丁" } };
const read = { name: "web_fetch", args: { sourceId: 1 } };

// Observe the real Pi instance without replacing its implementation or exposing a production history API.
async function harness(t: TestContext, plans: Plan[], provider: Provider = "deepseek") {
  const prompts = t.mock.method(Agent.prototype, "prompt");
  function agent(): Agent {
    const current = prompts.mock.calls.at(-1)?.this;
    assert.ok(current instanceof Agent);
    return current;
  }
  const wire: ChatRequest[] = [];
  const snapshots: AgentMessage[][] = [];
  const mock = await startMock((req, i) => {
    wire.push(req);
    snapshots.push(structuredClone(agent().state.messages));
    return plans[i - 1] ?? { status: 500 };
  });
  t.after(() => mock.close());
  const core = new BotCore(connection(loadSettings(), provider, mock.url));
  type Event = Parameters<ConstructorParameters<typeof Session>[1]>[0];
  const events: Event[] = [];
  const pending = Promise.withResolvers<Extract<Event, { type: "tool.request" }>>();
  const session = new Session(core, event => {
    events.push(event);
    if (event.type === "tool.request") pending.resolve(event);
  });
  t.after(() => session.end());
  function verifyHistory() {
    const messages = agent().state.messages;
    assert.ok(prompts.mock.calls.every(call => call.this === agent()), "同一会话必须复用同一 Pi Agent");
    assert.equal(messages.filter(m => m.role === "system").length, 1);
    assertAppendOnly(wire);
    for (const before of snapshots) {
      assert.deepEqual(messages.slice(0, before.length), before, "Pi 历史消息被修改");
    }
    t.diagnostic("Pi 消息顺序  " + messages.map(m => {
      if (m.role === "assistant") return "assistant(" + m.stopReason + ")";
      return m.role === "toolResult" ? "tool(" + m.toolName + ")" : m.role;
    }).join(" → "));
    t.diagnostic("各次 HTTP 请求的消息条数  " + wire.map(r => r.messages.length).join(" → "));
    return messages;
  }
  return { session, events, pending: pending.promise, wire, agent, verifyHistory };
}

test("会话 / 排队消息按题执行，保留完整工具链，最终回答只入历史一次", async t => {
  const { session, events, wire, verifyHistory } = await harness(t, [
    { text: "目标已记录。" }, { calls: [search] }, { calls: [read] },
    { text: "生命上限提高。[1]" }, { text: "优先生存。" },
  ]);
  session.receive(submit("a", "今天优先生存。"));
  session.receive(submit("b", "查一下练习护符。"));
  session.receive(submit("c", "取消排队的输入。"));
  session.receive(cancel("c"));
  session.receive(submit("d", "我之前的偏好？"));
  await session.idle();
  const messages = verifyHistory();
  assert.deepEqual(messages.map(m => m.role), [
    "system", "user", "assistant",
    "user", "assistant", "toolResult", "assistant", "toolResult", "assistant",
    "user", "assistant",
  ]);
  assert.deepEqual(messages.filter(m => m.role === "user").map(m => m.content),
    ["今天优先生存。", "查一下练习护符。", "我之前的偏好？"]);
  for (const [i, req] of wire.entries()) {
    assert.deepEqual(req.messages.map(m => m.role), messages.slice(0, [2, 4, 6, 8, 10][i])
      .map(m => m.role === "toolResult" ? "tool" : m.role));
  }
  const replies = events.filter(e => e.type === "reply.final");
  assert.deepEqual(replies.map(e => e.messageId), ["a", "b", "d"]);
  assert.equal(events.filter(e => e.type === "reply.cancelled").length, 1);
  assert.equal(replies[1]!.text, "生命上限提高。[1]");
  assert.equal(wire.at(-1)?.messages[8]?.content, "生命上限提高。[1]");
});

test("会话 / 并行工具按调用配对，预算只约束当次请求，后续连续追问保留全部历史", async t => {
  const questions = Array.from({ length: 12 }, (_, i) => "追问 " + (i + 1));
  const { session, events, wire, verifyHistory } = await harness(t, [
    { calls: [search, { name: "web_search", args: { query: "练习装备调整" } }] },
    { calls: [read, { name: "web_fetch", args: { url: "https://example.org/second" } }] },
    { text: "原始回答。[1][2]" },
    ...questions.map(text => ({ text: "回答 " + text })),
  ]);
  session.receive(submit("start", "核对两份练习资料。"));
  for (const q of questions) session.receive(submit(q, q));
  await session.idle();
  const messages = verifyHistory();
  assert.equal(wire.length, questions.length + 3);
  assert.deepEqual(messages.slice(0, 9).map(m => m.role), [
    "system", "user", "assistant", "toolResult", "toolResult",
    "assistant", "toolResult", "toolResult", "assistant",
  ]);
  assert.equal(wire[2]?.tool_choice, "none");
  assert.equal(wire[3]?.tool_choice, undefined);
  assert.equal(messages.length, 9 + 2 * questions.length);
  assert.deepEqual(events.filter(e => e.type === "reply.final").map(e => e.messageId), ["start", ...questions]);
  assert.deepEqual(messages.slice(9).filter(m => m.role === "user").map(m => m.content), questions);
});

for (const provider of ["deepseek", "kimi"] as const) {
  test(provider + " / 图片归属工具结果，追问不增加截图，结束后重建会话", { timeout: 5000 }, async t => {
    const { session, agent, pending, wire, verifyHistory } = await harness(t, [
      { calls: 1 }, { text: "看到了。" }, { text: "沿用上一件。" }, { text: "新对话。" },
    ], provider);
    session.receive(submit("1", "看这件。"));
    const req = await pending;
    const frame = await sample("A")(new AbortController().signal);
    session.receive(JSON.stringify({ ...req, type: "tool.result", image: frame }));
    session.receive(submit("2", "为什么？"));
    await session.idle();
    const before = agent();
    const history = verifyHistory();
    assert.deepEqual(history.map(m => m.role),
      ["system", "user", "assistant", "toolResult", "assistant", "user", "assistant"]);
    const tool = history[3]!;
    assert.equal(tool.role, "toolResult");
    assert.equal(tool.content.find(p => p.type === "image")?.data, frame.data);
    // Pi's Chat Completions adapter uses a separate image attachment after the textual tool result.
    assert.deepEqual(wire[1]?.messages.map(m => m.role), ["system", "user", "assistant", "tool", "user"]);
    session.receive(end);
    session.receive(submit("1", "全新开始。"));
    await session.idle();
    assert.notEqual(agent(), before);
    assert.deepEqual(agent().state.messages.map(m => m.role), ["system", "user", "assistant"]);
    assert.deepEqual(wire.at(-1)?.messages.map(m => m.role), ["system", "user"]);
    assert.doesNotMatch(JSON.stringify(wire.at(-1)), /看这件|data:image/);
  });
}

test("会话 / 截图中途取消、迟到结果和服务错误后继续追加", { timeout: 5000 }, async t => {
  const { session, pending, events, wire, verifyHistory } = await harness(t, [
    { calls: 1 }, { status: 503 }, { text: "恢复。" },
  ]);
  session.receive(submit("1", "看看当前装备。"));
  const req = await pending;
  session.receive(cancel("1"));
  session.receive(submit("2", "第二个问题。"));
  session.receive(JSON.stringify({ ...req, type: "tool.result", error: "迟到的结果" }));
  session.receive(submit("3", "继续。"));
  await session.idle();
  assert.deepEqual(events.map(e => e.type), ["tool.request", "reply.cancelled", "reply.error", "reply.final"]);
  const history = verifyHistory();
  assert.equal(history.filter(m => m.role === "user").length, 3);
  assert.equal(history.filter(m => m.role === "assistant" && m.stopReason === "stop").length, 1);
  assert.doesNotMatch(JSON.stringify(wire), /迟到的结果/);
  assert.equal(wire.at(-1)?.messages.at(-1)?.content, "继续。");
});

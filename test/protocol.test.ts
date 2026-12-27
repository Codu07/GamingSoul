import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { sample } from "../src/samples.ts";
import { connection, loadSettings } from "../src/config.ts";
import { BotCore } from "../src/core.ts";
import { Session } from "../src/protocol.ts";
import { startMock } from "../src/mock.ts";

function sidecar(t: TestContext) {
  const child = spawn(process.execPath, ["src/cli.ts", "--jsonl", "--mock", "--provider", "kimi"]);
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  t.after(() => { output.close(); child.kill(); });
  return {
    send(data: object | string) {
      child.stdin.write((typeof data === "string" ? data : JSON.stringify(data)) + "\n");
    },
    async next() {
      const line = await lines.next();
      assert.ok(!line.done, stderr);
      return JSON.parse(line.value);
    },
    async finish() {
      const exit = once(child, "close");
      child.stdin.end();
      const [code] = await exit;
      assert.equal(code, 0, stderr);
      assert.equal((await lines.next()).done, true, "多余的 stdout 输出");
    },
  };
}

const question = (messageId: string, text = "这件换吗？") => ({ type: "message.submit", messageId, text });
const abort = new AbortController();

test("JSONL 子进程 / 不输出提示词、匹配截图、忽略错号及重复结果", { timeout: 8000 }, async t => {
  const p = sidecar(t);
  p.send("bad-json");
  assert.equal((await p.next()).type, "protocol.error");
  p.send(question("first"));
  const request = await p.next();
  assert.equal(request.type, "tool.request");
  assert.equal(request.name, "capture_screen");
  assert.equal(request.messageId, "first");
  assert.deepEqual(request.args, {});
  const image = await sample("B")(abort.signal);
  const result = { type: "tool.result", messageId: "first", callId: request.callId, image };
  p.send({ ...result, callId: "wrong", error: "错号" });
  p.send(result);
  p.send(result);
  const reply = await p.next();
  assert.equal(reply.type, "reply.final");
  assert.match(reply.text, /松林/);
  assert.equal(reply.metrics.imagesSent, 1);
  p.send(question("first"));
  assert.equal((await p.next()).type, "protocol.error");
  p.send(question("next", "那我只刷小怪呢？"));
  const followup = await p.next();
  assert.equal(followup.metrics.captures, 0);
  assert.equal(followup.metrics.imagesSent, 1);
  assert.match(followup.text, /小怪/);
  await p.finish();
});

test("JSONL 子进程 / 取消待截图问题，立刻再问，迟到截图失效", { timeout: 8000 }, async t => {
  const p = sidecar(t);
  p.send(question("old"));
  const req = await p.next();
  p.send({ type: "message.cancel", messageId: "old" });
  p.send(question("new"));
  const cancelled = await p.next();
  assert.equal(cancelled.type, "reply.cancelled");
  assert.equal(cancelled.metrics.imagesSent, 0);
  const next = await p.next();
  assert.equal(next.messageId, "new");
  p.send({ type: "tool.result", callId: req.callId, messageId: "old", image: await sample("A")(abort.signal) });
  p.send({ type: "tool.result", callId: next.callId, messageId: "new", error: "窗口已关闭" });
  const answer = await p.next();
  assert.equal(answer.type, "reply.final");
  assert.match(answer.text, /口述/);
  assert.equal(answer.metrics.imagesSent, 0);
  await p.finish();
});

test("JSONL 子进程 / 结束陪伴时清理正在进行和排队的问题", { timeout: 8000 }, async t => {
  const p = sidecar(t);
  p.send(question("one", "今天优先生存"));
  await p.next();
  p.send(question("two"));
  assert.equal((await p.next()).type, "tool.request");
  p.send(question("three", "今天优先生存"));
  p.send({ type: "session.end" });
  p.send(question("one", "刚才我想优先什么"));
  assert.equal((await p.next()).type, "session.ended");
  const answer = await p.next();
  assert.equal(answer.messageId, "one");
  assert.match(answer.text, /还没有/);
  await p.finish();
});

test("桌面宿主没有返回截图时按时结束等待，继续口述", { timeout: 5000 }, async t => {
  const mock = await startMock();
  t.after(() => mock.close());
  const settings = loadSettings();
  settings.captureTimeoutMs = 80;
  const events: string[] = [];
  const session = new Session(new BotCore(connection(settings, "deepseek", mock.url)), e => events.push(e.type));
  session.receive(JSON.stringify(question("timeout")));
  await session.idle();
  assert.deepEqual(events, ["tool.request", "reply.final"]);
});

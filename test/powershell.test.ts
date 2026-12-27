import assert from "node:assert/strict";
import { mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { connection, loadSettings, type Provider } from "../src/config.ts";
import { BotCore } from "../src/core.ts";
import { startMock, type ChatRequest, type Plan } from "../src/mock.ts";
import { Session } from "../src/protocol.ts";
import { assertAppendOnly } from "./transcript.ts";

const windows = { skip: process.platform !== "win32", timeout: 20000 };
const command = (command: string, timeout?: number) => ({ name: "powershell", args: { command, timeout } });
const submit = (id: string, text: string) => JSON.stringify({ type: "message.submit", messageId: id, text });

async function setup(t: TestContext, plans: Plan[], provider: Provider = "deepseek", enabled = true) {
  const wire: ChatRequest[] = [];
  const mock = await startMock((request, i) => {
    wire.push(request);
    return plans[i - 1] ?? { text: "已收到。" };
  });
  t.after(() => mock.close());
  const settings = loadSettings();
  settings.powershell.enabled = enabled;
  const core = new BotCore(connection(settings, provider, mock.url, true));
  const events: Parameters<ConstructorParameters<typeof Session>[1]>[0][] = [];
  const session = new Session(core, event => events.push(event));
  t.after(() => session.end());
  return { session, events, settings, wire };
}

test("关闭 PowerShell 后仍可独立使用文件工具", async t => {
  const { session, wire } = await setup(t, [], "kimi", false);
  session.receive(submit("1", "你好"));
  await session.idle();
  assert.deepEqual(wire[0]?.tools?.map(t => t.function.name), ["read", "write", "edit", "ls"]);
});

test("PowerShell / 通过对话入口依次写入和读取中文临时文件，追问保留调用与结果", windows, async t => {
  const dir = await mkdtemp(join(tmpdir(), "Gaming Soul 测试-"));
  const file = join(dir, "验证 [1].txt");
  t.after(async () => {
    await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(dir);
  });
  const path = "'" + file.replaceAll("'", "''") + "'";
  const { session, wire, events } = await setup(t, [
    { calls: [
      command("Set-Content -LiteralPath " + path + " -Encoding UTF8 -Value '游戏伙伴'"),
      command("Get-Content -LiteralPath " + path + " -Encoding UTF8"),
    ] },
    { text: "写入并读回了测试文件。" },
  ]);
  session.receive(submit("1", "在临时目录验证文件读写"));
  session.receive(submit("2", "刚才写入了什么？"));
  await session.idle();
  assert.deepEqual(events.map(e => e.type), ["reply.final", "reply.final"]);
  const reply = events[0]!;
  assert.equal(reply.type, "reply.final");
  assert.equal(reply.metrics.powershellCalls, 2);
  assert.equal(reply.metrics.powershellErrors, 0);
  assert.equal((await readFile(file, "utf8")).trim(), "游戏伙伴");
  assert.equal(String(wire[1]?.messages.at(-1)?.content).trim(), "游戏伙伴");
  assert.deepEqual(wire[2]?.messages.map(m => m.role),
    ["system", "user", "assistant", "tool", "tool", "assistant", "user"]);
  assertAppendOnly(wire);
});

test("PowerShell / Kimi 纯文本模式，非零退出码、超时、调用预算与下一题恢复", windows, async t => {
  const { session, wire, events, settings } = await setup(t, [
    { calls: [command("Write-Output 'local-mock-kimi'; exit 7"), command("Start-Sleep -Seconds 10", 0.25),
      command("Write-Output 'should-not-run'")] },
    { text: "未完成。" },
    { calls: [command("Write-Output '已恢复'")] },
  ], "kimi");
  settings.powershell.maxCalls = 2;
  session.receive(submit("1", "测试失败处理"));
  session.receive(submit("2", "继续"));
  await session.idle();
  assert.deepEqual(wire[0]?.tools?.map(t => t.function.name), ["powershell", "read", "write", "edit", "ls"]);
  const results = wire[1]!.messages.filter(m => m.role === "tool");
  assert.match(String(results[0]?.content), /exited with code 7/);
  assert.doesNotMatch(String(results[0]?.content), /local-mock-kimi/);
  assert.match(String(results[1]?.content), /timed out/);
  assert.match(String(results[2]?.content), /次数已用完/);
  const first = events[0]!;
  assert.equal(first.type, "reply.final");
  assert.equal(first.metrics.powershellCalls, 2);
  assert.equal(first.metrics.powershellErrors, 3);
  assert.match(String(wire[3]?.messages.at(-1)?.content), /已恢复/);
  assertAppendOnly(wire);
});

test("PowerShell / 取消运行中的命令，不执行同批后续命令", windows, async t => {
  const dir = await mkdtemp(join(tmpdir(), "GamingSoul-cancel-"));
  const ready = join(dir, "started");
  t.after(async () => {
    await unlink(ready).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(dir);
  });
  const { session, events, wire } = await setup(t, [
    { calls: [command("Set-Content -LiteralPath '" + ready.replaceAll("'", "''") +
      "' -Value 'started'; Start-Sleep -Seconds 30"), command("Write-Output 'later'")] },
  ]);
  session.receive(submit("1", "运行可取消的测试"));
  const { setTimeout: wait } = await import("node:timers/promises");
  for (let i = 0; i < 200 && !await readFile(ready).catch(() => undefined); i++) await wait(25);
  assert.ok(await readFile(ready));
  session.receive(JSON.stringify({ type: "message.cancel", messageId: "1" }));
  session.receive(submit("2", "继续"));
  await session.idle();
  assert.deepEqual(events.map(e => e.type), ["reply.cancelled", "reply.final"]);
  const first = events[0]!;
  assert.equal(first.type, "reply.cancelled");
  assert.equal(first.metrics.powershellCalls, 1);
  assertAppendOnly(wire);
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connection, loadSettings } from "../src/config.ts";
import { BotCore } from "../src/core.ts";
import { startMock, type ChatRequest, type Plan } from "../src/mock.ts";
import { Session } from "../src/protocol.ts";
import { assertAppendOnly } from "./transcript.ts";

for (const provider of ["deepseek", "kimi"] as const) {
  test(provider + " / Pi 文件工具顺序读写、局部编辑、列目录、匹配失败与追问", async t => {
    const dir = await mkdtemp(join(tmpdir(), "Gaming Soul 文件-"));
    const file = "练习 [1].ini";
    const path = join(dir, file);
    t.after(async () => {
      await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      await rmdir(dir);
    });
    const original = "角色=游侠\n音量=40\n字幕=开\n";
    const updated = original.replace("音量=40", "音量=70");
    const edit = { name: "edit", args: { path, edits: [{ oldText: "音量=40", newText: "音量=70" }] } };
    const plans: Plan[] = [
      { calls: [
        { name: "write", args: { path, content: original } },
        { name: "ls", args: { path: dir } },
        { name: "read", args: { path, offset: 2, limit: 1 } },
      ] },
      { calls: [edit, { name: "read", args: { path } }] },
      { text: "已核对。" },
      { calls: [edit] },
      { text: "旧值已不存在。" },
    ];
    const wire: ChatRequest[] = [];
    const mock = await startMock((request, i) => {
      wire.push(request);
      return plans[i - 1] ?? { status: 500 };
    });
    t.after(() => mock.close());
    const config = connection(loadSettings(), provider, mock.url, provider === "kimi");
    const events: string[] = [];
    const session = new Session(new BotCore(config), event => events.push(event.type));
    const ask = async (messageId: string, text: string) => {
      session.receive(JSON.stringify({ type: "message.submit", messageId, text }));
      await session.idle();
    };
    await ask("1", "创建练习配置，列出目录并读取音量，把 40 改成 70 后核对。");
    assert.deepEqual(events, ["reply.final"]);
    const firstBatch = wire[1]!.messages.filter(m => m.role === "tool");
    assert.equal(firstBatch.length, 3);
    assert.match(String(firstBatch[1]!.content), /练习 \[1\]\.ini/);
    assert.match(String(firstBatch[2]!.content), /音量=40/);
    assert.doesNotMatch(String(firstBatch[2]!.content), /角色|字幕/);
    assert.equal(String(wire[2]!.messages.at(-1)?.content).trim(), updated.trim());
    assert.equal(await readFile(path, "utf8"), updated);
    await ask("2", "再按之前的旧值执行一次替换。");
    assert.deepEqual(events, ["reply.final", "reply.final"]);
    assert.match(String(wire[4]!.messages.at(-1)?.content), /not find|not found|no match/i);
    assert.equal(await readFile(path, "utf8"), updated);
    assertAppendOnly(wire);
  });
}

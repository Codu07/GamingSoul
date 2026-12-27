import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { connection, loadSettings } from "../src/config.ts";
import { checkProfile } from "../src/desktop.ts";
import { startMock, type ChatRequest, type Responder } from "../src/mock.ts";

async function check(t: TestContext, respond?: Responder, textOnly = false) {
  const wire: ChatRequest[] = [];
  const mock = await startMock(respond && ((body, i) => {
    wire.push(body);
    return respond(body, i);
  }));
  t.after(() => mock.close());
  const settings = loadSettings();
  settings.web.enabled = false;
  settings.providers.kimi.model = "custom-model";
  return { wire, result: await checkProfile(connection(settings,"kimi",mock.url,textOnly)) };
}

test("桌面连接测试 / 纯文本自检不注册任何工具，使用指定型号", async t => {
  const { result, wire } = await check(t, () => ({ text: "你好" }), true);
  assert.deepEqual(result, { connected: true, tools: false, vision: false });
  assert.equal(wire.length, 1);
  assert.equal(wire[0]!.model,"custom-model");
  assert.equal(wire[0]!.tools?.length ?? 0,0);
});

test("桌面连接测试 / 区分连通、工具调用、收到图片但答错、完整通过", async t => {
  const { result: noTool, wire } = await check(t, () => ({ text: "没有工具" }));
  assert.ok(noTool.connected && !noTool.tools && !noTool.vision);
  assert.deepEqual(wire[1]!.tools?.map(x => x.function.name),["capture_screen"]);
  const { result: wrong } = await check(t, (_,i) => i === 2 ? { calls: 1 } : { text: "看不清" });
  assert.ok(wrong.connected && wrong.tools && !wrong.vision);
  const { result: incompatible } = await check(t, (_,i) =>
    i === 2 ? { calls: 1 } : i === 3 ? { status: 422 } : { text: "你好" });
  assert.ok(incompatible.connected && incompatible.tools && !incompatible.vision);
  assert.match(incompatible.error!,/纯文本/);
  const { result } = await check(t);
  assert.ok(result.connected && result.tools && result.vision);
});

for (const [status, message] of [[401,/Key/], [402,/余额/], [404,/模型/], [429,/频繁/]] as const) {
  test("桌面连接测试 / " + status + " 失败后不发图或重试", async t => {
    const { result, wire } = await check(t, () => ({ status }));
    assert.equal(wire.length, 1);
    assert.ok(!result.connected && !result.tools && !result.vision);
    assert.match(result.error!,message);
  });
}

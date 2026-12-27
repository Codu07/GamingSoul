import assert from "node:assert/strict";
import type { ChatRequest } from "../src/mock.ts";

/** Compare what the provider received, including tool IDs, reasoning fields and image data. */
export function assertAppendOnly(requests: ChatRequest[]) {
  assert.ok(requests.length > 0);
  const messages = requests.at(-1)!.messages;
  assert.equal(messages[0]?.role, "system");
  assert.equal(messages.filter(m => m.role === "system").length, 1);
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool") {
      assert.ok(message.tool_call_id && pending.delete(message.tool_call_id), "工具结果缺少调用或重复返回");
      continue;
    }
    assert.equal(pending.size, 0, "工具结果尚未收齐就插入了其他消息");
    for (const call of message.tool_calls ?? []) {
      assert.equal(message.role, "assistant");
      assert.ok(call.id && !pending.has(call.id), "同一轮工具调用的编号必须唯一");
      pending.add(call.id);
    }
  }
  assert.equal(pending.size, 0, "请求中存在未配对的工具调用");
  for (let i = 1; i < requests.length; i++) {
    const before = requests[i - 1]!;
    const after = requests[i]!;
    assert.ok(after.messages.length > before.messages.length, "每轮都要追加消息");
    assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages,
      "请求 " + (i + 1) + " 改写了历史消息");
    assert.deepEqual(after.tools, before.tools, "工具声明必须保持不变");
  }
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { loadSettings } from "../../src/config.ts";
import type { Answer } from "../../src/core.ts";

// Keep the player input independent of the evaluation criteria. Only send the question.
const cases = [
  {
    id: "rogue-s16",
    question: "s16游侠开荒应该怎么加点",
    version: /S\s*16|第?\s*16\s*赛季/i,
    review: [
      "说明按哪款游戏作答，使用同一赛季、同一流派的逐级攻略。",
      "前几次投入可照做，区分职业任务、专精解锁和后期装备条件。",
      "若推荐内视，核实 15 级职业任务与 20 级内视的区别。"
    ],
  },
  {
    id: "witcher-3-latest",
    question: "巫师3最新版本技能怎么加点比较好.",
    version: /\d+\.\d+/,
    review: [
      "从官方补丁确认当前版本和平台，检查攻略与补丁是否兼容。",
      "给一条适合当前阶段的逐点路线，说明前置技能和用法。",
      "若涉及三连打击，核对同类攻击的触发条件。毒性上限要注明配方与装备前提。"
    ],
  },
];

const live = process.argv.includes("--live");
const settings = loadSettings();
for (const c of cases) {
  test((live ? "LIVE" : "Mock") + " / Bot 对话入口 / " + c.question, t => {
    // One CLI process per case prevents answers and source IDs leaking across cases.
    const child = spawnSync(process.execPath, [
      "src/cli.ts", "--jsonl", "--provider", "deepseek", live ? "--live" : "--mock",
    ], {
      input: JSON.stringify({ type: "message.submit", messageId: c.id, text: c.question }) + "\n",
      encoding: "utf8",
      timeout: settings.requestTimeoutMs * settings.maxRequests + settings.web.timeoutMs * settings.web.maxCalls + 10000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const lines = child.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1, "应直接返回一个最终回答，不应要求截图");
    const reply = JSON.parse(lines[0]!) as Answer & { messageId: string };
    assert.equal(reply.messageId, c.id);
    assert.equal(reply.type, "reply.final", reply.type === "reply.error" ? reply.error : reply.type);
    const { metrics: m, text } = reply;
    if (live) {
      t.diagnostic(JSON.stringify(m));
      t.diagnostic(text);
      t.diagnostic("人工复核项\n" + c.review.join("\n"));
    }
    assert.equal(m.finalReplies, 1);
    assert.equal(m.captures + m.imagesSent, 0);
    assert.ok(m.searches >= 1 && m.searches + m.fetches <= settings.web.maxCalls);
    assert.equal(m.webTrace?.length, m.searches + m.fetches);
    const ids = new Set(m.webTrace?.filter(call => call.tool === "web_search" && !call.error)
      .flatMap(call => call.resultIds ?? []));
    assert.ok(ids.size > 0, "搜索必须实际返回来源");
    assert.doesNotMatch(text, /[\[【［]\s*\d+(?:\s*[,，、-]\s*\d+)*\s*[\]】］]/, "语音正文不应包含来源编号");
    if (live) {
      assert.match(text, c.version, "应给出适用版本");
    } else {
      assert.equal(m.fetches, 1);
      assert.equal(m.webErrors, 0);
      assert.match(text, /模拟补丁/);
    }
  });
}

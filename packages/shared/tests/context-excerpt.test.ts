import { describe, expect, it } from "bun:test";
import { buildContextExcerpt, listExcerptRounds, estimateExcerptTokens, EXCERPT_CAPS } from "../src/context-excerpt";
const user = (t: string) => ({ role: "user", content: t, timestamp: 1 });
const assistant = (t: string) => ({ role: "assistant", content: [{ type: "text", text: t }], timestamp: 2 });
const assistantWithTools = () => ({ role: "assistant", content: [{ type: "thinking", thinking: "…" }, { type: "toolCall", id: "c1", name: "bash", arguments: {} }, { type: "toolCall", id: "c2", name: "read", arguments: {} }, { type: "text", text: "完成" }], timestamp: 3 });
const toolResult = { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "巨大输出".repeat(500) }], isError: false, timestamp: 4 };

describe("listExcerptRounds", () => {
  it("从最近往前取 N 轮，返回顺序为旧→新", () => {
    const r = listExcerptRounds([user("一"), assistant("答一"), user("二"), assistant("答二"), user("三"), assistant("答三")], 2);
    expect(r.map((x) => x.user)).toEqual(["二", "三"]);
    expect(r[1].assistant).toBe("答三");
  });
  it("N 大于实际轮数 → 取全部；无 user 消息 → 空数组", () => {
    expect(listExcerptRounds([user("一"), assistant("答一")], 10).length).toBe(1);
    expect(listExcerptRounds([assistant("只有助手")], 3)).toEqual([]);
  });
  it("用户消息里 /skill 展开成的 <skill> 整篇技能文档折叠回 /skill:名字（对话内容是命令，不是 SKILL.md）", () => {
    const skillMsg = { role: "user", content: [{ type: "text", text: '<skill name="subagent-driven-development" location="C:/x/SKILL.md">\n# 全文…\n</skill>' }], timestamp: 1 };
    const r = listExcerptRounds([skillMsg, assistant("开工")], 1);
    expect(r[0].user).toBe("/skill:subagent-driven-development");
  });
  it("assistant 的工具调用不进入摘录（与前端复制按钮同口径：只有 text），toolResult 与 custom 消息也不进入", () => {
    const r = listExcerptRounds([user("一"), assistantWithTools(), toolResult, { role: "custom", customType: "wa-pi-delegation", content: "结果", timestamp: 5 }], 1);
    expect(r[0].assistant).toBe("完成");
  });
  it("同一轮多条 assistant 消息的 text 段按空行拼接（与复制按钮 fullText 同口径），纯工具调用消息不产生分隔", () => {
    const toolOnly = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], timestamp: 3 };
    const r = listExcerptRounds([user("一"), assistant("先看现场"), toolOnly, toolResult, assistant("完成")], 1);
    expect(r[0].assistant).toBe("先看现场\n\n完成");
  });
  it("真实长回合（助手正文 4640 字）整轮附带，不截断", () => {
    const r = listExcerptRounds([user("继续"), assistant("字".repeat(4640))], 1);
    expect(r[0].assistant.length).toBe(4640);
    expect(r[0].assistant.endsWith("…")).toBe(false);
  });
  it("超过 caps.message：用户文本保留头部，助手文本保留尾部（最终回复不能被截掉）", () => {
    const r = listExcerptRounds([user("头" + "长".repeat(EXCERPT_CAPS.message + 50)), assistant("过程".repeat(EXCERPT_CAPS.message) + "最终回复")], 1);
    expect(r[0].user.startsWith("头长长")).toBe(true);
    expect(r[0].user.endsWith("…")).toBe(true);
    expect(r[0].user.length).toBe(EXCERPT_CAPS.message + 1);
    expect(r[0].assistant.startsWith("…")).toBe(true);
    expect(r[0].assistant.endsWith("最终回复")).toBe(true);
    expect(r[0].assistant.length).toBe(EXCERPT_CAPS.message + 1);
  });
});

describe("buildContextExcerpt", () => {
  const msgs = [user("一"), assistant("答一"), user("二"), assistant("答二")];
  it("rounds=0 → 空串", () => { expect(buildContextExcerpt(msgs, 0)).toBe(""); });
  it("包裹标签 + 【用户】/【助手】行", () => {
    const t = buildContextExcerpt(msgs, 1);
    expect(t).toBe("<父会话摘录 轮数=1>\n【用户】二\n【助手】答二\n</父会话摘录>");
  });
  it("选了几轮就带几轮：长回合不再被总量上限悄悄丢掉（2026-12-05 用户反馈：加了轮数 token 计数不变）", () => {
    // 四轮都很大（单侧超上限会截断，但轮数不能丢）；旧实现按原始长度总量裁轮 → 只剩 1 轮
    const big = [
      user("继续"), assistant("a".repeat(7525)),
      user("再改"), assistant("b".repeat(9430)),
      user("三"), assistant("c".repeat(3000)),
      user("四"), assistant("d".repeat(2000)),
    ];
    const one = buildContextExcerpt(big, 1);
    const four = buildContextExcerpt(big, 4);
    expect(one).toContain("轮数=1");
    expect(four).toContain("轮数=4");
    expect(four).toContain("【用户】继续");
    expect(four).toContain("【用户】四");
    expect(four.length).toBeGreaterThan(one.length * 2);
  });
});

describe("estimateExcerptTokens", () => { it("长度 ÷ 1.5 向上取整", () => { expect(estimateExcerptTokens("abcdef")).toBe(4); }); });

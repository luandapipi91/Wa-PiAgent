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
  it("assistant 工具调用压缩为一行，toolResult 与 custom 消息不进入摘录", () => {
    const r = listExcerptRounds([user("一"), assistantWithTools(), toolResult, { role: "custom", customType: "wa-pi-delegation", content: "结果", timestamp: 5 }], 1);
    expect(r[0].assistant).toBe("调用 bash ×1、read ×1\n完成");
  });
  it("单条超过 caps.message 截断并加 …", () => {
    const r = listExcerptRounds([user("长".repeat(EXCERPT_CAPS.message + 50))], 1);
    expect(r[0].user.length).toBe(EXCERPT_CAPS.message + 1);
    expect(r[0].user.endsWith("…")).toBe(true);
  });
});

describe("buildContextExcerpt", () => {
  const msgs = [user("一"), assistant("答一"), user("二"), assistant("答二")];
  it("rounds=0 → 空串", () => { expect(buildContextExcerpt(msgs, 0)).toBe(""); });
  it("包裹标签 + 【用户】/【助手】行", () => {
    const t = buildContextExcerpt(msgs, 1);
    expect(t).toBe("<父会话摘录 轮数=1>\n【用户】二\n【助手】答二\n</父会话摘录>");
  });
  it("总量超过 caps.total → 从最早一轮开始丢弃", () => {
    const big = [user("A".repeat(7000)), assistant("a"), user("B".repeat(7000)), assistant("b")];
    const t = buildContextExcerpt(big, 2, { message: 1500, total: 12000 });
    expect(t).not.toContain("【用户】AAAA");
    expect(t).toContain("【用户】BBBB");
  });
});

describe("estimateExcerptTokens", () => { it("长度 ÷ 1.5 向上取整", () => { expect(estimateExcerptTokens("abcdef")).toBe(4); }); });

import { describe, expect, it, test, beforeEach } from "bun:test";
import {
  buildReplyFromDraft,
  classifyAsk,
  initDrafts,
  patchPickOption,
  patchPickOther,
  loadDismissedFromStorage,
  selectPendingAsks,
  useDismissedAskStore,
} from "../src/store/ask";
import type { AskParams, SessionMessage } from "@wa-pi/shared";
import type { AskDraft } from "../src/store/ask";

function assistantMsg(toolCalls: any[], timestamp = 1): SessionMessage {
  return { message: { role: "assistant", content: toolCalls, model: "m", stopReason: "tool_use", timestamp } as any, agentName: "dev" };
}
function toolResultMsg(toolCallId: string, timestamp = 2): SessionMessage {
  return { message: { role: "toolResult", toolCallId, toolName: "ask_user_question", content: [{ type: "text", text: "ok" }], isError: false, timestamp } as any, agentName: "dev" };
}

const askCall = { type: "toolCall", id: "tc1", name: "ask_user_question", arguments: { questions: [{ question: "Q?", header: "h", options: [{ label: "A", description: "x" }, { label: "B", description: "y" }] }] } };

test("selectPendingAsks: 找出无 result 的 ask 调用", () => {
  const msgs = [assistantMsg([askCall])];
  const pending = selectPendingAsks(msgs);
  expect(pending).toHaveLength(1);
  expect(pending[0].toolCallId).toBe("tc1");
  expect(pending[0].params.questions).toHaveLength(1);
});

test("selectPendingAsks: 有 result 的 ask 不算 pending", () => {
  const msgs = [assistantMsg([askCall]), toolResultMsg("tc1")];
  expect(selectPendingAsks(msgs)).toHaveLength(0);
});

test("selectPendingAsks: 多个 pending；忽略非 ask 的 toolCall", () => {
  const msgs = [assistantMsg([
    askCall,
    { type: "toolCall", id: "tc2", name: "read", arguments: {} },
    { type: "toolCall", id: "tc3", name: "ask_user_question", arguments: { questions: [{ question: "Q2?", header: "h", options: [{ label: "A", description: "x" }, { label: "B", description: "y" }] }] } },
  ])];
  const pending = selectPendingAsks(msgs);
  expect(pending.map(p => p.toolCallId).sort()).toEqual(["tc1", "tc3"]);
});

// ---- 作答草稿：展开卡片与折叠便签共用同一套规则 ----
describe("作答草稿：patchPickOption / patchPickOther", () => {
  const d = (over: Partial<AskDraft> = {}): AskDraft => ({
    mode: "option",
    selected: new Set(),
    custom: "",
    notes: "",
    ...over,
  });

  it("initDrafts：每个问题一份空白草稿", () => {
    const drafts = initDrafts({ questions: [{ question: "q1?", header: "a", options: [] }, { question: "q2?", header: "b", options: [] }] });
    expect(Object.keys(drafts)).toEqual(["0", "1"]);
    expect(drafts[1]).toEqual({ mode: "option", selected: new Set(), custom: "", notes: "" });
  });

  it("单选：替换；多选：叠加；「其他」文字不清空", () => {
    const one = patchPickOption(d({ custom: "Redis" }), "A", false);
    expect(one.mode).toBe("option");
    expect([...one.selected]).toEqual(["A"]);
    expect(one.custom).toBe("Redis");
    expect([...patchPickOption(one, "B", false).selected]).toEqual(["B"]);
    const multi = patchPickOption(patchPickOption(d(), "A", true), "B", true);
    expect([...multi.selected].sort()).toEqual(["A", "B"]);
    expect([...patchPickOption(multi, "A", true).selected]).toEqual(["B"]);
  });

  it("多选从「其他」切回：只加不减（点哪个亮哪个），原选中恢复", () => {
    const other = d({ mode: "other", selected: new Set(["A"]), custom: "Redis" });
    const back = patchPickOption(other, "A", true);
    expect(back.mode).toBe("option");
    expect([...back.selected]).toEqual(["A"]);
    expect([...patchPickOption(other, "C", true).selected].sort()).toEqual(["A", "C"]);
  });

  it("单选从「其他」切回：只留点中的那个，不得出现双选", () => {
    const other = d({ mode: "other", selected: new Set(["A"]), custom: "Redis" });
    expect([...patchPickOption(other, "B", false).selected]).toEqual(["B"]);
    expect([...patchPickOption(other, "A", false).selected]).toEqual(["A"]);
  });

  it("点「其他」：只切 mode，选中与备注保留", () => {
    const picked = d({ selected: new Set(["A"]), notes: "n" });
    const other = patchPickOther(picked);
    expect(other.mode).toBe("other");
    expect([...other.selected]).toEqual(["A"]);
    expect(other.notes).toBe("n");
  });
});

describe("buildReplyFromDraft", () => {
  const params2: AskParams = {
    questions: [
      {
        question: "优先级?",
        header: "h",
        options: [
          { label: "高", description: "x" },
          { label: "低", description: "y" },
        ],
      },
      {
        question: "多选?",
        header: "h",
        multiSelect: true,
        options: [
          { label: "A", description: "x" },
          { label: "B", description: "y" },
        ],
      },
    ],
  };
  const pick = (labels: string[], notes = ""): AskDraft => ({
    mode: "option",
    selected: new Set(labels),
    custom: "",
    notes,
  });

  it("全部问题都作答 → 生成完整 replies（备注随草稿带上）", () => {
    const reply = buildReplyFromDraft(params2, { 0: pick(["高"], "倾向成熟方案"), 1: pick(["A", "B"]) });
    expect(reply).toEqual({
      replies: [
        { questionIndex: 0, selected: ["高"], notes: "倾向成熟方案" },
        { questionIndex: 1, selected: ["A", "B"] },
      ],
    });
  });

  it("「其他」模式：用 customText、selected 置空；普通模式即使留有文字也不带 customText", () => {
    const reply = buildReplyFromDraft(params2, {
      0: { mode: "other", selected: new Set(["高"]), custom: "  中  ", notes: "" },
      1: { mode: "option", selected: new Set(["A"]), custom: "残留文字", notes: "" },
    });
    expect(reply?.replies[0]).toEqual({ questionIndex: 0, selected: [], customText: "中" });
    expect(reply?.replies[1]).toEqual({ questionIndex: 1, selected: ["A"] });
  });

  it("任一问题未作答 → 返回 null（不可提交）：缺草稿 / 无选中 / 「其他」文字为空", () => {
    expect(buildReplyFromDraft(params2, { 0: pick(["高"]) })).toBeNull();
    expect(buildReplyFromDraft(params2, { 0: pick(["高"]), 1: pick([]) })).toBeNull();
    expect(
      buildReplyFromDraft(params2, { 0: pick(["高"]), 1: { mode: "other", selected: new Set(), custom: "   ", notes: "" } }),
    ).toBeNull();
  });
});
describe("失效提问的关闭标记（按会话隔离）", () => {
	beforeEach(() => {
		localStorage.clear();
		useDismissedAskStore.setState({ bySession: {} });
	});

	it("dismiss 只影响本会话：s1 关闭 tc1，s2 的同一 id 不受影响", () => {
		useDismissedAskStore.getState().dismiss("s1", "tc1");
		expect(
			useDismissedAskStore.getState().isDismissed("s1", "tc1"),
		).toBe(true);
		expect(
			useDismissedAskStore.getState().isDismissed("s2", "tc1"),
		).toBe(false);
	});

	it("prune 只清本会话：切到 s2 后 prune 不得误删 s1 的关闭标记（切页复活的回归用例）", () => {
		useDismissedAskStore.getState().dismiss("s1", "tc1");
		// 切到 s2（s2 没有任何 pending ask）→ AskDock 用 s2 的列表 prune
		useDismissedAskStore.getState().prune("s2", []);
		expect(
			useDismissedAskStore.getState().isDismissed("s1", "tc1"),
		).toBe(true);
	});

	it("prune 清掉本会话里已终结的 id，只保留仍 pending 的", () => {
		useDismissedAskStore.getState().dismiss("s1", "tc1");
		useDismissedAskStore.getState().dismiss("s1", "tc2");
		useDismissedAskStore.getState().prune("s1", ["tc2"]);
		expect(
			useDismissedAskStore.getState().isDismissed("s1", "tc1"),
		).toBe(false);
		expect(
			useDismissedAskStore.getState().isDismissed("s1", "tc2"),
		).toBe(true);
	});

	it("关闭标记持久化：整页刷新后仍记得（失效卡片不会因 F5 复活）", () => {
		useDismissedAskStore.getState().dismiss("s1", "tc1");
		useDismissedAskStore.setState({ bySession: {} }); // 模拟刷新后内存清空
		loadDismissedFromStorage();
		expect(
			useDismissedAskStore.getState().isDismissed("s1", "tc1"),
		).toBe(true);
	});
});

describe("classifyAsk：双检状态 → 卡片该用什么形态", () => {
	it("pending → 可回答；answered/cancelled → 收起；查无此问 → 失效只读", () => {
		expect(classifyAsk("pending")).toBe("open");
		expect(classifyAsk("answered")).toBe("closed");
		expect(classifyAsk("cancelled")).toBe("closed");
		expect(classifyAsk(undefined)).toBe("stale");
	});
});

// ── 畸形 ask 参数防御（2026-12-28 整页崩溃：args={} 的 ask_user_question 导致 forEach undefined）──
describe("畸形参数防御：空参 ask_user_question 不崩界面", () => {
  it("selectPendingAsks：arguments={} / 缺 questions / 空数组 / 非数组 都不算 pending", () => {
    const msgs = [assistantMsg([
      { type: "toolCall", id: "bad-1", name: "ask_user_question", arguments: {} },
      { type: "toolCall", id: "bad-2", name: "ask_user_question" },
      { type: "toolCall", id: "bad-3", name: "ask_user_question", arguments: { questions: [] } },
      { type: "toolCall", id: "bad-4", name: "ask_user_question", arguments: { questions: "nope" } },
      askCall,
    ])];
    const pending = selectPendingAsks(msgs);
    expect(pending).toHaveLength(1);
    expect(pending[0].toolCallId).toBe("tc1");
  });

  it("selectPendingAsks：5200 个空参调用（真实事故形态）全部忽略，不返回任何 pending", () => {
    const msgs = [assistantMsg(
      Array.from({ length: 5200 }, (_, i) => ({ type: "toolCall", id: `bad-${i}`, name: "ask_user_question", arguments: {} })),
    )];
    expect(selectPendingAsks(msgs)).toHaveLength(0);
  });

  it("initDrafts：params 为 {} / null / undefined / questions 非数组 → 返回空草稿、不抛错", () => {
    expect(initDrafts({} as any)).toEqual({});
    expect(initDrafts(null)).toEqual({});
    expect(initDrafts(undefined)).toEqual({});
    expect(initDrafts({ questions: "x" } as any)).toEqual({});
  });

  it("buildReplyFromDraft：畸形参数返回 null（不可提交），空 questions 也不返回空回复", () => {
    expect(buildReplyFromDraft({} as any, {})).toBeNull();
    expect(buildReplyFromDraft(null, {})).toBeNull();
    expect(buildReplyFromDraft({ questions: [] }, {})).toBeNull();
  });
});

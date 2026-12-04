import { describe, expect, it } from "bun:test";
import {
	validateDelegationRequest,
	buildHostDelegationUserText,
	buildHostDelegationResultText,
	HOST_DELEGATION_MAX,
} from "../src/delegations";
import type { DelegationSpec } from "../src/delegations";

const spec = (o: Partial<DelegationSpec> = {}) => ({ agent: "Explore", task: "找出引用 X 的文件", model: null, thinking: null, attachRounds: 0, attachments: [], ...o });

describe("validateDelegationRequest", () => {
	it("无 delegations → ok 且字段 undefined", () => { const r = validateDelegationRequest({}); expect(r).toEqual({ ok: true, delegationId: undefined, delegations: undefined }); });
	it("合法请求 → ok", () => { const r = validateDelegationRequest({ delegationId: "host_1", delegations: [spec(), spec({ agent: "Plan" })] }); expect(r.ok).toBe(true); if (r.ok) expect(r.delegations?.length).toBe(2); });
	it("有 delegations 但缺 delegationId → 不 ok", () => { expect(validateDelegationRequest({ delegations: [spec()] }).ok).toBe(false); });
	it("缺省字段宽松归一化：仅 agent/task → model/thinking/attachRounds/attachments 归一为 null/null/0/[]", () => { const r = validateDelegationRequest({ delegationId: "h", delegations: [{ agent: "A", task: "t" }] }); expect(r.ok).toBe(true); if (r.ok) expect(r.delegations?.[0]).toEqual({ agent: "A", task: "t", model: null, thinking: null, attachRounds: 0, attachments: [] }); });
	it("delegations 为空数组 → 不 ok", () => { expect(validateDelegationRequest({ delegationId: "h", delegations: [] }).ok).toBe(false); });
	it("超过 HOST_DELEGATION_MAX → 不 ok", () => { expect(validateDelegationRequest({ delegationId: "h", delegations: Array.from({ length: HOST_DELEGATION_MAX + 1 }, () => spec()) })).toMatchObject({ ok: false }); });
	it.each([["空 agent", spec({ agent: "" })], ["空 task", spec({ task: "  " })], ["attachRounds 为 11", spec({ attachRounds: 11 })], ["attachRounds 为 -1", spec({ attachRounds: -1 })], ["thinking 非法值", spec({ thinking: "ultra" as any })], ["attachments 非数组", spec({ attachments: "x" as any })]])("%s → 不 ok", (_n, s) => { expect(validateDelegationRequest({ delegationId: "h", delegations: [s] }).ok).toBe(false); });
});

describe("buildHostDelegationUserText", () => {
	it("首行「已委派：A、B」，之后每任务一行、超过 80 字截断加 …", () => {
		const t = buildHostDelegationUserText([spec(), spec({ agent: "Plan", task: "长".repeat(100) })]);
		expect(t.split("\n")[0]).toBe("已委派：Explore、Plan");
		expect(t.split("\n")[1]).toBe("1. Explore：找出引用 X 的文件");
		expect(t.split("\n")[2].length).toBeLessThanOrEqual("2. Plan：".length + 80 + 1);
		expect(t.split("\n")[2].endsWith("…")).toBe(true);
	});
});

describe("buildHostDelegationResultText", () => {
	it("首行为固定标题，含任务序号与智能体，正文为对应 block", () => {
		const t = buildHostDelegationResultText([spec({ agent: "Explore" }), spec({ agent: "Plan", task: "做计划" })], ["<subagent>A</subagent>", "<subagent>B</subagent>"]);
		expect(t.startsWith("【委派结果】以下是刚完成的 2 个委派任务的结果，请直接基于结果继续，不要重复委派。\n")).toBe(true);
		expect(t).toContain("任务 1（Explore）：找出引用 X 的文件\n<subagent>A</subagent>");
		expect(t).toContain("任务 2（Plan）：做计划\n<subagent>B</subagent>");
	});
});

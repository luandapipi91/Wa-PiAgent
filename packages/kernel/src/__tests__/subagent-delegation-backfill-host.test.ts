// 委派回填兼容新记录形态：宿主委派结果以 custom_message(wa-pi-delegation) 落盘，
// details.subagents 与旧 delegate 工具结果（role:"toolResult"）同结构。两条来源
// 共用同一入库逻辑：按 agentId 聚合、toolCallId + taskIndex 去重。
// 其他 customType 的 custom_message 不参与回填（收窄钉住，避免无关条目污染归属）。
import { describe, expect, test } from "bun:test";
import { parseDelegationsFromSessionLog } from "../../src/subagent-delegation-backfill";

/** 宿主委派结果 custom_message 条目（与 agent-manager.ts 写入侧落盘形态一致） */
function delegationCustomMessage(
	id: string,
	parentId: string | null,
	toolCallId: string,
	subagents: unknown[],
): string {
	return JSON.stringify({
		type: "custom_message",
		id,
		parentId,
		timestamp: new Date(1700000000000).toISOString(),
		customType: "wa-pi-delegation",
		content: "【委派结果】Explore 完成",
		display: true,
		details: {
			toolCallId,
			delegations: [],
			subagents,
			interrupted: false,
		},
	});
}

describe("parseDelegationsFromSessionLog：custom_message 分支", () => {
	test("从 custom_message 回填 delegations，与 toolResult 路径去重后一致", () => {
		const raw =
			[
				// 旧形态：delegate 工具结果（host_1 / a1 / taskIndex 0）
				JSON.stringify({
					type: "message",
					message: {
						role: "toolResult",
						toolCallId: "host_1",
						toolName: "delegate",
						details: { subagents: [{ agentId: "a1", taskIndex: 0 }] },
					},
				}),
				// 新形态：同一次委派以 custom_message 落盘（host_1 / a1 / taskIndex 0）
				// → 与上一条同 toolCallId + taskIndex，应去重为一条
				delegationCustomMessage("cm1", null, "host_1", [
					{ agentId: "a1", taskIndex: 0 },
				]),
				// 新一轮委派只走新形态（host_2）→ 不同 toolCallId，不去重，追加
				delegationCustomMessage("cm2", "cm1", "host_2", [
					{ agentId: "a1", taskIndex: 0 },
				]),
			].join("\n") + "\n";

		const m = parseDelegationsFromSessionLog(raw);
		// key 为 agentId、值为 {toolCallId, taskIndex} 数组（与 toolResult 路径同一段入库代码产出）
		expect(m.get("a1")).toEqual([
			{ toolCallId: "host_1", taskIndex: 0 },
			{ toolCallId: "host_2", taskIndex: 0 },
		]);
	});

	test("其他 customType 的 custom_message 不参与回填（即使 details 结构相同）", () => {
		const raw =
			JSON.stringify({
				type: "custom_message",
				id: "cm1",
				parentId: null,
				timestamp: new Date(1700000000000).toISOString(),
				customType: "agent_switch",
				content: "切换智能体",
				display: true,
				details: {
					toolCallId: "host_1",
					subagents: [{ agentId: "a1", taskIndex: 0 }],
				},
			}) + "\n";

		const m = parseDelegationsFromSessionLog(raw);
		expect(m.get("a1")).toBeUndefined();
	});
});

// 宿主委派结果进历史：readSessionHistory 只放行 customType === "wa-pi-delegation"
// 的 custom_message 条目；其他 custom_message（agent_switch / intercom_message 等，
// 即使 display:true）与顶层 type:"custom" 条目一律过滤——这些类型此前不进历史，
// 收窄后也不得进（否则前端可见面被改变）。
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionHistory } from "../../src/session-history";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "sh-host-delegation-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

/** 事件树节点行（带 id/parentId 链，与 pi 会话 jsonl 落盘形态一致） */
function line(e: Record<string, unknown>): string {
	return JSON.stringify(e);
}

test("返回顺序 user → custom(wa-pi-delegation) → assistant；其他 custom_message 与 custom 条目被过滤", async () => {
	const baseTs = 1700000000000;
	const file = join(dir, "session.jsonl");
	await writeFile(
		file,
		[
			// session 文件头（不进事件树）
			line({ type: "session", version: 3, id: "s-1" }),
			// 1. user 消息
			line({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: new Date(baseTs).toISOString(),
				message: {
					role: "user",
					content: [{ type: "text", text: "帮我跑两个任务" }],
					timestamp: baseTs,
				},
			}),
			// 2. 委派结果 custom_message（wa-pi-delegation，display:true）→ 应进历史
			line({
				type: "custom_message",
				id: "m2",
				parentId: "m1",
				timestamp: new Date(baseTs + 1000).toISOString(),
				customType: "wa-pi-delegation",
				content: "【委派结果】Explore 完成 PINEAPPLE-42",
				display: true,
				details: {
					toolCallId: "host_1",
					delegations: [],
					subagents: [{ agentId: "a1", taskIndex: 0 }],
					interrupted: false,
				},
			}),
			// 3. 其他类型的 custom_message（display:true）→ 必须被过滤（周例钉住）
			line({
				type: "custom_message",
				id: "m3",
				parentId: "m2",
				timestamp: new Date(baseTs + 2000).toISOString(),
				customType: "agent_switch",
				content: "切换智能体",
				display: true,
				details: { from: "x", to: "y" },
			}),
			// 4. 顶层 type:"custom" 条目（前端构造形态）→ 必须被过滤
			line({
				type: "custom",
				id: "m4",
				parentId: "m3",
				timestamp: new Date(baseTs + 3000).toISOString(),
				customType: "intercom_message",
				content: "插话",
				display: true,
			}),
			// 5. assistant 消息
			line({
				type: "message",
				id: "m5",
				parentId: "m4",
				timestamp: new Date(baseTs + 4000).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "完成" }],
					timestamp: baseTs + 4000,
					stopReason: "end_turn",
				},
			}),
		].join("\n") + "\n",
	);

	const h = await readSessionHistory(file);
	expect(h.map((m) => (m as any).role)).toEqual(["user", "custom", "assistant"]);
	// 中间那条 custom 即委派结果消息：customType / details.toolCallId / timestamp 逐项断言
	const c = h[1] as any;
	expect(c.customType).toBe("wa-pi-delegation");
	expect(c.display).toBe(true);
	expect(c.details.toolCallId).toBe("host_1");
	expect(typeof c.timestamp).toBe("number");
	expect(c.timestamp).toBe(baseTs + 1000);
	// 周例钉住：其他类型的 custom_message（display:true）与 custom 条目都不进历史
	expect(h.some((m: any) => m.customType === "agent_switch")).toBe(false);
	expect(h.some((m: any) => m.customType === "intercom_message")).toBe(false);
});

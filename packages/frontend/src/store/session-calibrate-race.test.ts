import { test, expect } from "bun:test";

const { useSessionStore } = await import("./session");

/** 包一层 sdk:event 信封（前端 SSE 消费的入口形态） */
const sdk = (event: unknown) =>
	({
		type: "sdk:event",
		projectId: "p1",
		sessionId: "s1",
		agentName: "default",
		event,
	}) as any;

/** 重置 store：每个用例独立状态，避免串扰 */
function resetStore() {
	useSessionStore.setState({
		statusBySession: {},
		thinkingSinceBySession: {},
		finalizedAtBySession: {},
	});
}

test("calibrateStatus：requestedAt 晚于终态时刻 → 应用 isActive=true 置 thinking", () => {
	resetStore();
	const t0 = 1_000_000;
	// 先有一轮已结束（终态 2000），此后（3000）发起的校准快照 isActive=true（新一轮在跑）
	useSessionStore.setState({ finalizedAtBySession: { s1: t0 + 2000 } });
	useSessionStore.getState().calibrateStatus("s1", t0 + 3000, true, t0 + 2500);
	const s = useSessionStore.getState();
	expect(s.statusBySession["s1"]).toBe("thinking");
	expect(s.thinkingSinceBySession["s1"]).toBe(t0 + 2500);
});

test("calibrateStatus：requestedAt 早于终态时刻 → 丢弃，不把已结束会话重新置 thinking（卡死 bug 回归）", () => {
	resetStore();
	const t0 = 1_000_000;
	// 真实时序：11:49 agent_start（thinkingSince=t0）→ 12:13 agent_end（终态）→ 前端已 idle；
	// 之后一条早于终态发出的旧快照（isActive=true、thinkingSince=旧值）迟到。
	// 守卫契约：过期响应整体丢弃——状态与 thinkingSince 保持 agent_end 后的真实值，不被覆盖。
	useSessionStore.setState({
		statusBySession: { s1: "idle" as const },
		thinkingSinceBySession: { s1: null },
		finalizedAtBySession: { s1: t0 + 1_466_000 },
	});
	useSessionStore.getState().calibrateStatus("s1", t0 + 1_460_000, true, t0);
	const s = useSessionStore.getState();
	// 不得被旧快照重新置 thinking / 回写旧计时（否则永久卡「思考中」）
	expect(s.statusBySession["s1"]).toBe("idle");
	expect(s.thinkingSinceBySession["s1"]).toBeNull();
});

test("calibrateStatus：requestedAt 早于终态且 isActive=false → 同样丢弃（守卫统一）", () => {
	resetStore();
	const t0 = 1_000_000;
	// 快照旧值带着不同 thinkingSince（哨兵 t0+500）：若被应用会覆盖真实值，以此区分「丢弃」与「碰巧相同」
	useSessionStore.setState({
		statusBySession: { s1: "thinking" as const },
		thinkingSinceBySession: { s1: t0 },
		finalizedAtBySession: { s1: t0 + 1000 },
	});
	useSessionStore.getState().calibrateStatus("s1", t0 + 500, false, t0 + 500);
	const s = useSessionStore.getState();
	// 过期 isActive=false 同样丢弃：真实状态不被触碰（保持 thinking + 原计时）
	expect(s.statusBySession["s1"]).toBe("thinking");
	expect(s.thinkingSinceBySession["s1"]).toBe(t0);
});

test("calibrateStatus：会话从无终态记录 → 校准正常应用（首次打开运行中会话补设 thinking）", () => {
	resetStore();
	useSessionStore.getState().calibrateStatus("s1", 5_000, true, 4_000);
	const s = useSessionStore.getState();
	expect(s.statusBySession["s1"]).toBe("thinking");
	expect(s.thinkingSinceBySession["s1"]).toBe(4_000);
});

test("agent_end 终态记录 finalizedAt（防乱序守卫的时钟源）", () => {
	resetStore();
	const before = Date.now();
	useSessionStore
		.getState()
		.handleSDKEvent("s1", sdk({ type: "agent_end", willRetry: false }));
	const after = Date.now();
	const fin = useSessionStore.getState().finalizedAtBySession["s1"];
	expect(fin).toBeGreaterThanOrEqual(before);
	expect(fin).toBeLessThanOrEqual(after);
});

test("agent_end willRetry=true 是重试中间态，不记录终态时刻", () => {
	resetStore();
	useSessionStore
		.getState()
		.handleSDKEvent("s1", sdk({ type: "agent_end", willRetry: true }));
	expect(useSessionStore.getState().finalizedAtBySession["s1"]).toBeUndefined();
});

test("failTurn（agent 启动失败兜底复位）同样记录终态时刻", () => {
	resetStore();
	const before = Date.now();
	useSessionStore.getState().failTurn("s1");
	const fin = useSessionStore.getState().finalizedAtBySession["s1"];
	expect(fin).toBeGreaterThanOrEqual(before);
});

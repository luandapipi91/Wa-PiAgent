// pi-speed 扩展核心逻辑单测（2026-12-11 二次改口径后重写）。
//
// 口径：
// - 只统计正文（text）：思考/工具参数/工具执行一律暂停，不计 token 与时间。
// - TPS = 最近 1s 窗口正文估算 token ÷ 窗口跨度（下限 100ms，仅防除零）。
// - 纯估算（中文 1 字=1 token，其余 1/3.2），文案恒带 ~。
// - 7 档：红(<15) 橙(15-30) 黄(30-50) 蓝(50-80) 绿(80-120) 青(120-200) 深绿(≥200)。
import { test, expect } from "bun:test";
import {
	SPEED_TIERS,
	SpeedTracker,
	estimateTokens,
	formatStatus,
	pickTier,
} from "../src/pi-speed.extension";

function clock(start = 10_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

// ── 估算 ────────────────────────────────────────────────

test("estimateTokens：中文按字计，英文按 3.2 字符/token，空白不计", () => {
	expect(estimateTokens("你好世界")).toBe(4);
	expect(estimateTokens("hello")).toBeCloseTo(5 / 3.2, 5);
	expect(estimateTokens("hello 你好")).toBeCloseTo(5 / 3.2 + 2, 5);
	expect(estimateTokens("")).toBe(0);
	expect(estimateTokens("   \n\t ")).toBe(0);
});

test("estimateTokens：代码与标点按字符折算", () => {
	expect(estimateTokens("const x = 1;")).toBeCloseTo(9 / 3.2, 5);
});

// ── TTFT ───────────────────────────────────────────────

test("TTFT = 用户消息到首个任意 delta（含思考），整轮只记一次", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	c.advance(500);
	t.onAssistantStart();
	t.onDelta("thinking", "先想一下"); // 思考先到
	expect(t.snapshot()?.ttftMs).toBe(500);

	c.advance(3000);
	t.onDelta("text", "你好");
	expect(t.snapshot()?.ttftMs).toBe(500);
});

// ── 正文 TPS ───────────────────────────────────────────

test("流式中给正文估算 TPS 且恒 estimated", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	// 1 秒内产生 20 个中文字符
	for (let i = 0; i < 20; i++) {
		t.onDelta("text", "字");
		c.advance(50);
	}
	const s = t.snapshot()!;
	expect(s.estimated).toBe(true);
	expect(s.tps).toBeGreaterThan(15);
	expect(s.tps).toBeLessThan(25);
});

test("思考不计入速度：65s 思考 + 10 字正文 0.5s → 约 20 tok/s", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	t.onDelta("thinking", "长时间思考");
	c.advance(65_000); // 思考 65 秒（用户反馈的「结束变个位数」场景）
	for (let i = 0; i < 10; i++) {
		t.onDelta("text", "字");
		c.advance(50); // 正文 0.5s
	}
	t.onMessageEnd();
	const s = t.snapshot()!;
	// 10 字 ÷ 0.5s = 20，而不是 242 ÷ 65s ≈ 4
	expect(s.tps).toBeGreaterThan(15);
	expect(s.tps).toBeLessThan(25);
});

test("短命令不被时间下限压低：10 字 0.1s 约 100 tok/s", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	for (let i = 0; i < 10; i++) t.onDelta("text", "字");
	c.advance(100);
	t.onMessageEnd();
	const s = t.snapshot()!;
	expect(s.tps).toBeGreaterThan(80);
	expect(s.tps).toBeLessThan(120);
});

test("工具执行时间不计入正文速度", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	t.onDelta("text", "你好世界");
	c.advance(900);
	t.onToolEnd(); // 工具开始
	c.advance(10_000); // 工具执行 10s
	t.onDelta("text", "好的"); // 恢复
	c.advance(100);
	t.onMessageEnd();
	const s = t.snapshot()!;
	// 窗口只取最近 1s（含工具暂停前最后 1s 的 4 字 + 恢复后 2 字），不与 10s 工具时间平均
	expect(s.tps).toBeGreaterThan(0);
	expect(s.tps).toBeLessThan(30);
});

test("结束值定格：message_end 后不再随 now 变化", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	for (let i = 0; i < 20; i++) {
		t.onDelta("text", "字");
		c.advance(50);
	}
	t.onMessageEnd();
	const before = t.snapshot()!.tps;
	c.advance(10_000);
	expect(t.snapshot()!.tps).toBeCloseTo(before, 5);
});

test("中断后 snapshot 清空，避免残留上一轮速度", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	t.onDelta("text", "你好");
	c.advance(1000);
	expect(t.snapshot()).not.toBeNull();
	t.onInterrupt();
	expect(t.snapshot()).toBeNull();
});

// ── 显示 ───────────────────────────────────────────────

test("7 档颜色顺序：红 橙 黄 蓝 绿 青 深绿", () => {
	expect(SPEED_TIERS.map((x) => x.name)).toEqual([
		"红",
		"橙",
		"黄",
		"蓝",
		"绿",
		"青",
		"深绿",
	]);
	expect(pickTier(0).name).toBe("红");
	expect(pickTier(14.9).name).toBe("红");
	expect(pickTier(15).name).toBe("橙");
	expect(pickTier(29.9).name).toBe("橙");
	expect(pickTier(30).name).toBe("黄");
	expect(pickTier(50).name).toBe("蓝");
	expect(pickTier(80).name).toBe("绿");
	expect(pickTier(120).name).toBe("青");
	expect(pickTier(200).name).toBe("深绿");
	expect(pickTier(999).name).toBe("深绿");
});

test("每档都有独立颜色与 icon", () => {
	const colors = new Set(SPEED_TIERS.map((x) => x.color));
	const icons = new Set(SPEED_TIERS.map((x) => x.icon));
	expect(colors.size).toBe(7);
	expect(icons.size).toBe(7);
	for (const t of SPEED_TIERS) {
		expect(t.color).toMatch(/^#[0-9a-f]{6}$/i);
		expect(t.icon.length).toBeGreaterThan(0);
	}
});

test("显示封顶：超过 999 显示 >999，TTFT 用秒", () => {
	const base = { tps: 3764, estimated: true, ttftMs: 4446 };
	expect(formatStatus(base)).toContain(">999 tok/s");
	expect(formatStatus(base)).toContain("TTFT 4.4s");
	expect(formatStatus({ ...base, tps: 48, ttftMs: 920 })).toContain(
		"~48 tok/s",
	);
	expect(formatStatus({ ...base, tps: 48, ttftMs: 920 })).toContain(
		"TTFT 0.9s",
	);
	expect(formatStatus({ ...base, tps: 999 })).not.toContain(">999");
});

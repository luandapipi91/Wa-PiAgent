// pi-speed 扩展核心逻辑单测（2026-12-12 口径修正：思考必须计入）。
//
// 口径：
// - 思考 / 正文 / 工具参数全部计入（都是 output token）；只排除工具**执行**时间。
// - 流式值 = 最近 1s 窗口；结束值 = 段内平均（首个 delta → 最后 delta，扣除工具执行）。
// - 纯估算（中文 1 字=1 token，其余 1/3.2），文案恒带 ~；>999 封顶。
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
	t.onDelta("thinking", "先想一下");
	expect(t.snapshot()?.ttftMs).toBe(500);

	c.advance(3000);
	t.onDelta("text", "你好");
	expect(t.snapshot()?.ttftMs).toBe(500);
});

// ── 速度 ───────────────────────────────────────────────

test("流式中给估算 TPS 且恒 estimated", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	for (let i = 0; i < 20; i++) {
		t.onDelta("text", "字");
		c.advance(50);
	}
	const s = t.snapshot()!;
	expect(s.estimated).toBe(true);
	expect(s.tps).toBeGreaterThan(15);
	expect(s.tps).toBeLessThan(25);
});

test("思考 token 计入：65s 思考 200 字 + 10 字正文 → 按整段约 3 tok/s", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	// 思考 65 秒、产出 200 字（真实长思考轮次）
	for (let i = 0; i < 200; i++) {
		t.onDelta("thinking", "想");
		c.advance(325);
	}
	// 正文 10 字
	for (let i = 0; i < 10; i++) t.onDelta("text", "字");
	t.onMessageEnd();
	const s = t.snapshot()!;
	// 210 token ÷ ≈65s ≈ 3.2：如实反映「思考本身很慢」，不再除出个位数以下的假值
	// 也不再因为 usage 含未观测 token 而跳到几千
	expect(s.tps).toBeGreaterThan(2);
	expect(s.tps).toBeLessThan(5);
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

test("工具执行时间不计入速度（思考/正文时间保留）", () => {
	const c = clock();
	const t = new SpeedTracker({ now: c.now });
	t.onUserMessage();
	t.onAssistantStart();
	for (let i = 0; i < 10; i++) t.onDelta("thinking", "想");
	c.advance(1000);
	for (let i = 0; i < 4; i++) t.onDelta("text", "字");
	c.advance(900);
	t.onToolEnd(); // 工具开始
	c.advance(10_000); // 工具执行 10s
	t.onDelta("text", "好坏"); // 恢复
	c.advance(100);
	t.onMessageEnd();
	const s = t.snapshot()!;
	// 16 token ÷ (1s + 0.9s + 0.1s) = 8，而不是 16 ÷ 12s ≈ 1.3
	expect(s.tps).toBeGreaterThan(6);
	expect(s.tps).toBeLessThan(10);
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

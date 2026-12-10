// renderer-recovery.cjs 单元测试。
//
// 背景（2026-12-10 主窗口白屏事故）：渲染进程 native 崩溃（SIGSEGV / EXIT CODE 11）后
// 窗口内容整块消失，原实现只记一行日志、不恢复，用户只能退出重开。
// 新策略：窗口内首次崩溃自动重载；连续崩溃改为展示本崩溃提示页（防崩溃循环）；
// launch-failed / integrity-failure 这类重载注定失败的 reason 直接进提示页。
import { test, expect } from "bun:test";
import {
	decideRendererRecovery,
	RELOADABLE_REASONS,
} from "../src/util/renderer-recovery.cjs";

const WINDOW_MS = 60_000;

test("首次 crashed：自动重载，并把本次时刻记入窗口", () => {
	const now = 1_000_000;
	const r = decideRendererRecovery({
		reason: "crashed",
		crashTimes: [],
		now,
		windowMs: WINDOW_MS,
		maxAutoReloads: 1,
	});
	expect(r.action).toBe("reload");
	expect(r.count).toBe(1);
	expect(r.crashTimes).toEqual([now]);
});

test("窗口内第二次 crashed：不再重载，改展示崩溃提示页", () => {
	const first = 1_000_000;
	const r = decideRendererRecovery({
		reason: "crashed",
		crashTimes: [first],
		now: first + 5_000,
		windowMs: WINDOW_MS,
		maxAutoReloads: 1,
	});
	expect(r.action).toBe("crash-page");
	expect(r.count).toBe(2);
});

test("超出时间窗的旧崩溃不计入：隔 61s 再崩仍可自动重载", () => {
	const first = 1_000_000;
	const r = decideRendererRecovery({
		reason: "crashed",
		crashTimes: [first],
		now: first + WINDOW_MS + 1,
		windowMs: WINDOW_MS,
		maxAutoReloads: 1,
	});
	expect(r.action).toBe("reload");
	expect(r.count).toBe(1);
	expect(r.crashTimes).toEqual([first + WINDOW_MS + 1]);
});

test("oom / killed 属可重载（内存压力释放后通常能恢复）", () => {
	for (const reason of ["oom", "killed"]) {
		const r = decideRendererRecovery({
			reason,
			crashTimes: [],
			now: 1_000,
			windowMs: WINDOW_MS,
			maxAutoReloads: 1,
		});
		expect(r.action).toBe("reload");
	}
	expect(RELOADABLE_REASONS.has("oom")).toBe(true);
	expect(RELOADABLE_REASONS.has("killed")).toBe(true);
});

test("launch-failed / integrity-failure 直接进提示页（重载注定失败）", () => {
	for (const reason of ["launch-failed", "integrity-failure"]) {
		const r = decideRendererRecovery({
			reason,
			crashTimes: [],
			now: 1_000,
			windowMs: WINDOW_MS,
			maxAutoReloads: 1,
		});
		expect(r.action).toBe("crash-page");
	}
});

test("reason 缺失/未知：保守走提示页，不盲目重载", () => {
	for (const reason of ["", undefined, "weird-reason"]) {
		const r = decideRendererRecovery({
			reason,
			crashTimes: [],
			now: 1_000,
			windowMs: WINDOW_MS,
			maxAutoReloads: 1,
		});
		expect(r.action).toBe("crash-page");
	}
});

test("maxAutoReloads 可配：设 2 时窗口内前两次都重载", () => {
	const base = 1_000_000;
	const first = decideRendererRecovery({
		reason: "crashed",
		crashTimes: [],
		now: base,
		windowMs: WINDOW_MS,
		maxAutoReloads: 2,
	});
	expect(first.action).toBe("reload");
	const second = decideRendererRecovery({
		reason: "crashed",
		crashTimes: first.crashTimes,
		now: base + 1_000,
		windowMs: WINDOW_MS,
		maxAutoReloads: 2,
	});
	expect(second.action).toBe("reload");
	const third = decideRendererRecovery({
		reason: "crashed",
		crashTimes: second.crashTimes,
		now: base + 2_000,
		windowMs: WINDOW_MS,
		maxAutoReloads: 2,
	});
	expect(third.action).toBe("crash-page");
});

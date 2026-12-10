// renderer-log.cjs 限流闸门单元测试。
//
// 背景：主进程通过 webContents 的 console-message 转发渲染进程的 error/warning。
// 异常循环可能每秒刷出大量日志，desktop.log 是 10MB FIFO，必须限流且不静默丢。
import { test, expect } from "bun:test";
import { createRateGate } from "../src/util/renderer-log.cjs";

test("未达上限：全部放行，不报丢弃", () => {
	const gate = createRateGate({ maxPerSec: 3 });
	const t = 1_000_000;
	for (let i = 0; i < 3; i++) {
		const r = gate.take(t + i);
		expect(r.allowed).toBe(true);
		expect(r.flushedDropped).toBe(0);
	}
});

test("超过上限：丢弃并计数，下一秒首条带出丢弃数", () => {
	const gate = createRateGate({ maxPerSec: 2 });
	const t = 1_000_000;
	expect(gate.take(t).allowed).toBe(true);
	expect(gate.take(t + 10).allowed).toBe(true);
	// 第 3、4 条被丢弃
	expect(gate.take(t + 20).allowed).toBe(false);
	expect(gate.take(t + 30).allowed).toBe(false);
	// 窗口切换后的第一条：放行，并告知上一秒丢了 2 条
	const next = gate.take(t + 1_001);
	expect(next.allowed).toBe(true);
	expect(next.flushedDropped).toBe(2);
	// 丢弃数被消费后清零
	expect(gate.take(t + 1_010).flushedDropped).toBe(0);
});

test("整秒空窗后再来：不报丢弃（上一窗口一条没丢）", () => {
	const gate = createRateGate({ maxPerSec: 5 });
	const t = 1_000_000;
	expect(gate.take(t).allowed).toBe(true);
	const r = gate.take(t + 5_000);
	expect(r.allowed).toBe(true);
	expect(r.flushedDropped).toBe(0);
});

test("默认上限 30 条/秒", () => {
	const gate = createRateGate();
	const t = 1_000_000;
	let allowed = 0;
	for (let i = 0; i < 40; i++) {
		if (gate.take(t + i).allowed) allowed += 1;
	}
	expect(allowed).toBe(30);
});

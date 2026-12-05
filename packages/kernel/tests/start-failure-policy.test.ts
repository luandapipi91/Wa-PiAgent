// isBenignStartFailure：ws-server 在 prompt / ensureStarted 失败时，判断是否该静默
// 「agent 启动失败」误报。两类是内核自己收尾导致在途 RPC 失败，并非启动失败。
import { test, expect } from "bun:test";
import { isBenignStartFailure } from "../src/start-failure-policy";

test("用户显式强行停止后的任何在途失败 → 静默（合成「已强行停止」终态已告知用户）", () => {
	const err = new Error("pi rpc 进程已退出 (code=137, signal=SIGKILL)");
	expect(isBenignStartFailure(err, true)).toBe(true);
});

test("SESSION_DISPOSED（创建期被删除/强停以「会话已清理」退出）→ 静默，即使未标记用户强停", () => {
	const err = Object.assign(new Error("会话已清理: s-1"), {
		code: "SESSION_DISPOSED",
	});
	expect(isBenignStartFailure(err, false)).toBe(true);
});

test("其他真实启动失败（无 API key / 模型校验不过 / 非 dispose 的崩溃）→ 照常广播", () => {
	expect(isBenignStartFailure(new Error("No API key"), false)).toBe(false);
	expect(
		isBenignStartFailure(
			Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
			false,
		),
	).toBe(false);
	expect(isBenignStartFailure(undefined, false)).toBe(false);
	expect(isBenignStartFailure(null, false)).toBe(false);
});

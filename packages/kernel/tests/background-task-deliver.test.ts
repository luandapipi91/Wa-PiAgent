// background-task-deliver.test.ts —— 后台任务回写投递器行为测试（全 fake，无真实进程）。
//
// 覆盖：投递三分支（存活 steer / 进程回收 ensureStarted+steer / 软删或不存在 skip）、
// 异常兜底 failed、onWriteBack 状态迁移记录序列（pending → sent/skipped/failed）、
// deliverIfResult 过滤（cancelled/interrupted 不进 deliverer 主体）、背靠背投递顺序。
import { describe, test, expect } from "bun:test";
import {
	createBackgroundTaskDeliverer,
	deliverIfResult,
	formatWriteBackText,
} from "../src/background-task-deliver";
import type { BackgroundTaskRecord } from "@wa-pi/shared";

// ---- fakes ----

/** fake agentManager：记录调用序列（ensureStarted 带参数便于断言顺序）；特殊行为在创建后包装覆盖 */
function fakeAgentManager(over: { isSessionAlive?: (id: string) => boolean } = {}) {
	const calls: string[] = [];
	const am = {
		calls,
		isSessionAlive: over.isSessionAlive ?? (() => true),
		ensureStarted: async (projectId: string, agent: string, sessionId: string) => {
			calls.push(`ensureStarted:${projectId}:${agent}:${sessionId}`);
			return {};
		},
		steerMessage: async (sessionId: string, text: string) => {
			calls.push("steerMessage");
			capturedTexts.push(text);
		},
	};
	return am;
}

/** steerMessage 收到的文本（供文本断言） */
const capturedTexts: string[] = [];

/** onWriteBack 记录器：断言 writeBack 状态迁移序列 */
function writeBackRecorder() {
	const seq: string[] = [];
	return {
		seq,
		onWriteBack: async (
			_taskId: string,
			wb: NonNullable<BackgroundTaskRecord["writeBack"]>,
		) => {
			seq.push(wb.status);
		},
	};
}

/** 造一条满足 BackgroundTaskRecord 必填字段的终态记录 */
function rec(over: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord {
	return {
		id: "bg-1",
		sessionId: "s1",
		projectId: "p1",
		kind: "shell",
		command: "npm test",
		cwd: "/tmp",
		status: "success",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:01:30.000Z", // 恰 90s → 1分30秒
		exitCode: 0,
		outputFilePath: "/data/bg/s1/bg-1.log",
		outputTail: ["all passed", "done"],
		...over,
	};
}

/** 默认会话列表：s1 存在且未软删，primaryAgent=dev */
const liveSessions = async () => [
	{ id: "s1", projectId: "p1", primaryAgent: "dev" },
];

/** 2026-01-01T00:00:00.000Z 的 epoch ms（SessionEntity.deletedAt 同款数值） */
const DELETED_AT_MS = Date.parse("2026-01-01T00:00:00.000Z");

// ---- formatWriteBackText ----

describe("formatWriteBackText", () => {
	test("以 [ 开头，含 id/命令/尾部/完整输出路径，成功态含退出码与耗时", () => {
		const text = formatWriteBackText(rec());
		expect(text.startsWith("[")).toBe(true);
		expect(text).toContain("[后台任务结束] bg-1");
		expect(text).toContain("命令：npm test");
		expect(text).toContain("结果：成功（退出码 0）");
		expect(text).toContain("耗时：1分30秒");
		expect(text).toContain("输出末尾（最后 20 行）：");
		expect(text).toContain("all passed\ndone");
		expect(text).toContain("完整输出：/data/bg/s1/bg-1.log");
	});

	test("failed 带退出码 → 失败（退出码 N）", () => {
		const text = formatWriteBackText(rec({ status: "failed", exitCode: 2 }));
		expect(text).toContain("结果：失败（退出码 2）");
	});

	test("failed 无退出码（启动失败）→ 启动失败（<error>）", () => {
		const text = formatWriteBackText(rec({ status: "failed", exitCode: undefined, error: "boom" }));
		expect(text).toContain("结果：启动失败（boom）");
	});

	test("timeout → 超时（超过 N 秒，已终止）", () => {
		const text = formatWriteBackText(rec({ status: "timeout", timedOut: true, timeoutSec: 60, exitCode: undefined }));
		expect(text).toContain("结果：超时（超过 60 秒，已终止）");
	});

	test("无尾部 → 省略「输出末尾」行，仍保留完整输出路径", () => {
		const text = formatWriteBackText(rec({ outputTail: undefined }));
		expect(text).not.toContain("输出末尾");
		expect(text).toContain("完整输出：/data/bg/s1/bg-1.log");
	});
});

// ---- deliverer ----

describe("createBackgroundTaskDeliverer", () => {
	test("存活且运行中 → 只调 steerMessage，文本以 [ 开头且含 id/命令/尾部/路径", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({ isSessionAlive: () => true });
		const r = writeBackRecorder();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			onWriteBack: r.onWriteBack,
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual(["steerMessage"]);
		expect(out.writeBack?.status).toBe("sent");
		// writeBack 状态迁移序列：pending → sent（重启后 reconcile 才能识别盘上 pending）
		expect(r.seq).toEqual(["pending", "sent"]);
		const text = capturedTexts[0];
		expect(text.startsWith("[")).toBe(true);
		expect(text).toContain("bg-1");
		expect(text).toContain("npm test");
		expect(text).toContain("all passed");
		expect(text).toContain("/data/bg/s1/bg-1.log");
	});

	test("存活且空闲 → 只调 steerMessage（由其开新一轮）", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({ isSessionAlive: () => true });
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual(["steerMessage"]);
		expect(out.writeBack?.status).toBe("sent");
	});

	test("进程已回收 → 先 ensureStarted(projectId, primaryAgent, id) 再 steerMessage", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({ isSessionAlive: () => false });
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual(["ensureStarted:p1:dev:s1", "steerMessage"]);
		expect(out.writeBack?.status).toBe("sent");
	});

	test("会话已软删 → skipped(session_deleted)，不调用任何投递", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager();
		const r = writeBackRecorder();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: async () => [
				{ id: "s1", projectId: "p1", primaryAgent: "dev", deletedAt: DELETED_AT_MS },
			],
			onWriteBack: r.onWriteBack,
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual([]);
		expect(out.writeBack?.status).toBe("skipped");
		expect(out.writeBack?.reason).toBe("session_deleted");
		expect(r.seq).toEqual(["pending", "skipped"]);
	});

	test("会话不存在 → skipped(session_deleted)", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: async () => [],
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual([]);
		expect(out.writeBack?.status).toBe("skipped");
		expect(out.writeBack?.reason).toBe("session_deleted");
	});

	test("steerMessage 抛错 → failed(原因)，不重试", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager();
		// 包装默认 steer：记录调用后抛错（不重试断言依赖 calls 只有一条）
		am.steerMessage = async (sessionId: string, text: string) => {
			void sessionId;
			void text;
			am.calls.push("steerMessage");
			throw new Error("boom");
		};
		const r = writeBackRecorder();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			onWriteBack: r.onWriteBack,
		});
		const out = await deliver(rec());
		expect(out.writeBack?.status).toBe("failed");
		expect(out.writeBack?.reason).toBe("boom");
		expect(am.calls).toEqual(["steerMessage"]); // 只调一次，不重试
		expect(r.seq).toEqual(["pending", "failed"]);
	});

	test("deliver keeps order when two tasks settle back-to-back", async () => {
		capturedTexts.length = 0;
		// fake：第一次 steer 后会话转 busy（后续按进程已回收路径走）→ 仍按顺序投递
		let busy = false;
		const am = fakeAgentManager({ isSessionAlive: () => !busy });
		const origSteer = am.steerMessage;
		am.steerMessage = async (sessionId: string, text: string) => {
			await origSteer(sessionId, text);
			busy = true;
		};
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
		});
		const a = await deliver(rec({ id: "bg-a" }));
		const b = await deliver(rec({ id: "bg-b" }));
		expect(am.calls).toEqual([
			"steerMessage",
			"ensureStarted:p1:dev:s1",
			"steerMessage",
		]);
		expect(a.writeBack?.status).toBe("sent");
		expect(b.writeBack?.status).toBe("sent");
	});
});

// ---- deliverIfResult ----

describe("deliverIfResult", () => {
	test("cancelled 与 interrupted 不投递（不进入 deliverer 主体）", async () => {
		let called = 0;
		const spy = async (task: BackgroundTaskRecord) => {
			called++;
			return task;
		};
		const wrapped = deliverIfResult(spy);
		const cancelled = await wrapped(rec({ status: "cancelled" }));
		const interrupted = await wrapped(rec({ status: "interrupted" }));
		expect(called).toBe(0);
		// 原样返回（不包 writeBack）
		expect(cancelled.status).toBe("cancelled");
		expect(interrupted.status).toBe("interrupted");
		expect(cancelled.writeBack).toBeUndefined();
	});

	test("success/failed/timeout 才进入 deliverer", async () => {
		const seen: string[] = [];
		const wrapped = deliverIfResult(async (task) => {
			seen.push(task.status);
			return { ...task, writeBack: { status: "sent", at: new Date().toISOString() } };
		});
		await wrapped(rec({ status: "success" }));
		await wrapped(rec({ status: "failed" }));
		await wrapped(rec({ status: "timeout" }));
		expect(seen).toEqual(["success", "failed", "timeout"]);
	});
});

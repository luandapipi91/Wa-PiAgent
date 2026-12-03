// background-task-deliver.test.ts —— 后台任务回写投递器行为测试（全 fake，无真实进程）。
//
// 定制消息通道改造后（结果不再进 kernel 引导槽/排队列表）：
// - 会话 active（运行中/冷启动排队中）→ tasks.holdDelivery 暂存，不投递（不调 steerMessage）；
//   writeBack 置 pending（reason=等待轮次间隙），等桥接扩展在轮次间隙取走。
// - 会话空闲 → 先 holdDelivery 暂存，再 invokeBackgroundNotify 唤起扩展命令（命令从暂存取结果
//   起一轮，不 steer）；进程已回收先 ensureStarted 再唤起；命令未注册（false）→ 取回暂存后回退
//   steerMessage（旧行为兜底）。
// - 软删或不存在 → skipped(session_deleted)；任何异常 → failed(reason)，不重试。
// - flushHeldDeliveries（agent_settled 兵底）：无暂存直接返回；仍 active → 等钩子；
//   唤起成功 → 交给钩子；未注册 → takeDeliveries 后逐条 steerMessage。
// - deliverIfResult 过滤（cancelled/interrupted 不进 deliverer 主体）不变。
import { describe, test, expect } from "bun:test";
import {
	createBackgroundTaskDeliverer,
	deliverIfResult,
	flushHeldDeliveries,
	formatWriteBackText,
} from "../src/background-task-deliver";
import type { BackgroundTaskRecord } from "@wa-pi/shared";

// ---- fakes ----

/** fake agentManager：记录调用序列（ensureStarted 带参数便于断言顺序）；特殊行为在创建后包装覆盖 */
function fakeAgentManager(
	over: {
		isSessionAlive?: (id: string) => boolean;
		isSessionActive?: (id: string, promptQueued: boolean) => boolean;
		invokeBackgroundNotify?: (sessionId: string) => Promise<boolean>;
	} = {},
) {
	const calls: string[] = [];
	const am = {
		calls,
		isSessionAlive: over.isSessionAlive ?? (() => true),
		isSessionActive: over.isSessionActive ?? (() => false),
		ensureStarted: async (projectId: string, agent: string, sessionId: string) => {
			calls.push(`ensureStarted:${projectId}:${agent}:${sessionId}`);
			return {};
		},
		// 唤起命令：无论注入何种行为都先记录调用（供 calls 序列断言）
		invokeBackgroundNotify: async (sessionId: string) => {
			calls.push("invokeBackgroundNotify");
			return over.invokeBackgroundNotify
				? over.invokeBackgroundNotify(sessionId)
				: true;
		},
		steerMessage: async (sessionId: string, text: string) => {
			void sessionId;
			calls.push("steerMessage");
			capturedTexts.push(text);
		},
	};
	return am;
}

/** steerMessage 收到的文本（供文本断言） */
const capturedTexts: string[] = [];

/** fake BackgroundTaskManager 暂存面：记录调用与暂存内容 */
function fakeTasks() {
	const held: Array<{ sessionId: string; taskId: string; text: string }> = [];
	const calls: string[] = [];
	return {
		calls,
		held,
		holdDelivery: async (task: BackgroundTaskRecord, text: string) => {
			calls.push(`hold:${task.id}`);
			held.push({ sessionId: task.sessionId, taskId: task.id, text });
		},
		hasHeldDeliveries: (sessionId: string) =>
			held.some((h) => h.sessionId === sessionId),
		// 模拟原子消费：取出本会话全部文本并从暂存移除（FIFO）
		takeDeliveries: async (sessionId: string) => {
			const out: string[] = [];
			for (let i = held.length - 1; i >= 0; i--) {
				if (held[i].sessionId === sessionId) {
					out.unshift(held[i].text);
					held.splice(i, 1);
				}
			}
			return out;
		},
		heldTaskIds: (sessionId: string) =>
			held.filter((h) => h.sessionId === sessionId).map((h) => h.taskId),
	};
}

/** onWriteBack 记录器：断言 writeBack 状态迁移序列 */
function writeBackRecorder() {
	const seq: string[] = [];
	const reasons: Array<string | undefined> = [];
	return {
		seq,
		reasons,
		onWriteBack: async (
			_taskId: string,
			wb: NonNullable<BackgroundTaskRecord["writeBack"]>,
		) => {
			seq.push(wb.status);
			reasons.push(wb.reason);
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
	test("会话 active（运行中）→ tasks.holdDelivery 暂存，不投递不唤起；writeBack pending（等待轮次间隙）", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({ isSessionActive: () => true });
		const tasks = fakeTasks();
		const r = writeBackRecorder();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			tasks,
			onWriteBack: r.onWriteBack,
		});
		const out = await deliver(rec());
		// 不投递：不唤起命令、不 steer、不 ensureStarted
		expect(am.calls).toEqual([]);
		expect(tasks.calls).toEqual(["hold:bg-1"]);
		expect(tasks.held[0].text).toContain("[后台任务结束] bg-1");
		expect(tasks.held[0].text).toContain("all passed"); // 全文（formatWriteBackText）
		expect(out.writeBack?.status).toBe("pending");
		expect(out.writeBack?.reason).toBe("等待轮次间隙");
		// writeBack 迁移：deliverer 只报首次通用 pending；pending+reason（等待轮次间隙）
		// 由 tasks.holdDelivery 内部落盘（真实现里走 updateWriteBack），不经 onWriteBack
		expect(r.seq).toEqual(["pending"]);
		expect(r.reasons).toEqual([undefined]);
		expect(capturedTexts).toEqual([]);
	});

	test("会话空闲 → 先 holdDelivery 再 invokeBackgroundNotify（命令从暂存取结果），不 steer；成功 → writeBack sent", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager();
		const tasks = fakeTasks();
		// 模拟扩展命令的真实行为：唤起时去 kernel 取该会话暂存——取不到就什么都注入不了
		let takenAtInvoke: string[] = [];
		const deliver = createBackgroundTaskDeliverer({
			agentManager: {
				...am,
				invokeBackgroundNotify: async (sid: string) => {
					am.calls.push("invokeBackgroundNotify");
					takenAtInvoke = await tasks.takeDeliveries(sid);
					return true;
				},
			},
			loadSessions: liveSessions,
			tasks,
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual(["invokeBackgroundNotify"]);
		expect(tasks.calls).toEqual(["hold:bg-1"]); // 唤起前已暂存
		expect(takenAtInvoke).toHaveLength(1); // 命令取到了
		expect(takenAtInvoke[0]).toContain("bg-1");
		expect(capturedTexts).toEqual([]); // 不 steer
		expect(out.writeBack?.status).toBe("sent");
	});

	test("命令未注册（invokeBackgroundNotify false）→ 取回暂存后回退 steerMessage，writeBack sent", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({ invokeBackgroundNotify: async () => false });
		const tasks = fakeTasks();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			tasks,
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual(["invokeBackgroundNotify", "steerMessage"]);
		expect(tasks.calls).toEqual(["hold:bg-1"]); // 先暂存过
		expect(tasks.held).toHaveLength(0); // 回退时取回，避免之后被钩子重复注入
		expect(out.writeBack?.status).toBe("sent");
		const text = capturedTexts[0];
		expect(text.startsWith("[")).toBe(true);
		expect(text).toContain("bg-1");
		expect(text).toContain("npm test");
	});

	test("进程已回收 → 先 ensureStarted(p1, dev, s1) 再唤起命令；仍不 steer", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({ isSessionAlive: () => false });
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			tasks: fakeTasks(),
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual([
			"ensureStarted:p1:dev:s1",
			"invokeBackgroundNotify",
		]);
		expect(capturedTexts).toEqual([]);
		expect(out.writeBack?.status).toBe("sent");
	});

	test("进程已回收且命令未注册 → ensureStarted → 唤起 false → 回退 steer", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({
			isSessionAlive: () => false,
			invokeBackgroundNotify: async () => false,
		});
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			tasks: fakeTasks(),
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual([
			"ensureStarted:p1:dev:s1",
			"invokeBackgroundNotify",
			"steerMessage",
		]);
		expect(out.writeBack?.status).toBe("sent");
	});

	test("会话已软删 → skipped(session_deleted)，不调用任何投递", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager();
		const r = writeBackRecorder();
		const tasks = fakeTasks();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: async () => [
				{ id: "s1", projectId: "p1", primaryAgent: "dev", deletedAt: DELETED_AT_MS },
			],
			tasks,
			onWriteBack: r.onWriteBack,
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual([]);
		expect(tasks.calls).toEqual([]);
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
			tasks: fakeTasks(),
		});
		const out = await deliver(rec());
		expect(am.calls).toEqual([]);
		expect(out.writeBack?.status).toBe("skipped");
		expect(out.writeBack?.reason).toBe("session_deleted");
	});

	test("唤起命令抛错 → failed(原因)，不重试", async () => {
		capturedTexts.length = 0;
		let attempts = 0;
		const am = fakeAgentManager({
			invokeBackgroundNotify: async () => {
				attempts++;
				throw new Error("boom");
			},
		});
		const r = writeBackRecorder();
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			tasks: fakeTasks(),
			onWriteBack: r.onWriteBack,
		});
		const out = await deliver(rec());
		expect(out.writeBack?.status).toBe("failed");
		expect(out.writeBack?.reason).toBe("boom");
		expect(attempts).toBe(1); // 只调一次，不重试
		expect(r.seq).toEqual(["pending", "failed"]);
	});

	test("背靠背：空闲投递后第二轮 active → 第二条走 holdDelivery，顺序保持", async () => {
		capturedTexts.length = 0;
		// fake：第一次唤起后 run 启动（会话转 active），第二条任务 settle 时只能暂存
		let active = false;
		const am = fakeAgentManager({
			isSessionActive: () => active,
		});
		const origInvoke = am.invokeBackgroundNotify;
		am.invokeBackgroundNotify = async (sessionId: string) => {
			const r = await origInvoke(sessionId);
			active = true;
			return r;
		};
		const tasks = fakeTasks();
		// 真实命令会从暂存取走本会话结果：唤起后取一次
		const origInvoke2 = am.invokeBackgroundNotify;
		am.invokeBackgroundNotify = async (sid: string) => {
			const r = await origInvoke2(sid);
			await tasks.takeDeliveries(sid);
			return r;
		};
		const deliver = createBackgroundTaskDeliverer({
			agentManager: am,
			loadSessions: liveSessions,
			tasks,
		});
		const a = await deliver(rec({ id: "bg-a" }));
		const b = await deliver(rec({ id: "bg-b" }));
		expect(am.calls).toEqual(["invokeBackgroundNotify"]);
		// 两条都先暂存；a 被命令取走注入，b 留给轮次间隙的钩子
		expect(tasks.calls).toEqual(["hold:bg-a", "hold:bg-b"]);
		expect(tasks.held.map((h) => h.taskId)).toEqual(["bg-b"]);
		expect(a.writeBack?.status).toBe("sent");
		expect(b.writeBack?.status).toBe("pending");
	});
});

// ---- flushHeldDeliveries（agent_settled 兵底）----

describe("flushHeldDeliveries", () => {
	test("无暂存 → 直接返回，不唤起命令", async () => {
		const am = fakeAgentManager();
		const tasks = fakeTasks();
		await flushHeldDeliveries({ agentManager: am, tasks }, "s1");
		expect(am.calls).toEqual([]);
	});

	test("会话仍 active → 不动（等 turn_end 钩子消费）", async () => {
		const am = fakeAgentManager({ isSessionActive: () => true });
		const tasks = fakeTasks();
		tasks.held.push({ sessionId: "s1", taskId: "bg-a", text: "文本" });
		await flushHeldDeliveries({ agentManager: am, tasks }, "s1");
		expect(am.calls).toEqual([]); // 不唤起、不 steer
		expect(tasks.held).toHaveLength(1); // 暂存原样保留
	});

	test("唤起命令成功 → 不 steer，暂存留给钩子/端点消费", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager();
		const tasks = fakeTasks();
		tasks.held.push({ sessionId: "s1", taskId: "bg-a", text: "文本A" });
		await flushHeldDeliveries({ agentManager: am, tasks }, "s1");
		expect(am.calls).toEqual(["invokeBackgroundNotify"]);
		expect(capturedTexts).toEqual([]);
	});

	test("唤起命令未注册 → takeDeliveries 后逐条 steerMessage 回退", async () => {
		capturedTexts.length = 0;
		const am = fakeAgentManager({ invokeBackgroundNotify: async () => false });
		const tasks = fakeTasks();
		tasks.held.push({ sessionId: "s1", taskId: "bg-a", text: "文本A" });
		tasks.held.push({ sessionId: "s1", taskId: "bg-b", text: "文本B" });
		await flushHeldDeliveries({ agentManager: am, tasks }, "s1");
		expect(am.calls).toEqual(["invokeBackgroundNotify", "steerMessage", "steerMessage"]);
		// FIFO：先暂存先投
		expect(capturedTexts).toEqual(["文本A", "文本B"]);
		expect(tasks.hasHeldDeliveries("s1")).toBe(false); // 暂存已清空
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

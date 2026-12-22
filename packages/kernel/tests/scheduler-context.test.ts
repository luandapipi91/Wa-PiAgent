/**
 * purgeTaskContext（清空上下文）单元测试
 *
 * 验证三件事：
 * 1. 会话 id 锚定匹配：互为前缀的任务互不误删
 * 2. 清理顺序：先拆进程 → 删文件 → 删记录；文件删除失败不阻断记录删除
 * 3. 在飞执行先取消（顺序错了会留下还在写同名文件的孤儿进程）
 *
 * 依赖全部注入 mock，用 calls 数组记录调用次序，不碰真实进程/文件系统。
 */
import { describe, test, expect } from "bun:test";
import {
	buildResetContextInput,
	purgeTaskContext,
	type PurgeDeps,
} from "../src/scheduler-context";
import type { ScheduledTask } from "@wa-pi/shared";

describe("purgeTaskContext", () => {
	test("互相为前缀的任务互不误删", async () => {
		const deletedIds: string[][] = [];
		const n = await purgeTaskContext(
			{
				loadSessions: async () => [
					{ id: "sched-站会-1", piSessionFile: "/x/站会-1.jsonl" },
					{ id: "sched-站会-2-1" },
					{ id: "sched-别的-1" },
				],
				isRunning: () => false,
				cancelRun: async () => {},
				isSessionAlive: () => false,
				disposeSession: async () => {},
				removeFile: async () => {},
				deleteRecords: async (ids) => {
					deletedIds.push(ids);
				},
			},
			"站会",
		);
		// 只清 sched-站会-1：sched-站会-2-1 属于「站会-2」，sched-别的-1 无关
		expect(deletedIds).toEqual([["sched-站会-1"]]);
		expect(n).toBe(1);
	});

	test("顺序：先拆进程 → 删文件 → 删记录；文件删除失败仍删记录且不抛", async () => {
		const calls: string[] = [];
		const n = await purgeTaskContext(
			{
				loadSessions: async () => [
					{ id: "sched-任务-1", piSessionFile: "/x/任务-1.jsonl" },
				],
				isRunning: () => false,
				cancelRun: async () => {},
				isSessionAlive: (id) => {
					calls.push(`alive:${id}`);
					return true;
				},
				disposeSession: async (id) => {
					calls.push(`dispose:${id}`);
				},
				removeFile: async (p) => {
					calls.push(`unlink:${p}`);
					throw new Error("模拟磁盘故障");
				},
				deleteRecords: async (ids) => {
					calls.push(`delete:${ids.join(",")}`);
				},
			},
			"任务",
		);
		// dispose（真删除，排队消息一并清）→ unlink（转录文件）→ deleteRecords（会话记录）
		expect(calls).toEqual([
			"alive:sched-任务-1",
			"dispose:sched-任务-1",
			"unlink:/x/任务-1.jsonl",
			"delete:sched-任务-1",
		]);
		// removeFile 失败只 warn 不抛，记录仍被删，返回清理数
		expect(n).toBe(1);
	});

	test("在飞执行先取消", async () => {
		const cancels: string[] = [];
		const order: string[] = [];
		const n = await purgeTaskContext(
			{
				loadSessions: async () => [{ id: "sched-站会-1" }],
				isRunning: () => true,
				cancelRun: async (taskId) => {
					cancels.push(taskId);
					order.push("cancelRun");
				},
				isSessionAlive: () => true,
				disposeSession: async () => {
					order.push("dispose");
				},
				removeFile: async () => {
					order.push("unlink");
				},
				deleteRecords: async () => {
					order.push("delete");
				},
			},
			"站会",
		);
		expect(cancels).toEqual(["站会"]);
		// cancelRun 必须发生在所有清理动作之前（否则孤儿进程继续写同名文件）
		expect(order[0]).toBe("cancelRun");
		expect(n).toBe(1);
	});
});

describe("buildResetContextInput", () => {
	test("字段齐全的任务全字段写回：contextEpoch+1、projectId 换新，其余原样", () => {
		const task: ScheduledTask = {
			id: "t1",
			name: "站会",
			schedule: { type: "daily", time: "09:30" },
			agentId: "agent-1",
			prompt: "写周报",
			projectId: "old",
			model: "p/m",
			inheritContext: false,
			contextEpoch: 2,
			enabled: false,
			createdAt: 1,
			updatedAt: 2,
		};
		// 全字段逐一对照：漏抄任何一个字段都意味着用户配置被静默清空
		expect(buildResetContextInput(task, "new")).toEqual({
			name: "站会",
			schedule: { type: "daily", time: "09:30" },
			agentId: "agent-1",
			model: "p/m",
			enabled: false,
			inheritContext: false,
			contextEpoch: 3,
			projectId: "new",
			prompt: "写周报",
		});
	});

	test("model null 归一 undefined、inheritContext/contextEpoch 缺省纯透传", () => {
		const task: ScheduledTask = {
			id: "t2",
			name: "任务",
			schedule: { type: "minute", time: "09:30", intervalMinutes: 5 },
			agentId: "a",
			prompt: "p",
			projectId: "old",
			model: null,
			inheritContext: undefined,
			contextEpoch: undefined,
			enabled: true,
			createdAt: 1,
			updatedAt: 2,
		};
		const out = buildResetContextInput(task, "new");
		// model null（前端「跟随默认」）归一为 undefined，缺省字段原样透传
		expect(out.model).toBeUndefined();
		// 缺省代际按 1 起算（?? 1）再 +1 开新代际，与原有行为一致
		expect(out.contextEpoch).toBe(2);
		expect(out.inheritContext).toBeUndefined();
	});
});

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
import { purgeTaskContext, type PurgeDeps } from "../src/scheduler-context";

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

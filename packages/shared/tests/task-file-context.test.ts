import { describe, test, expect } from "bun:test";
import {
	parseTaskFile,
	serializeTaskFile,
	validateTaskData,
	buildSchedulerSessionId,
	buildContextInheritPrefix,
	matchTaskSessionIds,
} from "../src/task-file";

const ctx = { taskId: "t1", projectId: "p1", createdAt: 1, updatedAt: 2 };
const basePrompt = "每天汇总";

test("缺新字段的旧文件 → inheritContext=true / contextEpoch=1", () => {
	const md = `---\nname: "A"\nschedule: {"type":"daily","time":"09:30"}\nagentId: "pm"\nenabled: true\n---\n\n${basePrompt}`;
	const t = parseTaskFile(md, ctx);
	expect(t.inheritContext).toBe(true);
	expect(t.contextEpoch).toBe(1);
});

test("inheritContext=false 往返不丢（false 写出、读回仍 false；true 省略）", () => {
	const off = serializeTaskFile(
		{
			name: "A",
			schedule: { type: "daily", time: "09:30" },
			agentId: "pm",
			enabled: true,
			projectId: "p1",
			inheritContext: false,
			contextEpoch: 2,
		},
		basePrompt,
	);
	expect(off).toContain("inheritContext: false");
	expect(off).toContain("contextEpoch: 2");
	const back = parseTaskFile(off, ctx);
	expect(back.inheritContext).toBe(false);
	expect(back.contextEpoch).toBe(2);
	const on = serializeTaskFile(
		{
			...{
				name: "A",
				schedule: { type: "daily", time: "09:30" },
				agentId: "pm",
				enabled: true,
				projectId: "p1",
			},
			inheritContext: true,
			contextEpoch: 1,
		},
		basePrompt,
	);
	expect(on).not.toContain("inheritContext");
	expect(on).not.toContain("contextEpoch");
});

test("非法字段被拒（中文报错）", () => {
	expect(
		validateTaskData({
			name: "A",
			agentId: "pm",
			prompt: "x",
			schedule: { type: "daily", time: "09:30" },
			inheritContext: "yes",
		}),
	).toContain("inheritContext");
	expect(
		validateTaskData({
			name: "A",
			agentId: "pm",
			prompt: "x",
			schedule: { type: "daily", time: "09:30" },
			contextEpoch: 0,
		}),
	).toContain("contextEpoch");
});

test("会话 id：继承开固定为 epoch，继承关每次不同", () => {
	expect(
		buildSchedulerSessionId({ id: "t1", inheritContext: true, contextEpoch: 3 }),
	).toBe("sched-t1-3");
	expect(
		buildSchedulerSessionId({ id: "t1", inheritContext: true, contextEpoch: 1 }, 1000),
	).toBe("sched-t1-1");
	expect(buildSchedulerSessionId({ id: "t1", inheritContext: false }, 1000)).toBe(
		"sched-t1-1000",
	);
	expect(
		buildSchedulerSessionId({ id: "t1", inheritContext: false }, 2000),
	).not.toBe("sched-t1-1000");
});

test("上下文前缀：仅继承且有历史时非空", () => {
	expect(buildContextInheritPrefix({ inheritContext: true }, false)).toBe("");
	expect(buildContextInheritPrefix({ inheritContext: false }, true)).toBe("");
	const p = buildContextInheritPrefix({ inheritContext: true }, true);
	expect(p).toContain("又一次执行");
	expect(p).toContain("以本次指令为准");
});

test("清理匹配：不与互为前缀的任务 id 串味", () => {
	const ids = [
		"sched-站会-1",
		"sched-站会-1734567890123",
		"sched-站会-2-1",
		"sched-站会-2-2",
		"sched-别的-1",
	];
	expect(matchTaskSessionIds(ids, "站会")).toEqual([
		"sched-站会-1",
		"sched-站会-1734567890123",
	]);
	expect(matchTaskSessionIds(ids, "站会-2")).toEqual([
		"sched-站会-2-1",
		"sched-站会-2-2",
	]);
	expect(matchTaskSessionIds(["sched-a.b-1", "sched-axb-1"], "a.b")).toEqual([
		"sched-a.b-1",
	]);
});

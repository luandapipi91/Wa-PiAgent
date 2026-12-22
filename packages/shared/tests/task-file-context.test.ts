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

test("缺新字段的旧文件 → inheritContext=false（默认关） / contextEpoch=1", () => {
	const md = `---\nname: "A"\nschedule: {"type":"daily","time":"09:30"}\nagentId: "pm"\nenabled: true\n---\n\n${basePrompt}`;
	const t = parseTaskFile(md, ctx);
	expect(t.inheritContext).toBe(false);
	expect(t.contextEpoch).toBe(1);
});

test("序列化：显式 true 写出行并读回 true；false 是缺省不写行、读回 false", () => {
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
	expect(off).not.toContain("inheritContext");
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
	expect(on).toContain("inheritContext: true");
	expect(on).not.toContain("contextEpoch");
	const onBack = parseTaskFile(on, ctx);
	expect(onBack.inheritContext).toBe(true);
});

test("兼容旧版本写出的显式行：inheritContext:false 读回仍为关、inheritContext:true 读回为开", () => {
	const head = ["---", 'name: "A"', 'schedule: {"type":"daily","time":"09:30"}', 'agentId: "pm"'];
	const off = parseTaskFile([...head, "inheritContext: false", "enabled: true", "---", "", basePrompt].join(String.fromCharCode(10)), ctx);
	expect(off.inheritContext).toBe(false);
	const on = parseTaskFile([...head, "inheritContext: true", "enabled: true", "---", "", basePrompt].join(String.fromCharCode(10)), ctx);
	expect(on.inheritContext).toBe(true);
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
	// 未设置（undefined）= 默认关：同样每次新会话
	expect(buildSchedulerSessionId({ id: "t1" }, 3000)).toBe("sched-t1-3000");
});

test("上下文前缀：仅继承且有历史时非空", () => {
	expect(buildContextInheritPrefix({ inheritContext: true }, false)).toBe("");
	expect(buildContextInheritPrefix({ inheritContext: false }, true)).toBe("");
	// 未设置（undefined）= 默认关：不注入前缀
	expect(buildContextInheritPrefix({}, true)).toBe("");
	const p = buildContextInheritPrefix({ inheritContext: true }, true);
	// 前缀置前于本次指令：语义须是「先回顾已有结论再继续、不要重复已完成工作」
	expect(p).toBe(
		"【上下文说明】这是本定时任务的又一次执行，当前会话中保留了此前执行的完整记录。请先回顾已有进展与结论，在此基础上继续，不要重复已经完成的工作；若本次任务指令与此前冲突，以本次指令为准。",
	);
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

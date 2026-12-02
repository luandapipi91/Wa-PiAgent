// background-tasks store 单元测试：全部 mock api-client，SSE 事件用 events 的测试钩子
// 注入，不依赖真实后端（照 git-store.test.ts / SessionView-queue-tri-state 的写法）。
import { test, expect, beforeEach, mock } from "bun:test";
import type { BackgroundTaskRecord } from "@wa-pi/shared";

const apiCalls: { method: string; path: string; body?: any }[] = [];
// 可变桩：各测试按需覆盖 GET 返回与 cancel/del/clear 是否失败
let getResult: any = { tasks: [] };
let cancelResult: any = {};
let cancelShouldFail = false;
let delShouldFail = false;
let clearShouldFail = false;

mock.module("../api-client", () => ({
	api: {
		get: (path: string) => {
			apiCalls.push({ method: "get", path });
			return Promise.resolve(getResult);
		},
		post: (path: string, body?: any) => {
			apiCalls.push({ method: "post", path, body });
			if (path.endsWith("/cancel") && cancelShouldFail) {
				return Promise.reject(new Error("409 任务仍在运行中"));
			}
			if (path.endsWith("/clear-finished") && clearShouldFail) {
				return Promise.reject(new Error("500 清理失败"));
			}
			return Promise.resolve(cancelResult);
		},
		put: () => Promise.resolve({}),
		del: (path: string) => {
			apiCalls.push({ method: "del", path });
			if (delShouldFail) return Promise.reject(new Error("409 任务仍在运行中"));
			return Promise.resolve({ removed: true });
		},
	},
}));

const { useBackgroundTasksStore } = await import("./background-tasks");
const { useToastStore } = await import("./toast");
const { emitEventForTesting } = await import("../events");

function task(overrides: Partial<BackgroundTaskRecord>): BackgroundTaskRecord {
	return {
		id: "bt1",
		sessionId: "s1",
		projectId: "p1",
		kind: "shell",
		command: "sleep 30",
		cwd: "/tmp",
		status: "running",
		startedAt: "2026-12-02T00:00:00.000Z",
		outputFilePath: "/tmp/out.log",
		...overrides,
	};
}

beforeEach(() => {
	apiCalls.length = 0;
	getResult = { tasks: [] };
	cancelResult = {};
	cancelShouldFail = false;
	delShouldFail = false;
	clearShouldFail = false;
	useBackgroundTasksStore.setState({ tasksBySession: {} });
	useToastStore.setState({ toasts: [] });
});

test("fetchTasks 整体替换该会话", async () => {
	// 先注入一条旧任务，fetch 后必须整体消失（整体替换，而非合并）
	useBackgroundTasksStore.getState().upsert(task({ id: "bt-old" }));
	getResult = { tasks: [task({ id: "a" }), task({ id: "b" })] };
	await useBackgroundTasksStore.getState().fetchTasks("s1");
	const byId = useBackgroundTasksStore.getState().tasksBySession["s1"];
	expect(Object.keys(byId).sort()).toEqual(["a", "b"]);
	expect(apiCalls[0].path).toBe("/api/sessions/s1/background-tasks");
});

test("upsert 新增与覆盖", () => {
	useBackgroundTasksStore.getState().upsert(task({ status: "running" }));
	expect(
		useBackgroundTasksStore.getState().tasksBySession["s1"]["bt1"].status,
	).toBe("running");
	// 同 id 再 upsert：状态覆盖为 success
	useBackgroundTasksStore.getState().upsert(task({ status: "success" }));
	expect(
		useBackgroundTasksStore.getState().tasksBySession["s1"]["bt1"].status,
	).toBe("success");
});

test("cancel 成功 upsert 返回任务；失败 toast error 并抛", async () => {
	// 成功路径：POST 返回 kernel 的 { task }，store 以返回任务覆盖本地状态
	useBackgroundTasksStore.getState().upsert(task({ status: "running" }));
	cancelResult = { task: task({ status: "cancelled", cancelledBy: "user" }) };
	await useBackgroundTasksStore.getState().cancel("s1", "bt1");
	expect(
		useBackgroundTasksStore.getState().tasksBySession["s1"]["bt1"].status,
	).toBe("cancelled");
	expect(apiCalls[0].path).toBe("/api/sessions/s1/background-tasks/bt1/cancel");

	// 失败路径：POST 抛错 → toast「终止失败」且异常向上抛（调用方可忽略）
	useBackgroundTasksStore.setState({ tasksBySession: {} });
	useBackgroundTasksStore.getState().upsert(task({ status: "running" }));
	cancelShouldFail = true;
	let thrown: unknown = null;
	try {
		await useBackgroundTasksStore.getState().cancel("s1", "bt1");
	} catch (e) {
		thrown = e;
	}
	expect(thrown).not.toBeNull();
	const toasts = useToastStore.getState().toasts;
	expect(toasts.length).toBe(1);
	expect(toasts[0].type).toBe("error");
	expect(toasts[0].message).toBe("终止失败");
});

test("remove 成功本地删除；失败 toast error 并抛", async () => {
	useBackgroundTasksStore.getState().upsert(task({ status: "success" }));
	await useBackgroundTasksStore.getState().remove("s1", "bt1");
	expect(
		useBackgroundTasksStore.getState().tasksBySession["s1"]["bt1"],
	).toBeUndefined();
	expect(apiCalls[0].path).toBe("/api/sessions/s1/background-tasks/bt1");
	expect(apiCalls[0].method).toBe("del");

	// 失败：任务仍在运行中（409）→ toast「删除失败」并抛
	useBackgroundTasksStore.getState().upsert(task({ status: "running" }));
	delShouldFail = true;
	let thrown: unknown = null;
	try {
		await useBackgroundTasksStore.getState().remove("s1", "bt1");
	} catch (e) {
		thrown = e;
	}
	expect(thrown).not.toBeNull();
	expect(useToastStore.getState().toasts[0].message).toBe("删除失败");
});

test("clearFinished 成功后 fetchTasks 整体刷新；失败 toast error 并抛", async () => {
	getResult = { tasks: [] };
	await useBackgroundTasksStore.getState().clearFinished("s1");
	const paths = apiCalls.map((c) => c.path);
	expect(paths[0]).toBe("/api/sessions/s1/background-tasks/clear-finished");
	expect(paths[1]).toBe("/api/sessions/s1/background-tasks");

	// 失败：POST 抛错 → toast「清除失败」且异常向上抛，不触发后续 fetchTasks
	useToastStore.setState({ toasts: [] });
	apiCalls.length = 0;
	clearShouldFail = true;
	let thrown: unknown = null;
	try {
		await useBackgroundTasksStore.getState().clearFinished("s1");
	} catch (e) {
		thrown = e;
	}
	expect(thrown).not.toBeNull();
	const toasts = useToastStore.getState().toasts;
	expect(toasts.length).toBe(1);
	expect(toasts[0].type).toBe("error");
	expect(toasts[0].message).toBe("清除失败");
	// 失败后不拉列表（整体刷新只在成功后发生）
	expect(apiCalls.map((c) => c.path)).toEqual([
		"/api/sessions/s1/background-tasks/clear-finished",
	]);
});

test("runningCount 只数 running", () => {
	useBackgroundTasksStore.setState({
		tasksBySession: {
			s1: {
				r1: task({ id: "r1", status: "running" }),
				r2: task({ id: "r2", status: "running" }),
				done: task({ id: "done", status: "success" }),
				bad: task({ id: "bad", status: "failed" }),
			},
			s2: { other: task({ id: "other", status: "running", sessionId: "s2" }) },
		},
	});
	expect(useBackgroundTasksStore.getState().runningCount("s1")).toBe(2);
	expect(useBackgroundTasksStore.getState().runningCount("s2")).toBe(1);
	expect(useBackgroundTasksStore.getState().runningCount("s3")).toBe(0);
});

test("收到 background-task:changed 事件自动 upsert", () => {
	emitEventForTesting({
		type: "background-task:changed",
		sessionId: "s1",
		task: task({ id: "bt-evt", status: "success" }),
	} as any);
	expect(
		useBackgroundTasksStore.getState().tasksBySession["s1"]["bt-evt"].status,
	).toBe("success");
});

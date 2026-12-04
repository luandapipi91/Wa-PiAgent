// background-task-tools.test.ts —— background_run/status/cancel 工具面
//
// 覆盖两层：
// 1) createBackgroundToolHandler 纯逻辑（真实 BackgroundTaskManager + 注入 shell）：
//    回执文案 / 列表 / 单任务详情 / 跨会话隔离 / cancel 三态 / 参数校验 / KernelError 转文本。
// 2) AgentManager.handleTool 分发：后绑定处理器透传 projectId/cwd、未绑定「未就绪」、抛错兜底。

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackgroundToolHandler } from "../src/background-task-tools";
import { BackgroundTaskManager } from "../src/background-tasks";
import { detectBash } from "../src/shell-detect";
import type { BridgeToolResult } from "../src/bridge-registry";

// ── 临时目录：任务的 spawn cwd ──

const root = mkdtempSync(join(tmpdir(), "wa-pi-background-tools-"));
const tmp = join(root, "cwd");
mkdirSync(tmp, { recursive: true });

/** 测试用 shell：POSIX 直接 /bin/bash；Windows 没有该路径（原硬编码在 Windows 上全部 spawnFailed），
 *  改用探测到的 Git Bash（模块级算一次，免每个 manager 都扫；探不到则保留 /bin/bash → 与原行为一致） */
const TEST_SHELL =
	process.platform === "win32" ? (detectBash() ?? "/bin/bash") : "/bin/bash";

/** 测试用 manager：注入 TEST_SHELL；broadcast 空实现 */
function makeManager(maxConcurrent?: number) {
	return new BackgroundTaskManager({
		broadcast: () => {},
		resolveShell: () => TEST_SHELL,
		...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
	});
}

async function textOf(r: BridgeToolResult): Promise<string> {
	return (r.content[0] as { text: string }).text;
}

test("background_run 返回回执含 id/命令/输出路径/预告，details.taskId 正确", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const r = await handler("s-run", "p1", tmp, "background_run", {
		command: "sleep 30",
	});
	const text = await textOf(r);
	expect(text.startsWith("已在后台启动任务 bg-")).toBe(true);
	expect(text).toContain("命令：sleep 30");
	expect(text).toContain("（可用 read 查看进度）");
	expect(text).toContain("background_status");
	expect(text).toContain("background_cancel");
	expect(text).toContain("收到回写前不要凭猜测行动");
	expect(text).toContain("被终止或因应用重启中断的任务不会再回写");
	const taskId = (r.details as { taskId: string }).taskId;
	expect(taskId).toMatch(/bg-[a-z0-9]+/);
	expect(text).toContain(taskId);
	await manager.cancelAll();
});

test("background_status 不传 taskId 列出本会话任务", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const a = await manager.start({
		sessionId: "s-list",
		projectId: "p1",
		cwd: tmp,
		command: "sleep 30",
	});
	const b = await manager.start({
		sessionId: "s-list",
		projectId: "p1",
		cwd: tmp,
		command: "sleep 30",
	});
	const r = await handler("s-list", "p1", tmp, "background_status", {});
	const text = await textOf(r);
	const lines = text.split("\n").filter((l) => l.includes("bg-"));
	expect(lines.length).toBe(2);
	expect(text).toContain(a.id);
	expect(text).toContain(b.id);
	expect(text).toContain("运行中");
	await manager.cancelAll();
});

test("background_status 传本会话 taskId → 单任务详情（状态/命令/退出码/输出路径）", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const rec = await manager.start({
		sessionId: "s-one",
		projectId: "p1",
		cwd: tmp,
		command: "sleep 30",
	});
	const r = await handler("s-one", "p1", tmp, "background_status", {
		taskId: rec.id,
	});
	const text = await textOf(r);
	expect(text).toContain(`任务 ${rec.id}  状态：运行中  命令：sleep 30`);
	expect(text).toContain("已运行");
	expect(text).toContain("退出码：-");
	expect(text).toContain(`完整输出：${rec.outputFilePath}`);
	await manager.cancelAll();
});

test("background_status 传其他会话的 taskId 视为未找到", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const rec = await manager.start({
		sessionId: "s-other",
		projectId: "p1",
		cwd: tmp,
		command: "sleep 30",
	});
	const r = await handler("s-mine", "p1", tmp, "background_status", {
		taskId: rec.id,
	});
	expect(await textOf(r)).toContain(`未找到任务 ${rec.id}`);
	expect((r.details as { code?: string }).code).toBe(
		"background.taskNotFound",
	);
	await manager.cancelAll();
});

test("background_status 无任务 → 本会话没有后台任务", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const r = await handler("s-empty", "p1", tmp, "background_status", {});
	expect(await textOf(r)).toBe("本会话没有后台任务");
});

test("background_cancel 运行中 → 已终止；已终态 → 无需终止；未知 → 未找到", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const rec = await manager.start({
		sessionId: "s-cancel",
		projectId: "p1",
		cwd: tmp,
		command: "sleep 30",
	});
	const r1 = await handler("s-cancel", "p1", tmp, "background_cancel", {
		taskId: rec.id,
	});
	expect(await textOf(r1)).toContain(`已终止任务 ${rec.id}（已取消）`);
	const r2 = await handler("s-cancel", "p1", tmp, "background_cancel", {
		taskId: rec.id,
	});
	expect(await textOf(r2)).toContain(
		`任务 ${rec.id} 当前状态为 已取消，无需终止`,
	);
	const r3 = await handler("s-cancel", "p1", tmp, "background_cancel", {
		taskId: "bg-none",
	});
	expect(await textOf(r3)).toContain("未找到任务 bg-none");
	expect((r3.details as { code?: string }).code).toBe(
		"background.taskNotFound",
	);
	await manager.cancelAll();
});

test("background_cancel 跨会话 taskId → 未找到（不操作别的会话）", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const rec = await manager.start({
		sessionId: "s-cc-other",
		projectId: "p1",
		cwd: tmp,
		command: "sleep 30",
	});
	const r = await handler("s-cc-mine", "p1", tmp, "background_cancel", {
		taskId: rec.id,
	});
	expect(await textOf(r)).toContain(`未找到任务 ${rec.id}`);
	// 别的会话的任务必须仍然在跑
	const after = await manager.get(rec.id);
	expect(after?.status).toBe("running");
	await manager.cancelAll();
});

test("background_run 缺 command → 参数无效", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	const r = await handler("s-bad", "p1", tmp, "background_run", {});
	expect(await textOf(r)).toContain("参数无效");
	expect((r.details as { code?: string }).code).toBe(
		"background.invalidParams",
	);
});

test("background_run 并发超限 → 「已达上限 8 个」文本（不抛）", async () => {
	const manager = makeManager(0); // 0 上限 → 立即触发 concurrencyLimit
	const handler = createBackgroundToolHandler(manager);
	const r = await handler("s-limit", "p1", tmp, "background_run", {
		command: "sleep 30",
	});
	expect(await textOf(r)).toBe(
		"无法启动后台任务：后台任务已达上限 8 个，请先终止部分任务",
	);
});

test("background_run 无 bash → 「未找到可用的 bash」文本（不抛）", async () => {
	const manager = new BackgroundTaskManager({
		broadcast: () => {},
		resolveShell: () => null,
	});
	const handler = createBackgroundToolHandler(manager);
	const r = await handler("s-shell", "p1", tmp, "background_run", {
		command: "sleep 30",
	});
	expect(await textOf(r)).toBe("无法启动后台任务：未找到可用的 bash");
});

test("background_run cwd 不存在 → 「工作目录不存在」文本（与无 bash 文案区分）", async () => {
	const manager = new BackgroundTaskManager({
		broadcast: () => {},
		resolveShell: () => "/bin/sh",
	});
	const handler = createBackgroundToolHandler(manager);
	const badCwd = join(tmpdir(), "bg-tools-no-such-cwd-" + Date.now());
	const r = await handler("s-badcwd", "p1", badCwd, "background_run", {
		command: "sleep 30",
	});
	expect(await textOf(r)).toBe("无法启动后台任务：工作目录不存在");
});

test("background_status 无尾部时省略「输出末尾：」行（与 formatWriteBackText 一致）", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	// 造一条 outputTail 为空的终态记录（直接落盘，不经 spawn）
	const { mkdir } = await import("node:fs/promises");
	const { atomicWrite } = await import("../src/scheduler-assets");
	const dir = join(process.env.WA_PI_DIR!, "background-tasks", "s-notail");
	await mkdir(dir, { recursive: true });
	const rec = {
		id: "bg-notail",
		sessionId: "s-notail",
		projectId: "p1",
		kind: "shell" as const,
		command: "true",
		cwd: tmp,
		status: "success" as const,
		startedAt: new Date().toISOString(),
		finishedAt: new Date().toISOString(),
		exitCode: 0,
		outputFilePath: join(dir, "bg-notail.log"),
		outputTail: [],
	};
	await atomicWrite(join(dir, "bg-notail.json"), JSON.stringify(rec));
	const r = await handler("s-notail", "p1", tmp, "background_status", {
		taskId: "bg-notail",
	});
	const text = await textOf(r);
	expect(text).toContain("状态：成功");
	expect(text).not.toContain("输出末尾：");
	expect(text).toContain(`完整输出：${rec.outputFilePath}`);
});

// ===== AgentManager.handleTool 分发 background_* =====

import { AgentManager } from "../src/agent-manager";
import { ProjectStore } from "../src/project-store";
import { fakeClientFactory } from "./fixtures/fake-session-client";
import { getBridgeSession } from "../src/bridge-registry";

describe("handleTool 分发 background_*", () => {
	const tmpFiles: string[] = [];
	const managers: AgentManager[] = [];

	afterAll(async () => {
		for (const am of managers.splice(0)) {
			await am.disposeAll().catch(() => {});
		}
		for (const f of tmpFiles.splice(0)) rmSync(f, { force: true });
	});

	async function setupAgent(): Promise<{
		project: { id: string };
		session: { id: string };
		am: AgentManager;
	}> {
		const tmpFile = join(
			root,
			`projects-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
		);
		tmpFiles.push(tmpFile);
		const projectStore = new ProjectStore(tmpFile);
		const project = await projectStore.createProject({
			name: "测试",
			cwd: tmp,
		});
		const session = await projectStore.createSession({
			projectId: project.id,
			primaryAgent: "dev",
			title: "测试",
		});
		const am = new AgentManager({
			projectStore,
			configStore: null as any,
			onEvent: () => {},
			createClientFn: fakeClientFactory([]) as any,
		});
		managers.push(am);
		return { project: project as { id: string }, session, am };
	}

	test("handleTool 把三个工具路由到后绑定处理器并传 projectId/cwd", async () => {
		const calls: any[] = [];
		const { project, session, am } = await setupAgent();
		am.setBackgroundTasksHandler(async (sid, pid, cwd, tool, params) => {
			calls.push({ sid, pid, cwd, tool, params });
			return {
				content: [{ type: "text", text: "ok" }],
				details: { taskId: "bg-x" },
			};
		});
		await am.ensureStarted(project.id, "dev", session.id);
		const ctx = getBridgeSession(session.id);
		expect(ctx).toBeTruthy();
		const r1 = await ctx!.handleTool(
			"background_run",
			"tc-bg-1",
			{ command: "ls" },
			new AbortController().signal,
		);
		const r2 = await ctx!.handleTool(
			"background_status",
			"tc-bg-2",
			{},
			new AbortController().signal,
		);
		const r3 = await ctx!.handleTool(
			"background_cancel",
			"tc-bg-3",
			{ taskId: "bg-x" },
			new AbortController().signal,
		);
		expect(calls.map((c) => c.tool)).toEqual([
			"background_run",
			"background_status",
			"background_cancel",
		]);
		expect(calls[0]).toMatchObject({
			sid: session.id,
			pid: project.id,
			tool: "background_run",
			params: { command: "ls" },
		});
		expect(calls[0].cwd).toBe(tmp);
		expect(r1.details).toEqual({ taskId: "bg-x" });
		expect(await textOf(r2)).toBe("ok");
		expect(await textOf(r3)).toBe("ok");
	});

	test("未绑定处理器 → 返回「后台任务功能未就绪（kernel 未接线）」+ details.error", async () => {
		const { project, session, am } = await setupAgent();
		await am.ensureStarted(project.id, "dev", session.id);
		const ctx = getBridgeSession(session.id);
		const r = await ctx!.handleTool(
			"background_status",
			"tc-bg-4",
			{},
			new AbortController().signal,
		);
		expect(await textOf(r)).toBe("后台任务功能未就绪（kernel 未接线）");
		expect((r.details as { error?: string }).error).toBe(
			"background unavailable",
		);
	});

	test("处理器抛错 → 返回「后台任务失败：<原因>」（不向 pi 抛异常）", async () => {
		const { project, session, am } = await setupAgent();
		am.setBackgroundTasksHandler(async () => {
			throw new Error("注册表炸了");
		});
		await am.ensureStarted(project.id, "dev", session.id);
		const ctx = getBridgeSession(session.id);
		const r = await ctx!.handleTool(
			"background_run",
			"tc-bg-5",
			{ command: "ls" },
			new AbortController().signal,
		);
		expect(await textOf(r)).toBe("后台任务失败：注册表炸了");
		expect((r.details as { error?: string }).error).toBe("注册表炸了");
	});
});

test("background_run 单会话超 3 → 「本会话后台任务已达上限 3 个」文本（不抛）", async () => {
	const manager = makeManager();
	const handler = createBackgroundToolHandler(manager);
	for (let i = 0; i < 3; i++) {
		await handler("s-limit", "p1", tmp, "background_run", { command: "sleep 30" });
	}
	const r = await handler("s-limit", "p1", tmp, "background_run", { command: "sleep 30" });
	expect(await textOf(r)).toBe(
		"无法启动后台任务：本会话后台任务已达上限 3 个，请先终止部分任务或等待其结束",
	);
	await manager.cancelAll();
});

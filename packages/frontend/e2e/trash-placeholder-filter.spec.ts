// 归档区过滤预热占位记录 + 空标题兜底文案 E2E（第三层 REST 断言 + 第四层真实浏览器断言）。
//
// 背景 bug：打开「新建会话」页拉 / 命令清单无可借进程时，kernel 兜底创建 title 为空、
// placeholder=true 的占位记录；主动关闭（空闲回收 / 应用退出）路径不回滚，占位记录残留，
// 被自动归档扫进回收站，归档区出现大量标题空白的行。
// 修复：loadTrash 过滤 placeholder（存量兜底）+ TrashSessionRow 空标题显示「未命名会话」。
//
// 造数据：占位记录没有 REST 入口，三条测试会话全部直接写隔离 kernel 的 projects.json
//（E2E_WA_PI_DIR，global-setup 已起独立 kernel）。loadTrash 只依赖 deletedAt，无需 jsonl。
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR, E2E_WS_PORT } from "../playwright.config";
import { createProject, ensureProvider, setUiPrefs } from "./helpers";

const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;
const PROJECTS_FILE = join(E2E_WA_PI_DIR, "projects.json");

async function api<T = any>(
	method: string,
	path: string,
	body?: unknown,
): Promise<T> {
	const res = await fetch(`${BASE}${path}`, {
		method,
		headers: body !== undefined ? { "content-type": "application/json" } : {},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const data: any = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(`REST ${method} ${path} 失败(${res.status})`);
	return data as T;
}

test("归档区：已归档的预热占位记录不显示；空标题的普通会话显示「未命名会话」", async ({
	page,
}) => {
	test.setTimeout(60_000);
	// 无 provider 首启会弹 onboarding 向导遮挡点击（本 spec 不经 prompt 造会话，故显式补一个假 provider）
	await ensureProvider();

	const tag = randomUUID().slice(0, 8);
	const projectCwd = join(E2E_WA_PI_DIR, `trash-placeholder-e2e-${tag}`);
	mkdirSync(projectCwd, { recursive: true });
	const project = await createProject(`e2e-trash-ph-${tag}`, projectCwd);

	const NORMAL_ID = `s-e2e-trash-normal-${tag}`;
	const NORMAL_TITLE = "有标题的归档会话";
	const UNTITLED_ID = `s-e2e-trash-untitled-${tag}`;
	const PLACEHOLDER_ID = `s-e2e-trash-placeholder-${tag}`;

	// 直接改写 projects.json 造三条已归档记录（createProject 之后读，避免被其写回覆盖）
	const data = JSON.parse(readFileSync(PROJECTS_FILE, "utf8"));
	const now = Date.now();
	const row = (id: string, title: string, placeholder?: boolean) => ({
		id,
		projectId: project.id,
		primaryAgent: "dev",
		title,
		createdAt: now - 1000,
		lastActivity: now - 1000,
		piSessionFile: join(E2E_WA_PI_DIR, "sessions", `${id}.jsonl`),
		...(placeholder ? { placeholder: true } : {}),
		deletedAt: now,
		deletedReason: "auto",
	});
	data.sessions.push(
		row(PLACEHOLDER_ID, "", true), // 存量：修复前被自动归档的占位记录
		row(UNTITLED_ID, "   "), // 空白标题的普通会话 → 展示层兜底
		row(NORMAL_ID, NORMAL_TITLE), // 对照组
	);
	writeFileSync(PROJECTS_FILE, JSON.stringify(data, null, 2));

	try {
		// —— 第三层：REST 归档区列表不得含占位记录 ——
		const trash = await api<{ sessions: any[]; total: number }>(
			"GET",
			"/api/trash/sessions",
		);
		const ids = trash.sessions.map((s) => s.id);
		expect(ids).not.toContain(PLACEHOLDER_ID);
		expect(ids).toContain(UNTITLED_ID);
		expect(ids).toContain(NORMAL_ID);

		// —— 第四层：真实浏览器打开归档区 ——
		await setUiPrefs(page, "zh");
		await page.goto("/");
		await expect(page.getByTestId("new-session-pane")).toBeVisible({
			timeout: 10_000,
		});
		await page.getByTestId("recycle-bin-btn").click();

		// 占位记录整行不渲染
		await expect(page.getByTestId(`trash-row-${PLACEHOLDER_ID}`)).toHaveCount(0);
		// 空白标题的普通会话：行存在且显示兜底文案，不留空白
		const untitledRow = page.getByTestId(`trash-row-${UNTITLED_ID}`);
		await expect(untitledRow).toBeVisible({ timeout: 10_000 });
		await expect(untitledRow.getByText("未命名会话")).toBeVisible();
		// 对照组：有标题的正常显示
		await expect(
			page.getByTestId(`trash-row-${NORMAL_ID}`).getByText(NORMAL_TITLE),
		).toBeVisible();
	} finally {
		// 直接从 projects.json 移除三条测试记录 + 删项目
		const cur = JSON.parse(readFileSync(PROJECTS_FILE, "utf8"));
		const drop = new Set([NORMAL_ID, UNTITLED_ID, PLACEHOLDER_ID]);
		cur.sessions = cur.sessions.filter((s: any) => !drop.has(s.id));
		writeFileSync(PROJECTS_FILE, JSON.stringify(cur, null, 2));
		await api("DELETE", `/api/projects/${project.id}`).catch(() => {});
	}
});

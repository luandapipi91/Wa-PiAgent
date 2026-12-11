// 侧栏会话定位 E2E（第四层）：真实浏览器验证「⌘K 打开会话 → 侧栏切回任务/项目视图、
// 展开被折叠的目标项目、选中并滚到会话行」。
//
// 数据准备沿用 session-history.spec 的既有先例：直接向 E2E 隔离 WA_PI_DIR 写 projects.json
// 会话记录 + pi 会话 JSONL（kernel 的 projectStore 每次请求重新 load，文件改动即生效）；
// 项目折叠状态经 zustand persist 的 localStorage 在首个 goto 之前预置。
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { createProject, saveProvider, setUiPrefs } from "./helpers";

const PROJECT_NAME = "e2e-sidebar-reveal";
const PROJECT_CWD = join(E2E_WA_PI_DIR, PROJECT_NAME);
/** 唯一标题（带时间戳，避免与历史会话标题撞车） */
const TITLE = "E2E侧栏定位" + Date.now();
const SESSION_ID = "s-e2e-sidebar-reveal-" + Math.random().toString(36).slice(2, 8);
const SESSION_FILE = join(E2E_WA_PI_DIR, "sessions", `${SESSION_ID}.jsonl`);

mkdirSync(PROJECT_CWD, { recursive: true });

/** 写一条会话记录 + 最小会话 JSONL（标题可被 ⌘K 搜到，打开后能渲染） */
function seedSession(projectId: string): void {
	const projPath = join(E2E_WA_PI_DIR, "projects.json");
	const data = JSON.parse(readFileSync(projPath, "utf8")) as {
		sessions: any[];
	};
	if (!data.sessions.some((s: any) => s.id === SESSION_ID)) {
		data.sessions.push({
			id: SESSION_ID,
			projectId,
			primaryAgent: "dev",
			title: TITLE,
			createdAt: Date.now(),
			lastActivity: Date.now(),
			piSessionFile: SESSION_FILE,
		});
		writeFileSync(projPath, JSON.stringify(data, null, 2), "utf8");
	}
	mkdirSync(join(E2E_WA_PI_DIR, "sessions"), { recursive: true });
	const line = (
		id: string,
		parentId: string | null,
		role: string,
		text: string,
		ts: number,
	) =>
		JSON.stringify({
			type: "message",
			id,
			parentId,
			message: {
				role,
				content: [{ type: "text", text }],
				timestamp: ts,
			},
		});
	writeFileSync(
		SESSION_FILE,
		[
			JSON.stringify({ type: "session", version: 3, id: `u-${SESSION_ID}` }),
			line("m1", null, "user", "E2E定位问题", 1),
			line("m2", "m1", "assistant", "E2E定位回答", 2),
		].join("\n"),
		"utf8",
	);
}

test("折叠项目后从 ⌘K 打开会话：侧栏切回项目视图、展开项目并选中会话", async ({
	page,
}) => {
	test.setTimeout(120_000);
	// 假 provider 规避首启 onboarding 向导（与 explorer.spec / session-history.spec 同款）
	await saveProvider({
		id: "e2e-sidebar-reveal-provider",
		name: "E2E Sidebar Reveal",
		slug: "e2e_sidebar_reveal",
		baseUrl: "http://localhost:9999/v1",
		apiKey: "sk-e2e",
		api: "openai-completions",
		models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
	});
	const project = await createProject(PROJECT_NAME, PROJECT_CWD);
	seedSession(project.id);

	// 预置折叠状态：目标项目在页面加载时就是折叠的（zustand persist 格式）
	await setUiPrefs(page, "zh");
	await page.addInitScript((pid) => {
		localStorage.setItem(
			"wa-pi-project-ui",
			JSON.stringify({
				state: { collapsedProjectIds: [pid] },
				version: 0,
			}),
		);
	}, project.id);

	await page.goto("/");
	await expect(page.getByTestId("new-session-pane")).toBeVisible({
		timeout: 10_000,
	});
	const group = page.getByTestId(`project-sessions-${project.id}`);
	// 前置：项目确实处于折叠态（会话行被 0fr 折叠）
	await expect(group).toHaveAttribute("aria-expanded", "false");

	// 1) ⌘K 搜标题 → 回车打开
	await page.keyboard.press("Control+KeyK");
	const input = page.getByPlaceholder("搜索会话、文件、命令、技能");
	await expect(input).toBeVisible({ timeout: 5000 });
	await input.fill(TITLE);
	const overlay = page.getByTestId("command-palette-overlay");
	const option = overlay.getByRole("option").filter({ hasText: TITLE }).first();
	await expect(option).toBeVisible({ timeout: 10_000 });
	await input.press("Enter");
	await expect(overlay).toHaveCount(0);

	// 2) 侧栏自动定位：项目展开 + 会话行选中并滚入视口
	await expect(group).toHaveAttribute("aria-expanded", "true");
	const row = page.getByTestId(`session-${SESSION_ID}`);
	await expect(row).toBeVisible({ timeout: 10_000 });
	await expect(row).toBeInViewport();
	expect(
		await row.evaluate((el) => (el as HTMLElement).style.borderLeft),
	).toContain("var(--accent)");

	// 3) 侧栏回到「任务页签 + 项目视图」
	expect(
		await page
			.getByTestId("sidebar-tab-tasks")
			.evaluate((el) => (el as HTMLElement).style.boxShadow),
	).toContain("var(--shadow-sm)");
	expect(
		await page
			.getByTestId("session-scope-project")
			.evaluate((el) => (el as HTMLElement).style.fontWeight),
	).toBe("bold");
});

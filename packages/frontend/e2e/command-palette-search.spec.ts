// ⌘K 统一搜索 E2E（第四层）：侧栏放大镜全量搜会话并打开、⌘K 开合面板。
// 真实浏览器 + 隔离内核（独立 WA_PI_DIR）。文件面板放大镜入口已于 2026-12-11 按 co 要求移除。
import { test, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import {
	createProject,
	createSessionViaPrompt,
	saveProvider,
	setUiPrefs,
} from "./helpers";

const PROJECT_NAME = "e2e-palette";
const PROJECT_CWD = join(E2E_WA_PI_DIR, PROJECT_NAME);
/** 会话标题取自首条 prompt 前 20 字（kernel 侧 title = text.slice(0,20)） */
const SESSION_TITLE = "needle-会话";

const ALL_PLACEHOLDER = "搜索会话、文件、命令、技能";

// 项目目录需先存在（createProject 只登记记录）
mkdirSync(PROJECT_CWD, { recursive: true });

test.describe.serial("⌘K 统一搜索", () => {
	let sessionId = "";

	// 假 provider 规避首启 onboarding 向导（modal-overlay 拦截点击），与 explorer.spec 同款
	test.beforeAll(async () => {
		await saveProvider({
			id: "e2e-palette-provider",
			name: "E2E Palette",
			slug: "e2e_palette",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
		const project = await createProject(PROJECT_NAME, PROJECT_CWD);
		const session = await createSessionViaPrompt(project.id, {
			agentName: "dev",
			text: SESSION_TITLE,
			model: "E2E Palette/model-a",
			sessionId: "s-e2e-palette-" + Math.random().toString(36).slice(2),
		});
		sessionId = session.id;
	});

	test("侧栏放大镜：全量面板按标题搜到会话并打开", async ({ page }) => {
		test.setTimeout(90_000);
		await setUiPrefs(page, "zh");
		await page.goto("/");
		// 起始停在新建页：此刻没有当前会话，后面能证明「真的切换了会话」
		await expect(page.getByTestId("new-session-pane")).toBeVisible({
			timeout: 10_000,
		});
		await expect(page.getByTestId("session-view")).toHaveCount(0);

		await page.getByTestId("agent-search").click();
		const input = page.getByPlaceholder(ALL_PLACEHOLDER);
		await expect(input).toBeVisible({ timeout: 5000 });

		await input.fill(SESSION_TITLE);
		const overlay = page.getByTestId("command-palette-overlay");
		// 分组标题「会话」与该会话行（第二行是其所属项目名）；
		// 用 testid：面板 tab 栏里也有同名的「会话」
		await expect(overlay.getByTestId("palette-group-sessions")).toBeVisible({
			timeout: 10_000,
		});
		const sessionRow = overlay
			.getByRole("option")
			.filter({ hasText: SESSION_TITLE });
		await expect(sessionRow).toBeVisible({ timeout: 10_000 });
		await expect(sessionRow).toContainText(PROJECT_NAME);

		await input.press("Enter");
		await expect(overlay).toHaveCount(0);
		// 会话真的成为当前会话：会话视图出现且标题/项目目录都是这个会话的
		await expect(page.getByTestId("session-view")).toBeVisible({
			timeout: 10_000,
		});
		await expect(page.getByTestId("session-view")).toContainText(
			SESSION_TITLE,
		);
		await expect(page.getByTestId("session-path")).toContainText(PROJECT_CWD);
	});

	test("⌘K 打开与关闭面板", async ({ page }) => {
		test.setTimeout(60_000);
		await setUiPrefs(page, "zh");
		await page.goto("/");
		await expect(page.getByTestId("new-session-pane")).toBeVisible({
			timeout: 10_000,
		});

		const overlay = page.getByTestId("command-palette-overlay");
		await expect(overlay).toHaveCount(0);

		// 用 code 形式发键：Playwright 把 "Control+K"（大写）解析成 key="K"，
		// 而真实浏览器里 Ctrl/⌘+K 的 e.key 是小写 "k"（产品按 e.key==="k" 判定）
		await page.keyboard.press("Control+KeyK");
		await expect(overlay).toBeVisible({ timeout: 5000 });
		// 默认 all 模式：占位文案是全量搜索
		await expect(page.getByPlaceholder(ALL_PLACEHOLDER)).toBeVisible();

		// 再按一次同一个快捷键 → 面板关闭
		await page.keyboard.press("Control+KeyK");
		await expect(overlay).toHaveCount(0);
	});
});

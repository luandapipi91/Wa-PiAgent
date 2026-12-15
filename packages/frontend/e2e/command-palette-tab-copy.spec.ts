// ⌘K 面板 tab 筛选与文件路径复制 E2E（第四层）。
// 真实浏览器 + 隔离内核（独立 WA_PI_DIR）；文件根取自会话工作目录。
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_WA_PI_DIR } from "../playwright.config";
import { createProject, createSessionViaPrompt, saveProvider, setUiPrefs } from "./helpers";

const PROJECT_NAME = "e2e-palette-tab";
const PROJECT_CWD = join(E2E_WA_PI_DIR, PROJECT_NAME);
const FILE_NAME = "needle-copy.ts";
/** 会话标题取自首条 prompt 前 20 字（kernel 侧 title = text.slice(0,20)） */
const SESSION_TITLE = "needle-tab-会话";
const ALL_PLACEHOLDER = "搜索会话、文件、命令、技能";

// 项目目录需先存在（createProject 只登记记录），并放一个可搜到的文件
mkdirSync(PROJECT_CWD, { recursive: true });
writeFileSync(join(PROJECT_CWD, FILE_NAME), "// e2e copy\n");

test.describe.serial("⌘K tab 筛选与复制路径", () => {
	let projectId = "";

	test.beforeAll(async () => {
		await saveProvider({
			id: "e2e-palette-tab-provider",
			name: "E2E Palette Tab",
			slug: "e2e_palette_tab",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
		const project = await createProject(PROJECT_NAME, PROJECT_CWD);
		projectId = project.id;
		await createSessionViaPrompt(project.id, {
			agentName: "dev",
			text: SESSION_TITLE,
			model: "E2E Palette Tab/model-a",
			sessionId: "s-e2e-palette-tab-" + Math.random().toString(36).slice(2),
		});
	});

	test("文件 tab 只显示文件，复制按钮把绝对路径写入剪贴板", async ({ page, context }) => {
		test.setTimeout(90_000);
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await setUiPrefs(page, "zh");
		await page.goto("/");

		// 进会话：文件根取自会话工作目录，是本次断言的前置条件
		await page
			.locator(`[data-testid="project-sessions-${projectId}"]`)
			.getByText(SESSION_TITLE)
			.click();
		await expect(page.getByTestId("session-path")).toContainText(PROJECT_CWD, {
			timeout: 10_000,
		});

		await page.getByTestId("agent-search").click();
		const input = page.getByPlaceholder(ALL_PLACEHOLDER);
		await expect(input).toBeVisible({ timeout: 5000 });

		const overlay = page.getByTestId("command-palette-overlay");

		// 未输入：「全部」下命令与技能组都在
		await expect(overlay.getByTestId("palette-group-commands")).toBeVisible();
		await expect(overlay.getByTestId("palette-group-skills")).toBeVisible();

		// tab 栏几何：不得纵向溢出（否则出现竖向滚动条、高度会变）
		const tablist = overlay.getByTestId("palette-tablist");
		const metrics = () =>
			tablist.evaluate(el => ({
				clientHeight: el.clientHeight,
				scrollHeight: el.scrollHeight,
				clientWidth: el.clientWidth,
				scrollWidth: el.scrollWidth,
			}));
		const tabMetrics = await metrics();
		expect(tabMetrics.clientHeight).toBeGreaterThan(0);
		expect(tabMetrics.scrollHeight).toBeLessThanOrEqual(tabMetrics.clientHeight);
		expect(tabMetrics.scrollWidth).toBeLessThanOrEqual(tabMetrics.clientWidth + 1);

		// 切「文件」tab：其它组全部消失（此时无查询，文件组不出现）
		await overlay.getByTestId("palette-tab-files").click();
		await expect(overlay.getByTestId("palette-group-commands")).toHaveCount(0);
		await expect(overlay.getByTestId("palette-group-skills")).toHaveCount(0);
		// 切 tab 不得改变 tab 栏高度
		expect((await metrics()).clientHeight).toBe(tabMetrics.clientHeight);

		// 回「全部」并输入文件名 → 文件组出现
		await overlay.getByTestId("palette-tab-all").click();
		await input.fill("needle-copy");
		await expect(overlay.getByTestId("palette-group-files")).toBeVisible({ timeout: 15_000 });

		// 再切「文件」tab：只剩文件结果
		await overlay.getByTestId("palette-tab-files").click();
		await expect(overlay.getByTestId("palette-group-files")).toBeVisible();
		await expect(overlay.getByTestId("palette-group-sessions")).toHaveCount(0);

		// 复制 → 剪贴板读回绝对路径；面板不关（clipboard 写入是异步的，轮询读回）
		// 按钮是纯 icon：未复制为剪贴板图标，复制后变对钩、无文字
		const copyBtn = overlay.getByTestId("palette-copy-path");
		await expect(copyBtn.locator('[data-icon="clipboard"]')).toHaveCount(1);
		await copyBtn.click();
		await expect(copyBtn.locator('[data-icon="check"]')).toHaveCount(1);
		await expect
			.poll(() => page.evaluate(() => navigator.clipboard.readText()))
			.toBe(join(PROJECT_CWD, FILE_NAME));
		await expect(overlay).toHaveCount(1);
	});
});

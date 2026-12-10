// ⌘K 统一搜索 E2E（第四层）：文件面板放大镜只搜文件并回车打开预览、侧栏放大镜全量搜会话并打开、
// ⌘K 开合面板。真实浏览器 + 隔离内核（独立 WA_PI_DIR），文件搜索走后端递归搜索，
// 因此这里同时验证「搜索中…」在终局帧经 SSE 送达后消失（后端修复的端到端回归）。
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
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
/** 唯一关键字 needle：只在本文文件名里出现，也避开其它 spec 的项目目录 */
const NEEDLE_FILE = "needle-接口.md";
const NEEDLE_FILE_TITLE = "needle 接口说明";
/** 会话标题取自首条 prompt 前 20 字（kernel 侧 title = text.slice(0,20)） */
const SESSION_TITLE = "needle-会话";

const ALL_PLACEHOLDER = "搜索会话、文件、命令、技能";
const FILES_PLACEHOLDER = "搜索项目文件";

// 素材：项目根下 prd/ 子目录里的 md 文件（搜索必须递归到子目录才命中）
mkdirSync(join(PROJECT_CWD, "prd"), { recursive: true });
writeFileSync(
	join(PROJECT_CWD, "prd", NEEDLE_FILE),
	`# ${NEEDLE_FILE_TITLE}\n\nE2E 统一搜索素材\n`,
	"utf8",
);

/** 侧栏项目固定为展开（预置 project-ui 持久化状态，默认就是全部展开） */
async function forceProjectsExpanded(page: Page) {
	await page.addInitScript(() => {
		localStorage.setItem(
			"wa-pi-project-ui",
			JSON.stringify({ state: { collapsedProjectIds: [] }, version: 0 }),
		);
	});
}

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

	test("文件面板放大镜：只搜文件，回车打开预览", async ({ page }) => {
		test.setTimeout(90_000);
		await setUiPrefs(page, "zh");
		// 固定项目展开状态：ProjectItem 在「已展开且已选中」时点项目名是折叠，
		// 依赖点击顺序会时好时坏；因此把侧栏固定为全部展开，目标会话行默认可见
		await forceProjectsExpanded(page);
		await page.goto("/");
		await expect(page.getByTestId("new-session-pane")).toBeVisible({
			timeout: 10_000,
		});

		// 进到本项目会话：侧栏点会话行（按 testid 确定性选中）
		await page.getByTestId(`session-${sessionId}`).click();
		await expect(page.getByTestId("session-view")).toBeVisible({
			timeout: 8000,
		});

		// 展开文件树面板，点标题栏放大镜 → 只搜文件的面板
		await page.getByTestId("btn-explorer").click();
		await expect(page.getByTestId("explorer-aside")).toBeVisible({
			timeout: 5000,
		});
		await page.getByTestId("explorer-search").click();

		const input = page.getByPlaceholder(FILES_PLACEHOLDER);
		await expect(input).toBeVisible({ timeout: 5000 });
		// 范围标签说明只搜当前项目
		await expect(page.getByTestId("command-palette-overlay")).toContainText(
			`范围：${PROJECT_NAME}`,
		);

		await input.fill("needle");

		// 后端递归搜索命中子目录里的文件：行主标题是文件名，第二行是所在目录
		const fileRow = page
			.getByTestId("command-palette-overlay")
			.getByRole("option")
			.filter({ hasText: NEEDLE_FILE });
		await expect(fileRow).toBeVisible({ timeout: 15_000 });
		await expect(fileRow).toContainText("prd");
		// 终局帧经 SSE 送达后加载提示消失（否则「搜索中…」会永久停留）
		await expect(page.getByText("搜索中…")).toHaveCount(0, {
			timeout: 15_000,
		});

		// 回车执行首项 → 面板关闭，打开该文件的预览（真实读盘内容，不只是文件名）
		await input.press("Enter");
		await expect(page.getByTestId("command-palette-overlay")).toHaveCount(0);
		const viewer = page.getByTestId("file-viewer");
		await expect(viewer).toBeVisible({ timeout: 10_000 });
		await expect(viewer).toContainText(NEEDLE_FILE);
		await expect(viewer.locator("h1")).toContainText(NEEDLE_FILE_TITLE);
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
		// 分组标题「会话」与该会话行（第二行是其所属项目名）
		await expect(overlay.getByText("会话", { exact: true })).toBeVisible({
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

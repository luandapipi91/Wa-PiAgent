import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { E2E_WA_PI_DIR, E2E_WS_PORT } from "../playwright.config";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	createProject,
	saveProvider,
	createSessionViaPrompt,
	setUiPrefs,
	selectModel,
} from "./helpers";

// 内置「自动化控制」插件 E2E：设置页卡片与开关、/wa-cua 切等级反映到扩展状态栏与系统提示、
// 无参/非法参数提示、禁用后状态栏项消失。
//
// 前提：global-setup 已把 @wa-pi/cua 默认禁用（避免常驻状态栏项打破其它 spec），并把
// 镜像指向 global-setup 的本地假镜像、脚本目录指向桩脚本：后台安装走一遍后进度 failed（桩不装真驱动），状态条红色「驱动未安装/安装失败」。
// 本 spec 第一条用例在设置页把它切回已启用，结束时再切回禁用。
// 命令走 pi 的扩展命令通道，不产生 LLM 轮次；依赖真实 pi 进程，按 PI_E2E=1 门控。
//
// 发送方式（每条命令各用一个新会话）：内核在斜杠命令之后的一小段时间内仍把会话视为忙碌，
// 紧跟的 prompt 会进 followUp 队列且不会 drain（既有内核行为，与本插件无关，另记）。
// 因此每条命令都作为新会话的首条 prompt 发出（内核 pending 投递路径稳定），
// 页面内的 composer 发送每个会话只用一次（首次发送稳定）。
// 截图清理：本 spec 不落盘任何截图/临时文件。

const CUA = "@wa-pi/cua";
const MODEL = "e2e-wa-cua/model-a";
const BASE = `http://127.0.0.1:${E2E_WS_PORT}`;

async function apiPost(path: string, body: unknown) {
	const res = await fetch(`${BASE}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const data: any = await res.json().catch(() => ({}));
	if (!res.ok)
		throw new Error(
			`REST POST ${path} 失败(${res.status}): ${data?.error ?? res.status}`,
		);
	return data;
}

async function waitCuaEnabled(enabled: boolean, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const list = (await (
			await fetch(`${BASE}/api/extensions`)
		).json()) as { packages: Array<{ name: string; enabled: boolean }> };
		if (list.packages.find((p) => p.name === CUA)?.enabled === enabled) return;
		if (Date.now() > deadline)
			throw new Error(`等待 ${CUA} enabled=${enabled} 超时`);
		await new Promise((r) => setTimeout(r, 300));
	}
}

async function putLanguage(language: string) {
	const res = await fetch(`${BASE}/api/settings/language`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ language }),
	});
	if (!res.ok) throw new Error(`PUT /api/settings/language 失败(${res.status})`);
}

test.describe.serial("内置「自动化控制」插件 /wa-cua", () => {
	let projectId = "";
	let projectName = "";

	test.beforeAll(async () => {
		test.skip(!process.env.PI_E2E, "需真实 Pi 环境（PI_E2E=1 启用）");
		projectName = `e2e-wa-cua-${randomUUID().slice(0, 8)}`;
		const project = await createProject(projectName, `/tmp/${projectName}`);
		projectId = project.id;
		await saveProvider({
			id: "e2e-wa-cua-provider",
			name: "E2E WaCua",
			slug: "e2e-wa-cua",
			baseUrl: "http://localhost:9999/v1",
			apiKey: "sk-e2e",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 128000, maxTokens: 4096 }],
		});
	});

	test.afterAll(async () => {
		// 幂等收尾：保证后续 spec 不受状态栏常驻项影响
		if (!process.env.PI_E2E) return;
		await apiPost("/api/extensions/toggle", { name: CUA, enabled: false }).catch(
			() => {},
		);
	});

	/** 新建会话并以命令作为首条消息（pi 直接执行，不产生 LLM turn），返回会话 id */
	const newSessionWith = (text: string) => {
		const sessionId = "s-e2e-wa-cua-" + randomUUID().slice(0, 8);
		return createSessionViaPrompt(projectId, {
			agentName: "研发",
			text,
			model: MODEL,
			sessionId,
		}).then(() => sessionId);
	};

	const openSession = async (
		page: Page,
		sessionId: string,
		lang: "zh" | "en" = "zh",
	) => {
		await setUiPrefs(page, lang);
		await page.goto("/");
		await page.waitForTimeout(500);
		await page.getByText(projectName).first().click();
		await page.getByTestId(`session-${sessionId}`).click();
		await expect(page.getByTestId("session-view")).toBeVisible({
			timeout: 8000,
		});
		// 选模型（composer 发送前置条件）
		await selectModel(page, { label: "E2E WaCua/model-a" });
		return page.locator('[data-testid="composer-input"] [role="textbox"]');
	};

	const notice = (page: Page, ...texts: string[]) => {
		let loc = page.locator('[data-testid^="custom-"]');
		for (const t of texts) loc = loc.filter({ hasText: t });
		return loc.first();
	};

	test("设置页：插件卡片显示「自动化控制」，开关从已禁用切到已启用", async ({
		page,
	}) => {
		await setUiPrefs(page, "zh");
		await page.goto("/");
		await page.getByTestId("settings-btn").click();
		await expect(page.getByTestId("settings-modal")).toBeVisible();
		await page.getByRole("button", { name: "插件", exact: true }).click();
		const card = page.getByTestId(`ext-card-${CUA}`);
		await expect(card).toBeVisible({ timeout: 30_000 });
		await expect(card).toContainText("自动化控制");
		const toggle = page.getByTestId(`ext-toggle-${CUA}`);
		await expect(toggle).toContainText("已禁用");
		await toggle.click();
		await expect(toggle).toContainText("已启用");
		// 等内核落盘，后续会话才能加载该扩展
		await waitCuaEnabled(true);
	});

	test("guide：切换通知；/ 菜单含 wa-cua；页面内再切一次反映在状态栏（驱动未安装 → 红色）", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		const sessionId = await newSessionWith("/wa-cua guide");
		const textbox = await openSession(page, sessionId);
		// 首条命令的系统通知已随会话消息持久化，打开即见
		await expect(notice(page, "已切换为「指导」")).toBeVisible({ timeout: 20_000 });

		// / 菜单应能搜到 wa-cua（命令清单已含扩展命令）
		await textbox.click();
		await textbox.pressSequentially("/wa-cua");
		await expect(page.getByTestId("quick-invoke-menu")).toContainText("wa-cua", {
			timeout: 8000,
		});
		await page.keyboard.press("Escape");

		// composer 发送一次：状态条随 setStatus 事件实时刷新
		await textbox.fill("/wa-cua guide");
		await page.keyboard.press("Escape"); // 收起 / 菜单，避免干扰发送
		await page.getByTestId("composer-send").click();
		// E2E 桩脚本不装真驱动：后台安装后进度 failed（未找到驱动），非 off 档状态条红色
		await expect(page.getByTestId("ext-status-bar")).toContainText(
			/自动化 · 驱动(未安装|安装失败)/,
			{ timeout: 20_000 },
		);
	});

	test("/wa-cua on：等同 guide（写回 guide、通知为「指导」）", async ({ page }) => {
		test.setTimeout(180_000);
		const sessionId = await newSessionWith("/wa-cua on");
		await openSession(page, sessionId);
		await expect(notice(page, "已切换为「指导」")).toBeVisible({ timeout: 20_000 });
		expect(
			JSON.parse(readFileSync(join(E2E_WA_PI_DIR, "wa-cua.json"), "utf8")),
		).toEqual({ level: "guide" });
	});

	test("英文界面：/wa-cua on 的通知与状态条为英文，仍等同 guide", async ({ page }) => {
		test.setTimeout(180_000);
		await putLanguage("en");
		try {
			const sessionId = await newSessionWith("/wa-cua on");
			await openSession(page, sessionId, "en");
			await expect(notice(page, 'switched to "Guide"')).toBeVisible({
				timeout: 20_000,
			});
			const bar = page.getByTestId("ext-status-bar");
			await expect(bar).toContainText(/Automation · /, { timeout: 20_000 });
			await expect(bar).not.toContainText("自动化");
			expect(
				JSON.parse(readFileSync(join(E2E_WA_PI_DIR, "wa-cua.json"), "utf8")),
			).toEqual({ level: "guide" });
		} finally {
			await putLanguage("zh");
		}
	});

	test("语言切换后无需新消息：状态条即时刷新为新语言", async ({ page }) => {
		test.setTimeout(180_000);
		await putLanguage("zh");
		const sessionId = await newSessionWith("/wa-cua guide");
		await openSession(page, sessionId);
		const bar = page.getByTestId("ext-status-bar");
		await expect(bar).toContainText(/自动化 · /, { timeout: 20_000 });
		try {
			await putLanguage("en");
			await expect(bar).toContainText(/Automation · /, { timeout: 15_000 });
			await expect(bar).not.toContainText("自动化");
			await putLanguage("zh");
			await expect(bar).toContainText(/自动化 · /, { timeout: 15_000 });
		} finally {
			await putLanguage("zh");
		}
	});

	test("off：切换通知；状态条「关闭」", async ({ page }) => {
		test.setTimeout(180_000);
		const sessionId = await newSessionWith("/wa-cua off");
		const textbox = await openSession(page, sessionId);
		await expect(notice(page, "已关闭")).toBeVisible({ timeout: 20_000 });
		await textbox.fill("/wa-cua off");
		await page.keyboard.press("Escape");
		await page.getByTestId("composer-send").click();
		await expect(page.getByTestId("ext-status-bar")).toContainText(
			"自动化 · 关闭",
			{ timeout: 20_000 },
		);
	});

	test("auto + 无参：切换通知；无参状态含当前等级与未安装；状态条回到「驱动未安装」", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		const sessionId = await newSessionWith("/wa-cua auto");
		const textbox = await openSession(page, sessionId);
		await expect(notice(page, "已切换为「自动」")).toBeVisible({ timeout: 20_000 });
		await textbox.fill("/wa-cua");
		await page.keyboard.press("Escape");
		await page.getByTestId("composer-send").click();
		// 无参：系统提示含当前等级与驱动状态（同一条消息里同时出现）
		await expect(
			notice(page, "当前等级「自动」", "/wa-cua install"),
		).toBeVisible({ timeout: 20_000 });
		await expect(page.getByTestId("ext-status-bar")).toContainText(
			/自动化 · 驱动(未安装|安装失败)/,
			{ timeout: 20_000 },
		);
	});

	test("非法参数：用法提示", async ({ page }) => {
		test.setTimeout(180_000);
		const sessionId = await newSessionWith("/wa-cua bogus");
		await openSession(page, sessionId);
		await expect(notice(page, "用法：/wa-cua")).toBeVisible({ timeout: 20_000 });
	});

	test("驱动安装：无参说明安装失败并给重试命令；/wa-cua install 重新触发", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		// 前面几个会话的 session_start 已把桩安装跑满 3 次（每次「未找到驱动」计一次失败），
		// 之后自动安装被节流，进度停在 failed：无参说明如实报告并给重试命令
		const sessionId = await newSessionWith("/wa-cua");
		const textbox = await openSession(page, sessionId);
		await expect(notice(page, "安装失败", "/wa-cua install")).toBeVisible({
			timeout: 20_000,
		});
		// 假镜像 + 桩确实被走到：前面 3 个会话各触发一次自动安装，桩各追加一行
		const marker = join(E2E_WA_PI_DIR, "cua-stub-runs.txt");
		const runs = () => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
		await expect.poll(runs).toBeGreaterThanOrEqual(3);
		const before = runs();
		// 手动 install 绕过失败计数门，重新触发（桩脚本再次"装完"→ 仍找不到驱动）
		await textbox.fill("/wa-cua install");
		await page.keyboard.press("Escape");
		await page.getByTestId("composer-send").click();
		await expect(notice(page, "已开始安装")).toBeVisible({ timeout: 20_000 });
		// 手动 install 后桩再跑一次
		await expect.poll(runs).toBe(before + 1);
		await expect(page.getByTestId("ext-status-bar")).toContainText(
			/自动化 · 驱动(安装中…|未安装|安装失败)/,
			{ timeout: 20_000 },
		);
	});

	test("禁用后：新会话没有该命令、没有状态栏项、切换通知不再出现", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		await apiPost("/api/extensions/toggle", { name: CUA, enabled: false });
		await waitCuaEnabled(false);
		// 新会话的 pi 进程不再加载该扩展：命令不被拦截，当普通消息发给假 provider（失败轮不影响断言）
		const sessionId = await newSessionWith("/wa-cua auto");
		const textbox = await openSession(page, sessionId);
		await expect(page.getByTestId("ext-status-bar")).not.toContainText(
			"自动化",
			{ timeout: 10_000 },
		);
		await expect(
			page.locator('[data-testid^="custom-"]:has-text("已切换为「自动」")'),
		).toHaveCount(0);
		// / 菜单：先确认菜单本身能弹出（正向控制），再确认不含 wa-cua
		await textbox.click();
		await textbox.pressSequentially("/");
		await expect(page.getByTestId("quick-invoke-menu")).toBeVisible({
			timeout: 5000,
		});
		await textbox.fill("");
		await textbox.pressSequentially("/wa-cua");
		await expect(page.getByTestId("quick-invoke-menu")).not.toContainText(
			"wa-cua",
			{ timeout: 8000 },
		);
		await page.keyboard.press("Escape");
	});
});

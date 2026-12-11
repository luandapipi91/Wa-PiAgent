// 会话归档区天数输入内嵌句子（设置 > 通用）E2E（第四层）：
// 「自动归档/自动清理」两行的天数输入框嵌在文案中（前缀 → input → 后缀），
// 且每行只有 1 个 number 输入框（原左侧独立框已去）。纯 UI 布局断言，不改任何数据。
//
// 环境：global-setup 已起隔离 kernel（独立 WA_PI_DIR，每次清空重建）。
import { expect, test } from "@playwright/test";
import { saveProvider, setUiPrefs } from "./helpers";

test("会话归档区：天数输入框嵌在句子中（超过 [N] 天…）", async ({ page }) => {
	// 预置假 provider：全新隔离目录无 provider 时首启 onboarding 向导会拦截点击
	// （对齐 settings-session-dir.spec 的自 seed 约定）
	await saveProvider({
		id: "trash-days-e2e-provider",
		name: "TrashDays E2E",
		baseUrl: "https://example.invalid",
		apiKey: "sk-test",
		api: "openai-completions",
		models: [{ id: "test-model", contextWindow: 100000, maxTokens: 8192 }],
	});
	await setUiPrefs(page, "zh");
	await page.goto("/");
	await page.getByTestId("settings-btn").click();
	await expect(page.getByTestId("settings-modal")).toBeVisible();
	await page.getByTestId("settings-nav-general").click();

	for (const { inputId, suffix } of [
		{ inputId: "trash-archive-days-input", suffix: "天未活动" },
		{ inputId: "trash-purge-days-input", suffix: "天自动删除" },
	]) {
		const input = page.getByTestId(inputId);
		await expect(input).toBeVisible();
		// 该行只有 1 个 number 输入框（独立框已去）
		const row = input.locator("xpath=..");
		await expect(row.locator('input[type="number"]')).toHaveCount(1);
		// 行内 DOM 顺序：前缀「超过」→ input → 后缀文案
		const order = await row.evaluate((el) =>
			Array.from(el.children).map(
				(c) =>
					(c as HTMLElement).dataset.testid ??
					(c as HTMLElement).textContent ??
					"",
			),
		);
		expect(order).toEqual(["超过", inputId, suffix]);
	}
});

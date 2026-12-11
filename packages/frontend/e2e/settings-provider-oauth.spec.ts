import { test, expect } from "@playwright/test";
import { createProject, deleteAllProviders, ensureProvider, setUiPrefs } from "./helpers";

/**
 * OAuth 账号登录链路（不触网部分）：
 * 保存一个 auth=oauth 的供应商 → 卡片显示「未登录」+ 登录主按钮 →
 * 点登录 → 登录弹窗出现（等内核推 phase 事件）→ 取消 → 弹窗关闭。
 *
 * 真实授权（浏览器/配对码）依赖外部账号，E2E 不覆盖；
 * 凭证写入与 token 使用由 kernel 单测与接口测试覆盖。
 */
test.describe.serial("供应商账号登录（OAuth）", () => {
	test.beforeAll(async () => {
		await ensureProvider();
	});

	test("oauth 供应商：未登录态 + 登录弹窗可开可关", async ({ page }) => {
		await setUiPrefs(page, "zh");
		await deleteAllProviders();
		await createProject("e2e-oauth", "/tmp/e2e-oauth");

		// 直接打 kernel REST 造数据：oauth 接入方式、无 API Key、pi-messages 协议
		const res = await page.request.post("http://127.0.0.1:9776/api/providers", {
			data: {
				provider: {
					id: "e2e-radius",
					name: "Radius",
					slug: "radius",
					baseUrl: "https://radius.pi.dev/v1",
					apiKey: "",
					api: "pi-messages",
					auth: "oauth",
					models: [
						{ id: "deepseek-v4.1-flash", contextWindow: 1000000, maxTokens: 131072 },
					],
				},
			},
		});
		expect(res.ok()).toBe(true);

		await page.goto("/");
		await expect(page.getByTestId("settings-btn")).toBeVisible({ timeout: 5000 });
		await page.getByTestId("settings-btn").click();
		await page.getByRole("button", { name: "模型管理" }).click();

		const card = page.getByTestId("provider-card-e2e-radius");
		await expect(card).toBeVisible({ timeout: 5000 });
		await expect(page.getByTestId("provider-auth-badge-e2e-radius")).toContainText("账号登录");
		await expect(page.getByTestId("provider-auth-badge-e2e-radius")).toContainText("未登录");

		// 点击登录 → 内核受理 → 弹窗出现（内核会推 prompt 事件要求选择登录方式）
		await page.getByTestId("provider-login-e2e-radius").click();
		await expect(page.getByTestId("provider-login-modal")).toBeVisible({ timeout: 10_000 });

		// 取消 → 弹窗关闭（内核 abort 后推 error，会话清理）
		await page.getByTestId("provider-login-cancel").click();
		await expect(page.getByTestId("provider-login-modal")).toBeHidden({ timeout: 5000 });
	});

	test.afterAll(async () => {
		await deleteAllProviders();
		await ensureProvider();
	});
});
